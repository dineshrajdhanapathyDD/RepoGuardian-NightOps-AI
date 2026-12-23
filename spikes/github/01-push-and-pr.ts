import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  api,
  assert,
  errorMessage,
  git,
  makeTempDirectory,
  readGithubEnvironment,
  readGitIdentity,
  requireStatus,
  saveState,
  type SpikeState
} from "./lib.ts";

interface RepositoryResponse {
  default_branch: string;
}

interface PullRequestResponse {
  number: number;
  node_id: string;
  html_url: string;
  draft: boolean;
  head: { sha: string };
}

function timestamp(date: Date): string {
  return date.toISOString().replace(/[-:TZ.]/g, "").slice(0, 14);
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const environment = readGithubEnvironment();
  const identity = readGitIdentity();
  const repoPath = `/repos/${encodeURIComponent(environment.owner)}/${encodeURIComponent(environment.name)}`;
  const repository = requireStatus(
    await api<RepositoryResponse>(environment.token, "GET", repoPath),
    [200],
    "Read target repository"
  );
  assert(repository.default_branch !== "", "Repository response did not include default_branch");

  const now = new Date();
  const stamp = timestamp(now);
  const branch = `nightops/spike-${stamp}`;
  const tempRoot = makeTempDirectory();
  const cloneDir = join(tempRoot, "repo");

  try {
    const cloneUrl = `https://github.com/${environment.owner}/${environment.name}.git`;
    await git(
      environment.token,
      [
        "clone",
        "--depth",
        "1",
        "--single-branch",
        "--branch",
        repository.default_branch,
        cloneUrl,
        cloneDir
      ]
    );
    await git(environment.token, ["switch", "-c", branch], cloneDir);

    const note = [
      "# NightOps GitHub spike",
      "",
      "This file proves the GitHub branch, push, draft PR, and cleanup path.",
      `Created at: ${now.toISOString()}`,
      `Branch: ${branch}`,
      ""
    ].join("\n");
    writeFileSync(join(cloneDir, "NIGHTOPS_SPIKE.md"), note, { encoding: "utf8", flag: "wx" });
    await git(environment.token, ["add", "--", "NIGHTOPS_SPIKE.md"], cloneDir);
    const staged = await git(environment.token, ["diff", "--cached", "--name-only"], cloneDir);
    assert(staged === "NIGHTOPS_SPIKE.md", `Expected exactly one new file, got: ${staged}`);

    await git(
      environment.token,
      [
        "-c",
        `user.name=${identity.name}`,
        "-c",
        `user.email=${identity.email}`,
        "commit",
        "-m",
        `NightOps spike ${stamp}`,
        "--trailer",
        "NightOps-Task: spike",
        "--trailer",
        "NightOps-Attempt: 1"
      ],
      cloneDir
    );

    const headSha = await git(environment.token, ["rev-parse", "HEAD"], cloneDir);
    await git(environment.token, ["push", "--set-upstream", "origin", branch], cloneDir);
    const pushedAt = new Date().toISOString();

    const remote = await git(
      environment.token,
      ["ls-remote", "origin", `refs/heads/${branch}`],
      cloneDir
    );
    const remoteHeadSha = remote.split(/\s+/)[0] ?? "";
    assert(remoteHeadSha === headSha, `Remote head ${remoteHeadSha} does not match local head ${headSha}`);
    console.log(`branch: ${branch}`);
    console.log(`head sha: ${headSha}`);
    console.log(`remote verified: ${remoteHeadSha === headSha}`);

    const body = [
      "NightOps S-4 GitHub integration spike.",
      "",
      `Branch: ${branch}`,
      `Head: ${headSha}`,
      "",
      "<!-- nightops task=spike -->"
    ].join("\n");
    const pullRequest = requireStatus(
      await api<PullRequestResponse>(environment.token, "POST", `${repoPath}/pulls`, {
        title: `NightOps spike ${stamp}`,
        head: branch,
        base: repository.default_branch,
        body,
        draft: true
      }),
      [201],
      "Create draft pull request"
    );
    assert(Number.isInteger(pullRequest.number), "Created PR response has no integer number");
    assert(pullRequest.node_id !== "", "Created PR response has no node_id");
    assert(pullRequest.html_url !== "", "Created PR response has no html_url");
    assert(pullRequest.draft === true, "Created PR is not a draft");

    const state: SpikeState = {
      repo: environment.repo,
      owner: environment.owner,
      defaultBranch: repository.default_branch,
      branch,
      number: pullRequest.number,
      node_id: pullRequest.node_id,
      html_url: pullRequest.html_url,
      draft: pullRequest.draft,
      headSha,
      remoteHeadSha,
      pushedAt,
      prCreatedAt: new Date().toISOString()
    };
    saveState(state);

    const query = new URLSearchParams({ head: `${environment.owner}:${branch}`, state: "all" });
    const matches = requireStatus(
      await api<PullRequestResponse[]>(environment.token, "GET", `${repoPath}/pulls?${query.toString()}`),
      [200],
      "Find pull request by branch"
    );
    assert(Array.isArray(matches), "Pull request lookup did not return an array");
    assert(matches.length === 1, `Expected exactly one PR for ${branch}, got ${matches.length}`);
    assert(matches[0]?.number === pullRequest.number, "Branch lookup returned a different PR");

    saveState(state);
    console.log(`pull request: #${pullRequest.number} ${pullRequest.html_url}`);
    console.log(`draft: ${pullRequest.draft}`);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
}

try {
  await main();
  console.log("RESULT: PASS");
} catch (error) {
  console.error(redactError(error));
  console.log(`RESULT: FAIL ${errorMessage(error)}`);
  process.exitCode = 1;
}

function redactError(error: unknown): string {
  return error instanceof Error ? errorMessage(error) : errorMessage(String(error));
}