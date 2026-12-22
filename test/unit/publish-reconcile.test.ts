import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  BranchAlreadyPublishedError,
  reconcileRemoteBranch,
} from "../../src/omega/workflows/repair-task.ts";
import { headSha, runGit } from "../../src/tools/git.ts";
import {
  addOrigin,
  commitFile,
  createBareRemote,
  gitTestEnv,
  initRepo,
  makeTempDir,
  pushBranch,
  writeRepoFile,
} from "./git-helpers.ts";

// Real git processes: same budget as the other git test files under full-suite load.
vi.setConfig({ testTimeout: 30_000 });

const BRANCH = "nightops/fix-sample-1a2b3c4d";
const redact = <T,>(value: T): T => value;

/** Base commit on main pushed to a bare remote, plus a working clone on the NightOps branch. */
async function setup(): Promise<{ repo: string; remote: string; env: NodeJS.ProcessEnv }> {
  const root = makeTempDir("nightops-reconcile-");
  const remote = await createBareRemote(root);
  const repo = join(root, "work");
  await initRepo(repo);
  await addOrigin(repo, remote);
  await commitFile(repo, "lib/a.js", "export var a = 1;\n", "base");
  await pushBranch(repo, "main");
  const env = gitTestEnv();
  await runGit(["checkout", "-q", "-b", BRANCH], { cwd: repo, env });
  return { repo, remote, env };
}

async function amendWithNewSha(repo: string, env: NodeJS.ProcessEnv): Promise<string> {
  // Same tree, different commit: what a second attempt produces when Tirion
  // makes the identical change at a different time.
  await runGit(["commit", "-q", "--amend", "--no-edit", "--date", "2030-01-01T00:00:00Z"], {
    cwd: repo,
    env: { ...env, GIT_COMMITTER_DATE: "2030-01-01T00:00:00Z" },
  });
  return headSha(repo, "HEAD", env);
}

describe("reconcileRemoteBranch", () => {
  it("returns the local head when the branch is not on the remote yet", async () => {
    const { repo, env } = await setup();
    const local = await commitFile(repo, "lib/a.js", "export const a = 1;\n", "fix");
    await expect(
      reconcileRemoteBranch({ worktree: repo, branch: BRANCH, localHead: local, env, redact }),
    ).resolves.toBe(local);
  });

  it("returns the local head when the remote already points at it", async () => {
    const { repo, env } = await setup();
    const local = await commitFile(repo, "lib/a.js", "export const a = 1;\n", "fix");
    await pushBranch(repo, BRANCH);
    await expect(
      reconcileRemoteBranch({ worktree: repo, branch: BRANCH, localHead: local, env, redact }),
    ).resolves.toBe(local);
  });

  it("adopts the published commit when its tree is identical (no push needed)", async () => {
    const { repo, env } = await setup();
    const published = await commitFile(repo, "lib/a.js", "export const a = 1;\n", "fix");
    await pushBranch(repo, BRANCH);
    const local = await amendWithNewSha(repo, env);
    expect(local).not.toBe(published);
    await expect(
      reconcileRemoteBranch({ worktree: repo, branch: BRANCH, localHead: local, env, redact }),
    ).resolves.toBe(published);
  });

  it("refuses when the published commit holds a different tree, and never force-pushes", async () => {
    const { repo, remote, env } = await setup();
    const published = await commitFile(repo, "lib/a.js", "export const a = 1;\n", "fix one way");
    await pushBranch(repo, BRANCH);
    await runGit(["reset", "-q", "--hard", "HEAD~1"], { cwd: repo, env });
    await writeRepoFile(repo, "lib/a.js", "export const a = 2;\n");
    const local = await commitFile(repo, "lib/a.js", "export const a = 2;\n", "fix another way");
    await expect(
      reconcileRemoteBranch({ worktree: repo, branch: BRANCH, localHead: local, env, redact }),
    ).rejects.toBeInstanceOf(BranchAlreadyPublishedError);
    const remoteHead = (
      await runGit(["rev-parse", `refs/heads/${BRANCH}`], { cwd: remote, env })
    ).stdout.trim();
    expect(remoteHead).toBe(published);
  });
});
