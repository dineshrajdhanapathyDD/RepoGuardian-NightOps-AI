import {
  api,
  assert,
  errorMessage,
  readGithubEnvironment,
  readState,
  requireStatus,
  responseMessage,
  saveState
} from "./lib.ts";

interface PullRequestResponse {
  number: number;
  state: string;
  head: { ref: string };
}

function refPath(branch: string): string {
  return branch.split("/").map((segment) => encodeURIComponent(segment)).join("/");
}

async function main(): Promise<void> {
  try {
    process.loadEnvFile(".env");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }

  const environment = readGithubEnvironment();
  const state = readState();
  assert(state.repo === environment.repo, `state.json is for ${state.repo}, not ${environment.repo}`);
  assert(
    /^nightops\/spike-[A-Za-z0-9._-]+$/.test(state.branch),
    `Refusing to delete non-spike branch: ${state.branch}`
  );

  const repoPath = `/repos/${encodeURIComponent(environment.owner)}/${encodeURIComponent(environment.name)}`;
  const pullRequest = requireStatus(
    await api<PullRequestResponse>(environment.token, "GET", `${repoPath}/pulls/${state.number}`),
    [200],
    "Read pull request before closing"
  );
  assert(
    pullRequest.head.ref === state.branch,
    `PR #${state.number} belongs to ${pullRequest.head.ref}, not ${state.branch}; refusing to close it`
  );

  const closed = requireStatus(
    await api<PullRequestResponse>(environment.token, "PATCH", `${repoPath}/pulls/${state.number}`, {
      state: "closed"
    }),
    [200],
    "Close pull request"
  );
  assert(closed.state === "closed", `Pull request state is ${closed.state}, expected closed`);
  state.closedAt = new Date().toISOString();
  saveState(state);
  console.log(`pull request #${state.number}: ${closed.state}`);

  assert(
    state.branch.startsWith("nightops/spike-"),
    `Refusing to delete branch outside nightops/spike-*: ${state.branch}`
  );
  const deletion = await api<unknown>(
    environment.token,
    "DELETE",
    `${repoPath}/git/refs/heads/${refPath(state.branch)}`
  );
  const deletionMessage = responseMessage(deletion.data);
  const alreadyAbsent = deletion.status === 422 && /reference does not exist/i.test(deletionMessage);
  if (deletion.status !== 204 && !alreadyAbsent) {
    throw new Error(
      `Delete spike branch: expected HTTP 204, got ${deletion.status}: ${deletionMessage}`
    );
  }
  state.branchDeletedAt = new Date().toISOString();
  saveState(state);
  console.log(
    `branch ${state.branch}: ${alreadyAbsent ? "already absent" : "deleted"} (HTTP ${deletion.status})`
  );
}

try {
  await main();
  console.log("RESULT: PASS");
} catch (error) {
  console.error(errorMessage(error));
  console.log(`RESULT: FAIL ${errorMessage(error)}`);
  process.exitCode = 1;
}