import {
  api,
  assert,
  errorMessage,
  graphql,
  readGithubEnvironment,
  readState,
  redact,
  requireStatus,
  responseMessage,
  saveState,
  type GraphqlEnvelope
} from "./lib.ts";

interface MarkReadyData {
  markPullRequestReadyForReview?: {
    pullRequest?: {
      id: string;
      number: number;
      isDraft: boolean;
    };
  };
}

interface PullRequestResponse {
  number: number;
  draft: boolean;
  head: { sha: string };
  mergeable: boolean | null;
  mergeable_state: string | null;
}

interface CommentResponse {
  id: number;
  body: string;
  created_at: string;
}

const commentMarker = "<!-- nightops comment=spike -->";
const commentBody = [
  "NightOps S-4 comment and idempotency check.",
  "",
  commentMarker
].join("\n");

function graphqlError(response: { status: number; data: GraphqlEnvelope<unknown> }): string | undefined {
  if (response.status !== 200) return `HTTP ${response.status}: ${responseMessage(response.data)}`;
  if (response.data.errors !== undefined && response.data.errors.length > 0) {
    return response.data.errors.map((error) => error.message).join("; ");
  }
  return undefined;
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
  const repoPath = `/repos/${encodeURIComponent(environment.owner)}/${encodeURIComponent(environment.name)}`;
  const failures: string[] = [];

  const mutation = await graphql<MarkReadyData>(
    environment.token,
    [
      "mutation MarkPullRequestReady($pullRequestId: ID!) {",
      "  markPullRequestReadyForReview(input: {pullRequestId: $pullRequestId}) {",
      "    pullRequest { id number isDraft }",
      "  }",
      "}"
    ].join("\n"),
    { pullRequestId: state.node_id }
  );
  let readyError = graphqlError(mutation);
  if (readyError === undefined) {
    const pullRequest = mutation.data.data?.markPullRequestReadyForReview?.pullRequest;
    if (pullRequest === undefined) readyError = "GraphQL response did not include markPullRequestReadyForReview.pullRequest";
    else if (pullRequest.isDraft !== false) readyError = `GraphQL returned isDraft=${String(pullRequest.isDraft)}`;
  }

  if (readyError === undefined) {
    state.readyAt = new Date().toISOString();
    delete state.readyError;
    console.log("mark ready: ok");
  } else {
    state.readyError = redact(readyError);
    failures.push(`mark ready: ${state.readyError}`);
    console.log(`mark ready: ${state.readyError}`);
  }
  saveState(state);

  const readyPr = requireStatus(
    await api<PullRequestResponse>(environment.token, "GET", `${repoPath}/pulls/${state.number}`),
    [200],
    "Read pull request after mark-ready"
  );
  if (readyPr.draft !== false) {
    const message = `Pull request draft is ${String(readyPr.draft)}, expected false`;
    if (!failures.includes(message)) failures.push(message);
    console.log(`mark ready verification: ${message}`);
  }
  state.draft = readyPr.draft;
  state.headSha = readyPr.head.sha;
  saveState(state);

  async function listComments(): Promise<CommentResponse[]> {
    return requireStatus(
      await api<CommentResponse[]>(
        environment.token,
        "GET",
        `${repoPath}/issues/${state.number}/comments?per_page=100`
      ),
      [200],
      "List pull request comments"
    );
  }

  async function ensureComment(): Promise<{ created: boolean; comment: CommentResponse; count: number }> {
    const before = await listComments();
    const existing = before.filter((comment) => comment.body.includes(commentMarker));
    assert(existing.length <= 1, `Found ${existing.length} comments with the spike marker before ensure`);

    let created = false;
    if (existing.length === 0) {
      requireStatus(
        await api<CommentResponse>(environment.token, "POST", `${repoPath}/issues/${state.number}/comments`, {
          body: commentBody
        }),
        [201],
        "Create pull request comment"
      );
      created = true;
    }

    const after = await listComments();
    const matches = after.filter((comment) => comment.body.includes(commentMarker));
    assert(matches.length === 1, `Expected exactly one marked comment, got ${matches.length}`);
    const comment = matches[0];
    assert(comment !== undefined, "Marked comment disappeared after listing");
    return { created, comment, count: matches.length };
  }

  const firstEnsure = await ensureComment();
  const secondEnsure = await ensureComment();
  state.commentId = secondEnsure.comment.id;
  state.commentCreatedAt = secondEnsure.comment.created_at;
  state.commentCount = secondEnsure.count;
  saveState(state);
  console.log(`comment first ensure: ${firstEnsure.created ? "created" : "already present"}`);
  console.log(`comment second ensure: ${secondEnsure.created ? "created" : "already present"}`);
  console.log(`marked comments: ${secondEnsure.count}`);

  const labelResponse = await api<unknown>(
    environment.token,
    "POST",
    `${repoPath}/issues/${state.number}/labels`,
    { labels: ["nightops"] }
  );
  state.labelStatus = labelResponse.status;
  state.labelMessage = responseMessage(labelResponse.data);
  saveState(state);
  console.log(`label: HTTP ${labelResponse.status} ${state.labelMessage}`);
  if (![200, 201, 403, 404].includes(labelResponse.status)) {
    failures.push(`label: HTTP ${labelResponse.status} ${state.labelMessage}`);
  }

  const currentPr = requireStatus(
    await api<PullRequestResponse>(environment.token, "GET", `${repoPath}/pulls/${state.number}`),
    [200],
    "Read pull request head and mergeability"
  );
  state.headSha = currentPr.head.sha;
  state.mergeable = currentPr.mergeable;
  state.mergeableState = currentPr.mergeable_state;
  saveState(state);
  console.log(`head sha: ${currentPr.head.sha}`);
  console.log(`mergeable: ${String(currentPr.mergeable)}`);
  console.log(`mergeable_state: ${String(currentPr.mergeable_state)}`);

  if (failures.length > 0) throw new Error(failures.join(" | "));
}

try {
  await main();
  console.log("RESULT: PASS");
} catch (error) {
  console.error(errorMessage(error));
  console.log(`RESULT: FAIL ${errorMessage(error)}`);
  process.exitCode = 1;
}