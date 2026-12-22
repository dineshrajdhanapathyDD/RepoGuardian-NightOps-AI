# S-4 GitHub spike

These scripts prove the GitHub operations NightOps needs against the repository in
`TARGET_REPO` (for example the maintainer's fork of `caolan/async`, default branch
`master`). They are intentionally **manual**: they create a real branch and draft PR.
They are not part of the unit test suite and must not be run in CI.

## Prerequisites

- Node 22.23 (the commands below use Node's TypeScript execution).
- Git for Windows on `PATH`.
- A fine-grained GitHub token in `GITHUB_TOKEN`, restricted to `TARGET_REPO`.
- These values in the repository-root `.env` (or already exported in the shell):

```dotenv
TARGET_REPO=owner/repository
GITHUB_TOKEN=
NIGHTOPS_GIT_NAME=NightOps Bot
NIGHTOPS_GIT_EMAIL=nightops-bot@users.noreply.github.com
SONAR_HOST=https://sonarcloud.io
SONAR_TOKEN=
SONAR_PROJECT_KEY=
```

`TARGET_REPO` must be `owner/repository`. `NIGHTOPS_GIT_NAME` and
`NIGHTOPS_GIT_EMAIL` are used for both the author and committer identity. Only
`03-checks.ts` needs the `SONAR_*` values. No token is ever placed in a git argument
or URL. Git receives credentials only through `GIT_CONFIG_COUNT`,
`GIT_CONFIG_KEY_*`, `GIT_CONFIG_VALUE_*`, and `GIT_TERMINAL_PROMPT`.

All scripts append call evidence to `spikes/github/out/calls.jsonl`:
method, URL path (without a token), HTTP status,
`X-Accepted-GitHub-Permissions`, and elapsed milliseconds. Shared state is in
`spikes/github/out/state.json`; `out/` is git-ignored.

## Run order

Run from the repository root. Run `04-cleanup.ts` after each 01/02/03 cycle;
`01` deliberately creates a new branch and PR on every run and overwrites
`state.json`, so an older run's PR must be cleaned before rerunning `01`.

```powershell
node --disable-warning=ExperimentalWarning spikes/github/01-push-and-pr.ts
node --disable-warning=ExperimentalWarning spikes/github/02-ready-comment.ts
node --disable-warning=ExperimentalWarning spikes/github/03-checks.ts
node --disable-warning=ExperimentalWarning spikes/github/04-cleanup.ts
```

Each script ends with `RESULT: PASS` or `RESULT: FAIL <reason>` and exits non-zero
on failure. If `03` times out, still run `04` to close the PR and delete the spike
branch.

### What each script proves

1. **`01-push-and-pr.ts`** reads the repository's default branch, shallow-clones it,
   creates `nightops/spike-<yyyymmddhhmmss>`, adds exactly `NIGHTOPS_SPIKE.md`,
   commits with the configured identity and the two NightOps trailers, pushes with
   `--set-upstream`, verifies the remote SHA with `git ls-remote`, creates a draft PR
   containing `<!-- nightops task=spike -->`, and finds exactly that PR by its head
   branch. Branch, PR identity, head SHA, and timestamps are saved in `state.json`.
2. **`02-ready-comment.ts`** calls GraphQL `markPullRequestReadyForReview`, verifies
   `draft=false`, creates a comment containing
   `<!-- nightops comment=spike -->`, and runs the marker-based ensure operation
   twice to prove a second run does not duplicate it. It attempts the `nightops`
   label (HTTP 403/404 is recorded as an acceptable permission result) and reads the
   PR head SHA, `mergeable`, and `mergeable_state`.
3. **`03-checks.ts`** polls every 15 seconds for at most 12 minutes. It reads GitHub
   check-runs and commit status, plus SonarQube Cloud's PR list and gate measures.
   It binds the Sonar PR entry to `state.headSha`, records the first appearance of
   each signal in `spikes/github/out/timeline.json`, and prints a compact timeline.
   It only reads SonarQube data; it never changes SonarQube settings.
4. **`04-cleanup.ts`** verifies the PR belongs to the saved spike branch, closes the
   PR (never merges it), checks the branch against `nightops/spike-*`, and deletes
   only that branch ref. It refuses any other branch name. An already-absent spike
   branch is accepted so cleanup can be rerun.

## Permission evidence

No real calls have been made from this workspace yet: the maintainer runs these
scripts. Therefore the last column is deliberately not filled with guesses. After
a run, read `spikes/github/out/calls.jsonl`; each row's
`acceptedGitHubPermissions` field is the exact response header value (or `null` if
GitHub did not return it). Update the table from those rows. Sonar calls do not use
GitHub's permission header.

| Script | Call | Purpose | Last reported `X-Accepted-GitHub-Permissions` |
|---|---|---|---|
| 01 | `GET /repos/{owner}/{repo}` | Read default branch | Not yet run |
| 01 | `POST /repos/{owner}/{repo}/pulls` | Create draft PR | Not yet run |
| 01 | `GET /repos/{owner}/{repo}/pulls?head={owner}:{branch}&state=all` | Find PR by branch | Not yet run |
| 02 | `POST /graphql` (`markPullRequestReadyForReview`) | Mark PR ready | Not yet run |
| 02 | `GET /repos/{owner}/{repo}/pulls/{number}` | Verify draft flag | Not yet run |
| 02 | `GET /repos/{owner}/{repo}/issues/{number}/comments` | List comments by marker | Not yet run |
| 02 | `POST /repos/{owner}/{repo}/issues/{number}/comments` | Create marker comment | Not yet run |
| 02 | `POST /repos/{owner}/{repo}/issues/{number}/labels` | Try `nightops` label | Not yet run |
| 02 | `GET /repos/{owner}/{repo}/pulls/{number}` | Read head/mergeability | Not yet run |
| 03 | `GET /repos/{owner}/{repo}/commits/{sha}/check-runs` | Find Sonar check | Not yet run |
| 03 | `GET /repos/{owner}/{repo}/commits/{sha}/status` | Find Sonar status | Not yet run |
| 03 | Sonar `GET /api/project_pull_requests/list?project=<key>` | Find SHA-bound analysis | N/A (Sonar) |
| 03 | Sonar `GET /api/measures/component?...&metricKeys=quality_gate_details,alert_status` | Read gate | N/A (Sonar) |
| 04 | `GET /repos/{owner}/{repo}/pulls/{number}` | Verify PR/branch ownership | Not yet run |
| 04 | `PATCH /repos/{owner}/{repo}/pulls/{number}` | Close PR | Not yet run |
| 04 | `DELETE /repos/{owner}/{repo}/git/refs/heads/{branch}` | Delete spike branch | Not yet run |

To inspect the recorded rows in PowerShell:

```powershell
Get-Content spikes/github/out/calls.jsonl |
  ForEach-Object { $_ | ConvertFrom-Json } |
  Format-Table service, method, path, status, acceptedGitHubPermissions, elapsedMs
```

## Static checks

The spike has its own `tsconfig.json` so it can be checked without adding spikes to
the product build:

```powershell
npm.cmd exec -- tsc -p spikes/github/tsconfig.json
npm.cmd run typecheck
npm.cmd run lint
```