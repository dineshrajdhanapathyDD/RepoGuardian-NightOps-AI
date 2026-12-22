# Verified APIs

Nothing is recorded here unless it was run for real. Secrets redacted.

## S-1 Omega
Verified 2026-12-22 on Windows 11 (build 26300), Node v22.23.2, `@future-agi/omega-core@1.9.0`. Scripts are in `spikes/omega/` (written by Tirion session `sess_53993e92b319675a`, run by hand).
### Command run
`node spikes/omega/03-branch.ts`, `02-crash.ts`, `05-graph-mismatch.ts` (no model); `01-basic.ts`, `04-agent-json.ts` with `NIGHT_MODEL=bedrock:us.amazon.nova-pro-v1:0` and `AWS_REGION=us-east-1` (credentials from the default AWS profile).
### Real output (redacted)
- Runtime check: `AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, createOmega, createProviderFromModel, defineWorkflow, agentStep, toolStep, decisionStep, inputStep, outputStep, workflowEdge, tool, runAgent, createBedrockProvider, workflowRunRecord` are all `function` exports of `@future-agi/omega-core`.
- `03-branch`: `decision=ok` ran `ok_tool`, `retry` ran `retry_tool`, `other` ran `fallback_tool`; all three runs `succeeded`; RESULT: PASS. Omega prints warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: tool calls re-run on resume because there is no durable tool journal.
- `02-crash` (platform `win32`): child killed (`signal=SIGTERM`, which is a hard terminate on Windows) while `step_b` was running. Checkpoint at kill: `nextNodeIds=["step_b"]`, `completedNodeIds=["input","step_a"]`. After resume in a new process: effect counts `{step_a:1, step_b:2, step_c:1}`, status `succeeded`; RESULT: PASS.
- `05-graph-mismatch`: resume with a changed graph throws `WorkflowGraphChangedError`: "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph." Resume with the same graph: `succeeded`.
- `01-basic` (real Bedrock call): status `succeeded`, steps `input -> uppercase -> answer -> final`, 5 checkpoints, event kinds `workflow.started, workflow.superstep.started, workflow.step.started, workflow.model.stream, workflow.step.finished, workflow.checkpointed, workflow.finished`. The agent ignored the instruction "answer in one sentence" and wrote a long answer.
- `04-agent-json` (real Bedrock call): 3 of 3 runs returned a flat JSON object `{decision, reasons[]}` that passed `JSON.parse` and a zod check.
### Conclusion
- Imports work from `@future-agi/omega-core` (types such as `AgentWorkflow`, `AgentWorkflowCheckpoint`, `AgentWorkflowStreamEvent` are exported). Tools are made with `tool({ name, description, inputSchema, execute })`, wired into `OmegaRuntime`/`ToolRegistry`, and run by `AgentWorkflowRunner` with an `onEvent` handler; see `spikes/omega/02-crash.ts` for the exact calls.
- The checkpoint pattern from cookbook 39 works on Windows: save the `workflow.checkpointed` event atomically, resume with `runner.resume`. A step that was running when the process died runs again, so every step needs its own idempotency (our effects ledger).
- `decisionStep` with `branch` edges and a `fallback` edge routes as designed (design section 4.5).
- `bedrock:<profile id>` works as `NIGHT_MODEL`. Nova Pro follows a strict JSON-only instruction but not a "one sentence" style instruction. Design consequence: keep agent outputs as small flat JSON validated in code (already the plan).
- A graph change makes resume throw `WorkflowGraphChangedError`; recovery must catch it and requeue as a new attempt (design section 9.1, step 3d).
## S-2 Tirion

### Command run

`tirion --prompt` (headless Windows run with Bedrock).

### Real output (redacted)

The result file contains the session, outcome, exit, final-text, and usage fields listed below.

### Conclusion (partial)

- `tirion --prompt` works headless on Windows with Bedrock.
- The result file contains `session_id`, `outcome.status`, `exit_code`, `exit_classification`, `final_text`, and `usage.turn.estimated_usd_micros`.
- `npm install` needs a bare `--allow-network`, and npm fails inside the Tirion shell sandbox.
- In PowerShell, `npm` resolves to `npm.ps1`, which can fail an AuthorizationManager check; use `npm.cmd` or `cmd /c`.
- Nova Pro repeatedly sent malformed tool arguments (`apply_patch` with `"false"` as a string) and was replaced by `amazon.ergo-1.0`.
- Ergo completed the scaffold task in 2m32s for about $0.08.

## S-3 SonarQube

Verified 2026-12-22 against SonarQube Cloud (EU, `sonarcloud.io`) with a user token sent as `Authorization: Bearer`. Projects: `dineshrajdhanapathyDD_RepoGuardian-NightOps-AI` (CI analysis) and `dineshrajdhanapathyDD_async` (Automatic Analysis, the target).

### Command run

`GET /api/measures/component`, `/api/qualitygates/project_status`, `/api/project_pull_requests/list`, `/api/issues/search` (with facets), `/api/organizations/search`, plus `spikes/github/03-checks.ts` which polls the GitHub commit checks and the SonarQube pull request endpoints after a push.

### Real output (redacted)

- `GET /api/organizations/search?organizations=dineshrajdhanapathydd` -> 200, one organization.
- `GET /api/measures/component?component=<key>&pullRequest=1&metricKeys=quality_gate_details,alert_status,coverage,...` -> 200. `quality_gate_details` is a JSON string `{"level":"OK|ERROR","conditions":[{"metric","op","period","error","actual","level"}],"ignoredConditions":false}`. For PR #1 of the NightOps repo at commit `2c1ed8e` it returned level ERROR with `new_reliability_rating` actual 4 and `new_coverage` actual 76.8; at commit `a47ca36` it returned OK with `new_coverage` 87.7.
- `GET /api/qualitygates/project_status?projectKey=<key>&pullRequest=1` (deprecated) -> 200, same conditions with `status`, `actualValue`, `errorThreshold`, `comparator`. It still answered on 2026-12-22.
- `GET /api/project_pull_requests/list?project=<key>` -> 200. Each entry has `key`, `branch`, `commit.sha`, `analysisDate`, `status.qualityGateStatus`. For PR #1 the `commit.sha` equalled the pushed head commit (`a47ca36bbd320cbfcc65c557638723c6bfec2ea9`, then `badb0b0f7018c184750ebbd05ca83e6be3c03ba3`).
- `GET /api/issues/search?componentKeys=<key>&organization=<org>&resolved=false&ps=500&facets=directories,types,severities,rules` -> 200 with `total`, `issues[]` (`rule`, `type`, `severity`, `component`, `line`, `message`) and `facets`; `pullRequest=<n>` and `directories=<a,b>` filters work. On the NightOps PR it returned the one bug `typescript:S2871` with file and line.
- GitHub shows a check run named `SonarCloud Code Analysis` on the head commit (`completed/success` or `completed/failure`, with a details URL to the SonarQube pull request page).
- Automatic Analysis on the `async` fork analyzed a pull request **39 seconds** after the branch was pushed (push 11:44:03Z, analysis 11:44:19Z, check run observed at 39 s). Its gate conditions did not include a coverage condition (no coverage data on Automatic Analysis).

### Conclusion

- **SHA binding is solved**: `project_pull_requests/list` returns the analyzed `commit.sha` together with the gate status, and GitHub carries the check run on the exact commit. The product requires both to agree with the pull request head SHA fetched from GitHub (design section 6.2).
- Primary gate read: `measures/component` with `metricKeys=quality_gate_details` and `pullRequest`. Fallback: `project_status`. Revision source: `project_pull_requests/list`.
- Findings source: `issues/search` with `organization`, `componentKeys`, `resolved=false`, `directories`, paging (`ps`, `p`).
- Latency: 39 s for Automatic Analysis on the fork; about 65 s for the CI job on the NightOps repo (job started 11:05:47Z, scan finished 11:06:51Z). `SONAR_WAIT_MIN=20` is generous.
- Not yet verified: the rule description endpoint (`api/rules/show`) and `api/hotspots/search`.

### CI analysis finding (2026-12-22)

- First CI run of PR #1 (GitHub Actions run 51031486644): typecheck, lint and tests with coverage passed on `ubuntu-latest`. The `SonarSource/sonarqube-scan-action@v8.5.1` step then failed with scanner exit code 3 and the message "You are running CI analysis while Automatic Analysis is enabled. Please consider disabling one or the other."
- A SonarQube Cloud project can use only one analysis method. Automatic Analysis was turned off for `RepoGuardian-NightOps-AI`, which needs CI analysis so that coverage is imported. It stays on for the target fork `async`, which has no CI workflow.
- Coverage: a file that no test imports is missing from the LCOV report, and SonarQube counts its lines as uncovered. The fix was `coverage.include: ["src/**/*.ts"]` in `vitest.config.ts` (new_coverage went from 76.8 to 87.7).

## S-4 GitHub

Verified 2026-12-22 with `spikes/github/01..04` against the fork `dineshrajdhanapathyDD/async` (default branch `master`), fine-grained token limited to this repository and the NightOps repository. 19 calls recorded in `spikes/github/out/calls.jsonl` (git-ignored). Scripts were written by Tirion session `sess_ab4ce036718b3149`.

### Command run

`node spikes/github/01-push-and-pr.ts`, `02-ready-comment.ts`, `03-checks.ts`, `04-cleanup.ts` (each printed `RESULT: PASS`).

### Real output (redacted)

| Operation | Call | Status | Permission reported by `X-Accepted-GitHub-Permissions` |
|---|---|---|---|
| Read repo | `GET /repos/{o}/{r}` | 200 | metadata=read |
| Push branch | `git push` over HTTPS, token only in `GIT_CONFIG_*` env, credential helper disabled | ok; `git ls-remote` sha equalled the local sha | contents=write |
| Create draft PR | `POST /repos/{o}/{r}/pulls` with `draft: true` | 201 | pull_requests=write |
| Find PR by branch | `GET /repos/{o}/{r}/pulls?head={o}:{branch}&state=all` | 200, exactly one match | pull_requests=read |
| Mark ready for review | `POST /graphql` mutation `markPullRequestReadyForReview` | 200; PR `draft` became false | (none reported) |
| Comment with marker | `POST /repos/{o}/{r}/issues/{n}/comments` | 201 | issues=write; pull_requests=write |
| List comments, find marker | `GET /repos/{o}/{r}/issues/{n}/comments` | 200; second ensure found the marker and posted nothing, one marked comment total | issues=read; pull_requests=read |
| Add label | `POST /repos/{o}/{r}/issues/{n}/labels` | 200 (the label `nightops` was created on the fork) | issues=write; pull_requests=write |
| Read PR | `GET /repos/{o}/{r}/pulls/{n}` | 200 (`mergeable` true, `mergeable_state` unstable while checks ran) | pull_requests=read; contents=read |
| Check runs / status | `GET /repos/{o}/{r}/commits/{sha}/check-runs`, `.../status` | 200 | checks=read; statuses=read |
| Close PR | `PATCH /repos/{o}/{r}/pulls/{n}` `state: closed` | 200 | pull_requests=write |
| Delete spike branch | `DELETE /repos/{o}/{r}/git/refs/heads/{branch}` | 204 | contents=write |

The merge endpoint was never called. Spike branch `nightops/spike-20261222114357`, PR #1 on the fork: closed, branch deleted.

### Conclusion

- **Minimum fine-grained token permissions:** Contents read and write, Pull requests read and write, Issues read and write (needed for comments and labels), Checks read, Commit statuses read, Metadata read. The permission headers show that comments and labels need Issues write even on pull requests.
- The GraphQL mutation `markPullRequestReadyForReview` works with this token, so the product can convert a draft to ready for review (risk R-5 closed).
- Comment idempotency by hidden marker works: list, find marker, post only if absent.
- `git push` with the token in `GIT_CONFIG_COUNT/KEY/VALUE` environment variables works on Windows without the credential manager (design 7).
- The product never deletes branches; branch deletion exists only in this spike script, guarded to `nightops/spike-*`.
