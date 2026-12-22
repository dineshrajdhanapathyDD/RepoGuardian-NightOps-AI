# Tirion prompts for RepoGuardian – NightOps AI

Paste these into Tirion (desktop app or terminal) with the workspace set to the NightOps repo folder. One prompt per session, in task order. Each prompt points Tirion at the specs, so it reads the detail itself. Status: **not yet tried in Tirion**; adjust wording if Tirion misreads one.

After each task: review the diff, run `npm test`, push `feat/<task-id>`, wait for the SonarQube PR gate, then add a row to `docs/tirion-evidence.md` (task id, Tirion session id from `tirion sessions list --json`, commit SHA, gate result).

## Common preamble (paste at the top of every prompt)

```
Project: RepoGuardian – NightOps AI. Read these first and follow them:
.kiro/specs/repoguardian-nightops/requirements.md, design.md, tasks.md.
Rules: Node 22, TypeScript strict, Vitest. Use only @future-agi/* packages (never the @omega scope).
Never invent SDK methods: use only what docs/verified-apis.md records; if a symbol is not recorded, stop and say so.
No secrets in code, logs or tests; use environment variables. Never commit to main; work on the current feature branch.
Write unit tests for new code (aim for 80%+ coverage). Plan first, then build, and keep the SonarQube checks passing.
Do only the task named below.
```

---

## M0 Foundation

**0.4 Scaffold**
```
Task 0.4. Create a Node.js 22 TypeScript (strict) project with Vitest and ESLint in this folder.
Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm
(never install anything from the @omega scope). Use github.com/future-agi/omega as the reference,
especially examples/cookbook/39-crash-safe-workflow and examples/cookbook/41-nightly-scheduled-agent.
Add .gitignore (state/, work/, .env, node_modules, coverage), .env.example from design.md section 14
(names only, no values), an MIT LICENSE for "Dineshraj Dhanapathy", a README stub, and the folder
layout from design.md section 1 (empty folders get a .gitkeep). Add one trivial passing test.
Do not write feature code yet.
```

**0.5 Sonar CI**
```
Task 0.5. Add sonar-project.properties and a GitHub Actions workflow that runs npm ci, vitest with
coverage (lcov), and the SonarQube Cloud scan using the SONAR_TOKEN repository secret. Set a Vitest
coverage threshold of 80% lines. Use SONAR_ORG and SONAR_PROJECT_KEY placeholders that I will fill in.
Do not exclude product code from analysis or coverage. Tell me which GitHub secret and Sonar settings I must add.
```

**0.6 Evidence log**
```
Task 0.6. Create docs/tirion-evidence.md with a table (task id, Tirion session id, date, commit SHA,
gate result) and docs/verified-apis.md with empty sections S-1 Omega, S-2 Tirion, S-3 SonarQube, S-4 GitHub,
each with "Command run", "Real output (redacted)", "Conclusion" subsections.
```

## Spikes (record results in docs/verified-apis.md)

**S-1 Omega** (spike code under `spikes/omega/`, not `src/`)
```
Task S-1. Write a spike under spikes/omega/. Using @future-agi/omega-core 1.9.0 only: define a 4-step
workflow (inputStep, toolStep, agentStep using the model in $NIGHT_MODEL, outputStep) with createOmega and
createProviderFromModel, run it with AgentWorkflowRunner, save each "workflow.checkpointed" event to disk
atomically (temp file + rename), and resume with runner.resume from the saved checkpoint. Then reproduce
examples/cookbook/39-crash-safe-workflow on Windows: spawn a child that is hard-killed mid-step, resume in
another process, and show the finished step did not run again. Also test a decisionStep with a branch edge
and a fallback edge. Record in docs/verified-apis.md the exact import names that compiled, how tools are
registered, how agent JSON output behaves, and the error text for a graph mismatch on resume. Also check that
node:sqlite works under Vitest. Do not touch src/.
```

**S-2 Tirion**: run by hand in a terminal, not inside Tirion. Follow the S-2 task in `tasks.md` and paste outputs into `docs/verified-apis.md`.

**S-3 SonarQube** (needs the target repo analyzed and `SONAR_TOKEN` in `.env`)
```
Task S-3. Write spikes/sonar/ scripts (Node, fetch, Authorization: Bearer from SONAR_TOKEN) that call, for the
project in SONAR_PROJECT_KEY: issues search on the default branch and on a pull request, rule text,
api/measures/component with metricKeys=quality_gate_details for a pull request, api/qualitygates/project_status
as fallback, and find which call returns the analysis revision (commit SHA) for a pull request. Print status code,
needed parameters, and response shape with secrets redacted. Save real sample responses to
test/fixtures/sonar/. Record findings in docs/verified-apis.md. Do not guess parameters: when a call fails, read
https://api-docs.sonarsource.com/content/cloud/v1/openapi and report what you found.
```

**S-4 GitHub** (needs `GITHUB_TOKEN` and a sandbox repo)
```
Task S-4. Write spikes/github/ scripts against the sandbox repo in SANDBOX_REPO: push a nightops/spike-1 branch
using the token through GIT_CONFIG_COUNT/GIT_CONFIG_KEY_0/GIT_CONFIG_VALUE_0 environment variables (not argv),
create a DRAFT pull request, find it by head=owner:branch, mark it ready for review with the GraphQL mutation
markPullRequestReadyForReview, post a comment containing a hidden marker and find it again, read check-runs and
commit status for the head SHA, then close the PR and delete only that spike branch. Record each response
shape, errors, and the minimum fine-grained token permissions needed in docs/verified-apis.md.
Never call any merge endpoint.
```

## M1 Core

**1.1** `Task 1.1. Implement config.ts (zod, fails with the exact variable name, fields from design.md section 14), redact.ts (exact secret values plus common token patterns), and events.ts (JSONL ledger, append and flush per line, UTC millisecond timestamps, redaction before writing; also inserts into the events table once task 1.2 exists, so expose a sink interface). Tests for each.`

**1.2** `Task 1.2. Implement the SQLite store with node:sqlite: schema.sql exactly per design.md section 8, migrations, typed repositories for each table, WAL and synchronous=FULL, and effects.claim/complete with the intent->done semantics. Tests: idem_key uniqueness, repeated claim returns the existing row, lease updates.`

**1.3** `Task 1.3. Implement src/omega/runtime.ts, checkpoint.ts and events.ts per design.md section 4, using only symbols recorded in docs/verified-apis.md. The checkpoint saver writes atomically, records the checkpoint row, and logs checkpoint.saved. Mirror workflow.step.started/finished into the steps table and the ledger. Tests: atomic write survives a simulated partial write; step events recorded.`

**1.4** `Task 1.4. Implement the conductor skeleton per design.md section 2: lock file with PID liveness and heartbeat freshness, shift create/resume, 60 s heartbeat timer logging RSS, SIGINT/SIGTERM stop flag, scan timer, loop running a placeholder workflow. CLI commands nightops shift and a partial nightops doctor. Tests: second process refuses while first is alive; stale lock takeover; heartbeat cadence with fake timers.`

**1.5** `Task 1.5. Implement recovery.ts per design.md section 9.1 and prove it with a toy 3-step workflow whose steps append to a side-effect file. Write a crash test in test/crash/ that spawns the real nightops process, hard-kills it between step 1 and step 2, restarts it, and asserts step 1 ran once, step 2 completed, and recovery.started, recovery.task_resumed, recovery.completed are in the log. It must pass on Windows.`

## M2 Scout, Triage, Tirion

**2.1** `Task 2.1. Implement src/tools/git.ts per tasks.md 2.1: clone/fetch cache, worktree add -B nightops/..., reset and clean restricted to task worktrees, diff stats, commit with NightOps-Task and NightOps-Attempt trailers, find commit by trailer, token injected by GIT_CONFIG_* env (never argv or logs). Use real git on a temp repo in tests.`

**2.2** `Task 2.2. Implement the read side of src/tools/github.ts (repo and default branch SHA, list nightops/* PRs, get PR head SHA and draft flag) with typed zod responses and backoff on 429/5xx. Use only calls recorded in docs/verified-apis.md. Add an integration test gated by NIGHTOPS_IT=1 against the sandbox repo.`

**2.3** `Task 2.3. Implement the read side of src/tools/sonar.ts (paged issues for the default branch, main gate, hotspot count, rule text) using only calls recorded in docs/verified-apis.md. Unit tests must use the recorded real responses in test/fixtures/sonar/.`

**2.4** `Task 2.4. Implement the deterministic prefilter per requirements FR-3.1 and FR-3.4: allowed types, severity floor, max effort, path allow/deny globs, skip findings in an open nightops PR or abandoned twice, stable idempotency key sha256(repo + finding keys). Table-driven tests for every exclusion and for determinism.`

**2.5** `Task 2.5. Implement the Triage Omega agent (design.md sections 3 and 4.4): small flat JSON output schema validated with zod, one repair retry, deterministic fallback ranking logged as triage.fallback, risk "high" never enqueued. Tests for valid, invalid and high-risk outputs, plus one integration test with the real model from NIGHT_MODEL gated by NIGHTOPS_IT=1.`

**2.6** `Task 2.6. Implement the scan-triage workflow per design.md section 4.4 with scout_repo, scout_sonar, prefilter, triage, enqueue (honoring MAX_TASKS_PER_SHIFT). Add an integration run that prints the queued tasks for the target repo.`

**2.7** `Task 2.7. Implement src/tools/tirion.ts per design.md section 5: child_process.spawn with shell:false, argument array, allow-listed environment (never GITHUB_TOKEN or SONAR_TOKEN), prompt on stdin, --result-file parsing, exit code and exit_classification mapping table, timeout kill, PID recorded on the attempt, orphan-kill helper that checks the process image name. Use the exact flags confirmed in docs/verified-apis.md S-2. Tests: mapping table, env allow-list, finding text never appears in argv, orphan detection. One real integration test in a temp repo gated by NIGHTOPS_IT=1.`

**2.8** `Task 2.8. Implement the prompt builder from design.md section 5.2 with finding text fenced as data, optional retry feedback, and rule description. Snapshot tests, and tests that injection strings stay inside the <finding> tags.`

## M3 Guardian, Sonar gate, GitHub

**3.1** `Task 3.1. Implement src/tools/tests.ts: run TEST_CMD in a worktree with a timeout, parse pass/fail and failing test names, cache the baseline by (base_sha, test_cmd) in the baselines table, report regressions versus baseline. Tests with real command output fixtures.`

**3.2** `Task 3.2. Implement guards: scope.ts (max diff lines, max files, denied paths .github/**, sonar-project.properties, lockfiles, .env*, deleted or skipped tests), suppressions.ts (NOSONAR, eslint-disable, @ts-ignore, istanbul ignore, .skip(, xit(), branch-policy.ts (assertNightopsRef with ^nightops/[a-z0-9._-]{3,80}$). Table-driven tests for every violation and for safe diffs.`

**3.3** `Task 3.3. Implement the write side of github.ts: push (assertNightopsRef first), find-or-create DRAFT PR, PR body with the hidden nightops marker, comment-once by marker, mark-ready (GraphQL as recorded in S-4), close PR. Every action goes through the effects ledger with reconcile-first behavior. There must be NO merge, approve, force-push or delete-branch function; add a test that fails if an export name matches merge|approve|force|delete. Integration test against the sandbox repo, gated by NIGHTOPS_IT=1, that cleans up its own PR and branch.`

**3.4** `Task 3.4. Implement the gate side of sonar.ts: awaitGate(prNumber, headSha) polls with backoff until the analysis revision equals headSha or SONAR_WAIT_MIN expires, reads gate conditions and PR new issues, stores gate_results. Treat a missing or mismatched revision as not passed. Tests from recorded real responses: stale revision, pending, ERROR, OK, 429. Integration test on a real PR.`

**3.5** `Task 3.5. Implement the Quality Guardian Omega agent (facts JSON in, GuardianVerdict out, small flat schema) and the decide rule from design.md section 3: accept is honored only when tests pass, scope is ok, gate status is OK and gate revision equals the PR head SHA; otherwise downgrade to retry or abandon. Write a full truth-table unit test proving an agent "accept" can never pass a failing condition.`

**3.6** `Task 3.6. Assemble the repair-task workflow per design.md section 4.5 (prepare, baseline, fix, verify_local, publish, await_sonar, guardian, decide, mark_ready or record_retry or close_pr) with the timeouts listed, reconcile-first behavior in every step through the effects ledger, attempt and task state transitions, and retry as a new attempt. Tests: graph validates, state transitions, each step's reconcile behavior using real git and a stand-in only for the remote inside tests.`

## M4 Morning report

**4.1** `Task 4.1. Implement report/facts.ts: SQL aggregations and lists per design.md section 12 (counts by state, PR links, gate results, failures, recoveries, durations, cost with null shown as unknown). Tests against a database seeded from a real shift.`

**4.2** `Task 4.2. Implement the Reporter Omega agent (narrative of at most 120 words), verify-narrative.ts (every number and PR id must exist in the facts; otherwise substitute a template and log report.narrative_replaced), and render.ts producing markdown and JSON with the sections in requirements FR-12.3. Tests: verifier accepts valid text and rejects invented numbers; renderer snapshot with a failing shift so the "what went wrong" section is non-empty.`

**4.3** `Task 4.3. Implement the morning-report workflow, run it automatically at shift end, and add nightops report <shiftId>.`

## M5 Reliability

**5.1** `Task 5.1. Add the retry and error policy: backoff for 429/5xx, Tirion exit 75 not consuming an attempt, needs_human for permission_fail, one failing task never stops the shift, a memory sample event every 10 minutes. Tests per error class.`

**5.2** `Task 5.2. Implement nightops verify-run per design.md section 11. Exit non-zero if span < 6h, longest gap > 5 min, operator input events > 0, a ready PR has a gate revision different from its head SHA, or a duplicate effect exists. Tests with synthetic logs for each failure.`

**5.3** `Task 5.3. Write scripts/run-night.ps1 (watchdog loop that restarts a non-zero exit, logs each restart, prints power-plan warnings), scripts/pull-the-plug.ps1 -At <step> (watches the database for the step, hard-kills the node process tree, restarts), a bash equivalent, and scripts/sanitize-runs.`

**5.4** `Task 5.4. Write the crash matrix tests in test/crash/: real nightops process hard-killed during fix, after push before PR, during await_sonar, during mark_ready, and during report generation using NIGHTOPS_FAULT (honored only when NIGHTOPS_ENV=test). Assert exactly one commit, branch, PR and comment per action and no repeated completed steps.`

## M7 Dashboard

**7.1** `Task 7.1. Implement the read-only API with node:http bound to 127.0.0.1 per design.md section 13: /api/shift, /api/tasks, /api/tasks/:id, /api/events, /api/recovery, /api/report, /api/stream (SSE). Open SQLite read-only. Optional DASHBOARD_TOKEN. Tests on a seeded database.`

**7.2** `Task 7.2. Scaffold dashboard/ with Vite, React, TypeScript and Tailwind CSS. npm run build must output dashboard/dist, and nightops serve must serve it.`

**7.3** `Task 7.3. Build the Overview, Tasks (board by state) and Task detail pages (timeline of steps, Tirion result, diff stats, gate conditions table, PR link and head SHA, effects) using the real API.`

**7.4** `Task 7.4. Build the Log (filterable tail), Recovery (crash and resume timeline with a "no duplicate effects" check) and Morning Report pages.`

**7.5** `Task 7.5. Add component tests (Vitest + Testing Library) using fixtures taken from a real shift, and a Playwright script that saves screenshots of every page to docs/screenshots/.`

## M8 Docs

**8.2** `Task 8.2. Write the README: what each agent does, architecture diagram from design.md, setup, .env.example explanation, how to run a shift, how to run the pull-the-plug test (two commands), safety guarantees (never merges, branch policy, gate rule), tools used (Tirion main, Kiro for specs), link to the SonarQube project, and an evidence index (runs/, verify-run output, crash drill, tirion-evidence).`
