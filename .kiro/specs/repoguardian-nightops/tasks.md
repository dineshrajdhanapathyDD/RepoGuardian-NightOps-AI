# Tasks: RepoGuardian – NightOps AI

Status: **DRAFT for approval. Nothing here has been executed.** References: `requirements.md` (FR/NFR/AC), `design.md` (§).

Legend: **[USER]** only you can do it (accounts, tokens, GitHub UI). **[TIRION]** is implemented by a Tirion session using the given prompt (qualification rule C-2). **[GATE]** a checkpoint that must pass before continuing. `Est` is wall-clock hours with Tirion doing the typing, including verification. `Dep` lists prerequisite task ids.

---

## 1. How every task is executed

1. Create a branch `feat/<task-id>`. Never commit to `main` (exception: the single bootstrap commit, decision D-5).
2. Run Tirion in the repo with the task's prompt. Always start with `Plan first, then build. Keep the SonarQube checks passing.` (the event's own recommended opener).
3. Review the diff. Run `npm test`. Push the branch.
4. SonarQube Cloud analyzes the PR. Fix what it reports (ideally Tirion does, via Vortex). Gate must be `OK`.
5. Append to `docs/tirion-evidence.md`: task id, Tirion session id (`tirion sessions list --json`), date, commit SHA, gate result.
6. You merge the PR in the GitHub UI (about 5 merges in total, grouped by milestone, see §3).

**Generic Definition of Done (applies to every task):** code type-checks in strict mode; new code has unit tests; `npm test` passes; no secrets in diff; PR gate `OK`; evidence row added; requirement ids listed in the PR description.

**Rule 2 from the brief, enforced:** no integration code is written before its spike (S-1 to S-4) has produced real output in `docs/verified-apis.md`.

---

## 2. Time box (all times IST)

| Milestone | Gate | Target (hours after approval, A) | Absolute limit |
|---|---|---|---|
| M0 Foundation + accounts | G0 repo + Sonar gate green on skeleton | A+2 | – |
| Spikes S-1..S-4 | G1 `docs/verified-apis.md` complete | A+5 | – |
| M1 Core + crash resume proof | G2 real SIGKILL resume test passes | A+9 | – |
| M2 Scout, Triage, Tirion | tools proven individually | A+14 | – |
| M3 Guardian, Sonar, GitHub | **G3 first real end-to-end PR** | A+19 | **12-23 06:00** (else apply cut list) |
| M4 Morning report | report from a real shift | A+21 | – |
| M5 Reliability + 1 h soak | **G4 soak clean** | A+24 | – |
| M6 7-hour night run | **G5 launch** | A+26 | **12-23 12:00 hard latest** |
| M7 Dashboard (built during the run) | pages on real data | during run | – |
| Crash drill, video, docs, submit | G6 submitted | – | target 12-23 18:00, deadline **12-23 23:59** |

**Reality check.** The critical path to launch is about 26 hours of focused work. If A is mid-morning on 12-22 you can launch the night run overnight (best story: it literally runs at night). If A slips past about 12-22 22:00, launch lands on the 12-23 12:00 hard limit with no slack. Decide on approval whether to push through the night.

**Cut list (apply in this order if G3 is late):**
1. `MAX_ATTEMPTS_PER_TASK=1` (no retries, no feedback loop).
2. Drop issue grouping and the Triage "grouping" output.
3. Dashboard reduced to Overview + Tasks + Morning Report.
4. Crash scenarios reduced to `fix` and `publish`.
5. Skip Slack/Discord webhook (already a stretch).
Never cut: Tirion delegation, SHA-bound gate check, checkpoints and resume, JSONL log, `verify-run`, morning report, README, SonarQube gate on `main`.

---

## 3. Milestone PRs (your merges)

| PR | Contains | Phase |
|---|---|---|
| PR-A | M0 scaffold + Sonar CI | 1 |
| PR-B | Spikes docs + M1 core | 2 |
| PR-C | M2 + M3 (scout → publish) | 3, 4, 5, 6 |
| PR-D | M4 report + M5 reliability + `verify-run` + scripts | 7, 9 |
| PR-E | M7 dashboard + docs + evidence | 8, 11 |

Smaller task branches are stacked inside each milestone branch; each push gets a SonarQube PR analysis.

---

## 4. Tasks

### M0. Foundation (Phase 1)

- [ ] **0.1 [USER] Confirm decisions and install Tirion.** Answer D-1..D-7 from `requirements.md`. Install Tirion with the official PowerShell command from the Tirion README; run `tirion --version` and `tirion doctor`. Pick a Tirion model. Est 0.5 h. Dep: approval.
- [ ] **0.2 [USER] Create the NightOps repo and accounts.** New **empty** public GitHub repo (no README/license), send me the URL. Create SonarQube Cloud organization and import it. Create tokens: fine-grained GitHub PAT (target repo + NightOps repo), `SONAR_TOKEN`, model key. Put them in a local `.env`, never in chat. Est 0.5 h. Dep: 0.1.
- [ ] **0.3 [USER + TIRION] Prepare the target repo (D-1).** Fork or create the repo, enable branch protection on its default branch, import it into SonarQube Cloud, enable PR analysis (CI workflow with the Sonar scan action, or automatic analysis, whichever S-3 confirms), run a first analysis on the default branch. Confirm it has ≥ 40 open low-risk findings and a working `TEST_CMD`. Est 1 h. Dep: 0.2. Req: R-6.
- [ ] **0.4 [TIRION] Scaffold NightOps.** Prompt: *"Create a Node.js 22 TypeScript (strict) project with Vitest and ESLint. Install @future-agi/omega-core, @future-agi/omega-sdk and @future-agi/omega-memory from npm (never from the @omega scope). Add .gitignore (state/, work/, .env, node_modules, coverage), .env.example from design.md §14, MIT LICENSE with my name, README stub, and the folder layout from design.md §1. Plan first, then build, and keep the SonarQube checks passing."* Tests: `npm test` runs one trivial test. Est 0.5 h. Dep: 0.2. Req: NFR-7, NFR-11.
- [ ] **0.5 [TIRION] Sonar CI for NightOps.** `sonar-project.properties`, GitHub Actions workflow: `npm ci`, `vitest --coverage` (lcov), Sonar scan with `SONAR_TOKEN` secret. Coverage threshold 80 % in Vitest config. You add the secret in GitHub. Est 0.5 h. Dep: 0.4. **[GATE] G0:** PR gate `OK` on the skeleton; link recorded. Req: NFR-10, AC-6.
- [ ] **0.6 [TIRION] Evidence log.** Create `docs/tirion-evidence.md` (table template) and `docs/verified-apis.md` (empty sections S-1..S-4). Est 0.2 h. Dep: 0.4.

### Spikes: verify before building (brief rule 2, rule 3)

Each spike writes real captured output (secrets redacted) into `docs/verified-apis.md` and turns an UNVERIFIED row in `design.md §15` into VERIFIED, or changes the design.

- [ ] **S-1 Omega spike.** Install 1.9.0. Compile and run a 4-step workflow (`inputStep`, `toolStep`, `agentStep` with a real model, `outputStep`) using `createOmega`, `createProviderFromModel("$NIGHT_MODEL")`, `AgentWorkflowRunner`, an `onEvent` checkpoint saver, and `runner.resume`. Then reproduce cookbook 39 on **Windows**: child process killed with a hard kill mid-step, resume in another process, finished step not re-run. Record exact import names, how tools are registered, agent structured-output behavior, how `decisionStep` conditions and a `fallback` edge behave, and graph fingerprint mismatch error text. Also confirm `node:sqlite` works under Vitest. Est 1.5 h. Dep: 0.4. Req: FR-4, FR-9, FR-10.
- [ ] **S-2 Tirion spike.** In a throwaway repo: run `tirion --prompt - --format result-json --result-file ...` with the flag set from design §5.1; record the result JSON (`final_text`, `outcome`, `exit_classification`, `usage`), session id location, exit codes for success, timeout (`--timeout 5`), and `fail-on-ask`; confirm `--access workspace`, `--shell-sandbox required` on this machine, stdin prompt handling in a spawned child (UTF-8), `tirion vortex status` with the `TIRION_VORTEX_*` variables, `tirion secrets scan` flags, `tirion sessions list --json`. Est 1 h. Dep: 0.1, 0.2. Req: FR-5, R-2, R-3.
- [ ] **S-3 SonarQube spike.** With the real token and the target project: confirm `issues/search` parameters (default branch, PR, types, severities, effort), rule text endpoint, `measures/component?...quality_gate_details` for a PR, fallback `project_status`, and **which call returns the analysis revision for a PR** (or the SonarQube check name on the head commit). Measure PR analysis latency from push to gate availability on 3 pushes. Record 429 behavior if seen. Est 1.5 h. Dep: 0.3. Req: FR-7, R-4.
- [ ] **S-4 GitHub spike.** In the sandbox repo: `git push` of a `nightops/*` branch with token via `GIT_CONFIG_COUNT/KEY/VALUE` env on Windows, draft PR create (`draft: true`), find PR by `head=owner:branch`, `markPullRequestReadyForReview` via GraphQL, comment with marker and re-find it, labels, check-runs/status on a head SHA, PAT permission set actually required. Close the test PR afterward. Est 1 h. Dep: 0.2. Req: FR-8, R-5.
- [ ] **G1 [GATE]** All four spikes recorded. Update `design.md` where reality differs. You re-approve any design change before M1 continues. Est 0.2 h.

### M1. Core and crash-resume proof (Phase 2)

- [ ] **1.1 [TIRION] Config, redaction, ledger.** `config.ts` (zod, fails with the exact variable name), `redact.ts` (exact secret values + token patterns), `events.ts` ledger writing JSONL (append + flush) and DB row. Tests: config errors, redaction, ledger line shape, UTC millisecond timestamps. Est 1 h. Dep: S-1. Req: FR-11, FR-15, NFR-4.
- [ ] **1.2 [TIRION] SQLite store.** `schema.sql` from design §8, migrations, typed repositories (`shifts`, `processes`, `tasks`, `attempts`, `steps`, `checkpoints`, `effects`, `gate_results`, `baselines`, `events`), `effects.claim/complete`. WAL, `synchronous=FULL`. Tests: unique `idem_key`, effects claim semantics (intent → done, repeat claim), lease updates. Est 1.5 h. Dep: S-1. Req: FR-9, FR-10.2.
- [ ] **1.3 [TIRION] Omega runtime wrapper.** `runtime.ts`, `checkpoint.ts` (atomic write + DB row + ledger), `events.ts` (mirror step events). Uses only symbols proven in S-1. Tests: checkpoint file is atomic (simulate partial write), step events recorded. Est 1 h. Dep: 1.1, 1.2.
- [ ] **1.4 [TIRION] Conductor skeleton.** Lock file with liveness check, shift create/resume, heartbeat timer (60 s, RSS in data), signal handling, scan timer, loop that runs a placeholder workflow. CLI: `nightops shift`, `doctor` (partial). Tests: second process refuses while first alive; stale lock takeover; heartbeat cadence with fake timers. Est 1.5 h. Dep: 1.3. Req: FR-1, FR-14.
- [ ] **1.5 [TIRION] Recovery core.** `recovery.ts` per design §9.1 using a toy 3-step workflow with a side-effect file. **Crash test:** a parent test spawns the real `nightops` process, hard-kills it between steps 1 and 2, restarts, asserts step 1 ran once, step 2 completed, `recovery.*` events present. Est 2 h. Dep: 1.4. Req: FR-10. **[GATE] G2:** crash test passes on Windows. This is the single most important early proof; do not continue past it with failures.

### M2. Scout, Triage, Tirion (Phases 3 and 4)

- [ ] **2.1 [TIRION] `git.ts`.** Clone/fetch cache, `worktree add -B nightops/...`, reset/clean (worktree-only guard), diff stats, commit with trailers, find commit by trailer, token via env config, no token in argv or logs. Tests on a temp repo (real git). Est 1 h. Dep: S-4, 1.1.
- [ ] **2.2 [TIRION] `github.ts` read side.** Get repo/default branch/SHA, list `nightops/*` PRs, get PR (head SHA, draft). Typed responses, 429/5xx backoff. Integration test against the sandbox repo. Est 0.7 h. Dep: S-4, 1.1.
- [ ] **2.3 [TIRION] `sonar.ts` read side.** Issues for default branch (paged), main gate, hotspot count, rule text. Parse with zod; unit tests use **recorded real responses** from S-3. Est 1.5 h. Dep: S-3, 1.1.
- [ ] **2.4 [TIRION] Prefilter.** Deterministic filter per FR-3.1 with config; stable task idempotency key. Tests: each exclusion reason, determinism, dedup. Est 1 h. Dep: 2.3, 1.2. Req: FR-3.1, FR-3.4.
- [ ] **2.5 [TIRION] Triage agent.** Omega agent, small flat JSON schema, one repair retry, deterministic fallback, `high` risk never enqueued. Tests: valid output, invalid output → fallback event, high-risk dropped. One real-model integration test. Est 1.5 h. Dep: 2.4, S-1. Req: FR-3.
- [ ] **2.6 [TIRION] `scan-triage` workflow.** Nodes per design §4.4, `enqueue` honoring task cap. Integration run against the target repo prints queued tasks. Est 1 h. Dep: 2.1, 2.2, 2.5.
- [ ] **2.7 [TIRION] `tirion.ts`.** `spawn` (no shell), allow-listed env, prompt on stdin, `--result-file` parse, exit/classification mapping per design §5.3, timeout kill, PID recorded, orphan kill helper (image-name check). Tests: mapping table, env allow-list excludes tokens, argument array never contains finding text outside stdin, orphan detection. One real integration test in a temp repo. Est 2 h. Dep: S-2, 1.2. Req: FR-5.
- [ ] **2.8 [TIRION] Prompt builder.** Template from design §5.2 with fenced data, feedback injection. Tests: template snapshot, injection strings stay inside `<finding>`. Est 0.4 h. Dep: 2.7.

### M3. Guardian, Sonar gate, GitHub (Phases 5 and 6)

- [ ] **3.1 [TIRION] `tests.ts` + baseline cache.** Run `TEST_CMD` in a worktree with timeout, parse pass/fail and failing test names (parsing strategy depends on the target's runner; recorded in S-3/0.3), cache by `(base_sha, test_cmd)`. Tests: regression detection logic with real command output fixtures. Est 1 h. Dep: 2.1, 1.2. Req: FR-6.1.
- [ ] **3.2 [TIRION] Guards.** `scope.ts` (size, file count, denied paths, test deletion/skip detection), `suppressions.ts` (NOSONAR, eslint-disable, @ts-ignore, istanbul ignore, `.skip(`, `xit(`), `branch-policy.ts`. Tests: table-driven for every violation, safe diffs pass. Est 1 h. Dep: 2.1. Req: FR-6.2, FR-8.1.
- [ ] **3.3 [TIRION] `github.ts` write side.** Push with `assertNightopsRef`, find-or-create **draft** PR, PR body with marker, comment-once by marker, mark-ready (GraphQL if S-4 verified, else label fallback), close PR. All through the effects ledger. Export-surface test: no `merge|approve|force|delete`. Integration test on sandbox repo (creates and closes a real draft PR). Est 2 h. Dep: S-4, 1.2, 3.2. Req: FR-8.
- [ ] **3.4 [TIRION] `sonar.ts` gate side.** `awaitGate(prNumber, headSha)`: poll with backoff until the analysis revision equals `headSha` or timeout; read gate conditions and PR new issues; store `gate_results`. Tests with recorded responses: stale revision, pending, ERROR, OK, 429. Integration on a real PR. Est 2 h. Dep: S-3, 3.3. Req: FR-7.
- [ ] **3.5 [TIRION] Guardian agent and decision rule.** Agent input = facts JSON; output `GuardianVerdict`; `decide` enforces design §3 hard rule. Tests: full truth table (tests × scope × gate × SHA × agent verdict) proves an agent `accept` cannot pass a failing condition. Est 1.5 h. Dep: 3.1, 3.4, S-1. Req: FR-7.4.
- [ ] **3.6 [TIRION] `repair-task` workflow.** Assemble per design §4.5 with timeouts, effects-ledger reconciliation per step, attempt records, task state transitions, retry creation (if not cut). Tests: workflow graph validates; state transitions; each step's reconcile-first behavior with real git and a fake **only for the remote** inside tests. Est 2.5 h. Dep: 2.6, 2.7, 2.8, 3.3, 3.5. Req: FR-4, FR-10.2.
- [ ] **3.7 First real end-to-end PR.** Run one shift on the target repo with `MAX_TASKS_PER_SHIFT=1`. Observe: scan → triage → Tirion → tests → push → draft PR → SonarQube gate for the head SHA → ready for review. Fix what breaks. Est 1.5 h. Dep: 3.6. **[GATE] G3:** one PR ready for review with a gate result whose revision equals the head SHA. Apply cut list if past 12-23 06:00.

### M4. Morning report (Phase 7)

- [ ] **4.1 [TIRION] Facts.** `facts.ts`: SQL aggregations and lists per design §12; unknown cost stays null. Tests against a DB seeded from a real shift. Est 1 h. Dep: 3.7. Req: FR-12.1.
- [ ] **4.2 [TIRION] Reporter agent, verifier, renderer.** Narrative ≤ 120 words; `verify-narrative.ts` rejects any number or PR id not in facts and substitutes a template; `render.ts` outputs markdown + JSON with the sections in FR-12.3. Tests: verifier accepts valid, rejects invented numbers; renderer snapshot with a failing shift ("what went wrong" non-empty). Est 1.5 h. Dep: 4.1. Req: FR-12.
- [ ] **4.3 [TIRION] `morning-report` workflow + auto-run at shift end; `nightops report <shiftId>`.** Est 0.5 h. Dep: 4.2.

### M5. Reliability and tests (Phase 9)

- [ ] **5.1 [TIRION] Retry and error policy pass.** Backoff for 429/5xx, Tirion exit 75, `needs_human` for `permission_fail`, task-level failure isolation (one failing task never stops the shift), memory sample event every 10 min. Tests per error class. Est 1 h. Dep: 3.6. Req: NFR-1.
- [ ] **5.2 [TIRION] `verify-run`.** Per design §11, exit non-zero when AC-1 or AC-3 fail. Tests with synthetic logs (gap, missing heartbeat, ready PR with mismatched SHA, duplicate effect, operator-input event). Est 1 h. Dep: 1.1. Req: FR-11.3, AC-1.
- [ ] **5.3 [TIRION] Scripts.** `scripts/run-night.ps1` (watchdog loop, logs restarts, power-plan guard prints), `scripts/pull-the-plug.ps1 -At <step>` (+ `.sh` for WSL), `scripts/sanitize-runs`. Est 1 h. Dep: 1.4.
- [ ] **5.4 [TIRION] Crash matrix tests.** Real-process kill tests for `fix`, after-push-before-PR, `await_sonar`, `mark_ready`, report generation, using the real git and the sandbox GitHub repo with `NIGHTOPS_FAULT`. Assertions: one commit, one branch, one PR, one comment, no repeated completed step. Est 2 h. Dep: 3.6, 5.3. Req: AC-4.
- [ ] **5.5 Coverage and gate on `main`.** Raise unit coverage to ≥ 80 % on `src/` (no excluding product code), fix every Sonar issue in NightOps itself (using Tirion/Vortex; capture one before/after example for the demo), merge PR-C/PR-D, confirm gate `OK` on `main`. Est 1.5 h. Dep: 5.1, 5.2, 5.4. Req: AC-6, NFR-10.
- [ ] **5.6 1-hour soak on the target repo.** Full run with `SHIFT_DURATION_HOURS=1`, no touching. Run `verify-run`. Fix defects found. Est 1.5 h including waiting. Dep: 4.3, 5.5. **[GATE] G4:** soak finds no unhandled error; ready PRs have matching revisions.

### M6. The 7-hour night run (Phase 10)

- [ ] **6.1 Freeze and preflight.** Tag `night-run-1`; run the run from a clean checkout of the tag (`work` dir outside the repo being edited). Walk the preflight list in §6. Close or delete all leftover `nightops/*` PRs/branches from soak tests. Est 0.5 h. Dep: G4. **[GATE] G5.**
- [ ] **6.2 Start the run** with `scripts/run-night.ps1 -Hours 7`. Write the start time to `docs/run-notes.md` by script. Hands off the agents. Est 7 h (parallel with M7). Req: AC-1.
- [ ] **6.3 After the run.** `verify-run`, save output to `runs/night-1/verify-run.txt`, copy and sanitize log, morning report to `runs/night-1/`, open all ready PRs and screenshot them. Est 0.7 h. Dep: 6.2.

### M7. Dashboard (Phase 8, built during the night run)

- [ ] **7.1 [TIRION] Read-only API.** `node:http` server on `127.0.0.1`, routes from design §13, read-only DB handle, SSE stream, optional token. Tests on a seeded DB. Est 1 h. Dep: 1.2 (schema), real data from 5.6. Req: FR-13.2.
- [ ] **7.2 [TIRION] Dashboard scaffold.** Vite + React + TS + Tailwind in `dashboard/`, build output served by `nightops serve`. Est 0.5 h. Dep: 7.1.
- [ ] **7.3 [TIRION] Overview, Tasks, Task detail pages.** Real data from the soak or night run. Est 2 h. Dep: 7.2.
- [ ] **7.4 [TIRION] Log, Recovery, Morning Report pages.** Est 1.5 h. Dep: 7.3.
- [ ] **7.5 [TIRION] Component tests and screenshots.** Vitest + Testing Library on fixtures from a real shift; screenshots to `docs/screenshots/` via Playwright. Est 1 h. Dep: 7.4. Req: AC-8.

### M8. Docs, drill, video, submission (Phase 11)

- [ ] **8.1 Crash drill (separate 20-minute run).** Execute §7 on camera, save `docs/crash-drill.md` with log excerpts and SQL assertions. Est 1 h. Dep: G4 (can run before or after the night run, not during). Req: AC-4.
- [ ] **8.2 [TIRION] README.** What the agents do, architecture diagram, setup, `.env.example`, how to run, how to run the pull-the-plug test, safety guarantees, tool list including **Kiro (specs)** as required by the event rules, link to SonarQube project, evidence index. Est 1 h. Dep: 6.3.
- [ ] **8.3 Demo video.** Storyboard in §8. Record Tirion building (captured as you work), dashboard, crash drill, `verify-run`, report. Est 1.5 h. Dep: 8.1, 7.5.
- [ ] **8.4 Posts and feedback form.** X post (tag @SonarSource, @FutureAGI_, @WeMakeDevs) and LinkedIn post (Sonar, Future AGI, WeMakeDevs); Tirion and Omega feedback form; star the Omega repo (draw). Est 0.5 h.
- [ ] **8.5 Submit.** Checklist in §9. Target 12-23 18:00 IST. Est 0.5 h.

---

## 5. Dependencies and implementation sequence

```mermaid
flowchart LR
  t0_1-->t0_2-->t0_4-->t0_5
  t0_2-->t0_3
  t0_4-->S1
  t0_1-->S2
  t0_3-->S3
  t0_2-->S4
  S1&S2&S3&S4-->G1
  G1-->t1_1 & t1_2
  t1_1 & t1_2-->t1_3-->t1_4-->t1_5-->G2
  G1-->t2_1 & t2_2 & t2_3
  t2_3-->t2_4-->t2_5-->t2_6
  t2_1 & t2_2-->t2_6
  S2-->t2_7-->t2_8
  t2_1-->t3_1 & t3_2
  t3_2-->t3_3-->t3_4-->t3_5
  t2_6 & t2_8 & t3_1 & t3_3 & t3_5-->t3_6-->t3_7-->G3
  G3-->t4_1-->t4_2-->t4_3
  t3_6-->t5_1 & t5_4
  t5_3-->t5_4
  t1_1-->t5_2
  t5_1 & t5_2 & t5_4-->t5_5-->t5_6-->G4-->t6_1-->t6_2-->t6_3
  t1_2-->t7_1-->t7_2-->t7_3-->t7_4-->t7_5
  G4-->t8_1
  t6_3 & t8_1 & t7_5-->t8_3-->t8_5
  t6_3-->t8_2-->t8_5
```

**Parallelizable (if a second Tirion session or helper is available):** 2.1/2.2/2.3, 3.1/3.2, 5.2/5.3, and all of M7 after 1.2. **Critical path:** 0.1 → 0.2 → 0.4 → S-1 → 1.x → 1.5 → 2.7 → 3.3 → 3.4 → 3.6 → 3.7 → 5.4 → 5.6 → 6.x.

---

## 6. Testing requirements

| Layer | What | Where it runs | Pass criterion |
|---|---|---|---|
| Unit | config, redaction, branch policy, guards, prefilter, triage fallback, effects ledger, gate decision truth table, Tirion result mapping, verify-narrative, report facts, verify-run, Sonar parsers (recorded real responses) | `npm test` | all pass; coverage ≥ 80 % lines on `src/` |
| Integration | GitHub sandbox repo (real draft PRs), Sonar read/gate on the real project, Tirion headless in a temp repo, Omega workflow with a real model | `NIGHTOPS_IT=1 npm run test:it` | all pass; creates and cleans up its own PRs/branches |
| Crash | real `nightops` process hard-killed at each step in design §9.2 and restarted | `npm run test:crash` | exactly one commit/branch/PR/comment per task action; no repeated completed step |
| Dashboard | component tests on real-shift fixtures | `npm test` (dashboard) | pass |
| System | 1 h soak, then the 7 h run | scripts | `verify-run` exit 0 |
| Static | `tsc --noEmit`, ESLint, secret scan of repo and `runs/` | CI + pre-publish | clean |

Rules: no mocks of GitHub, SonarQube, Tirion or Omega in production code paths; recorded real responses only as unit fixtures; the shift command refuses to run when `NIGHTOPS_ENV=test` or `NIGHTOPS_FAULT` is set.

**Preflight checklist for the long run (task 6.1):**
- [ ] `nightops doctor` all green, including `tirion vortex status`.
- [ ] Power: plugged in; sleep, hibernate, display-off timeouts set to never (`powercfg`); Windows Update paused for ≥ 3 days and no pending restart; lid-close action none.
- [ ] Stable network; GitHub, Sonar and model tokens valid for ≥ 24 h; model spending cap or alert set.
- [ ] Target repo: ≥ 40 candidate findings, no stale `nightops/*` branches or PRs, branch protection on, default branch gate `OK`.
- [ ] Free disk ≥ 10 GB; `state/` and `work/` empty; log directory `runs/night-1/` empty.
- [ ] Run from the tagged checkout; `.env` copied, not edited afterward.
- [ ] Antivirus exclusions not required, but confirm `tirion` and `git` start from a non-interactive shell.
- [ ] Screen recorder is **not** running during the window (avoid load and prompts).

---

## 7. Six-hour unattended execution test (AC-1)

**Procedure**
1. Start: `powershell -File scripts/run-night.ps1 -Hours 7`. The script writes `shift.started` time and host details to the log.
2. Hands off. Read-only observation (the dashboard, `Get-Content -Wait` on the log) is allowed. Do not edit config, send input to agents, restart anything or answer prompts. Any operator action is logged as `operator.*` by the scripts you use and must be absent.
3. The shift ends itself at +7 h, generates the morning report, and exits 0.

**Evidence (all must exist)**
- `runs/night-1/night-1.jsonl` (sanitized copy of the log), `verify-run.txt`, `morning-report.md/.json`, `docs/run-notes.md`.
- `verify-run` output shows: span ≥ 6:00:00, longest gap ≤ 5 min, heartbeats every 60 s ± tolerance, restarts listed (target 0), operator-input events 0, ready PRs with matching revision, duplicate effects 0.

**If it fails before 6 h** (bug, sleep, network): fix, then restart a **new** shift. This is why launch has a hard latest time of 12-23 12:00 IST. A watchdog restart after an unplanned crash is still logged and shown honestly, but aim for a clean run.

---

## 8. Crash recovery demonstration (AC-4)

Separate 20-minute shift on the target repo, `SHIFT_DURATION_HOURS=0.33`, 3 tasks.

| # | Kill point | Command | Expected after restart |
|---|---|---|---|
| 1 | During Tirion run | `scripts/pull-the-plug.ps1 -At fix` | `recovery.task_resumed` at node `fix`; orphan Tirion killed; worktree reset; prior steps (`prepare`, `baseline`) **not** in the log again; task completes |
| 2 | After push, before PR | `-At publish` | no new push needed; PR found or created exactly once |
| 3 | During Sonar wait | `-At await_sonar` | resumes polling; gate for the same SHA; no second analysis trigger |

**Assertions (script prints PASS/FAIL):** `SELECT count(*) FROM effects WHERE state='done' GROUP BY idem_key HAVING count(*)>1` returns no rows; GitHub shows one PR per branch; commit trailer count 1; log has `recovery.started` and `recovery.completed`; step names after the crash do not include completed steps.

Judges can reproduce: README section "Pull-the-plug test" gives the two commands. Record this live for the video (it is the longest segment).

---

## 9. Demo storyboard (≤ 3:00, target 2:50)

| Time | Content |
|---|---|
| 0:00 – 0:15 | One sentence: "RepoGuardian fixes SonarQube issues overnight with Tirion, on Omega, and never merges." Show the final artifact: a ready PR and the morning report. |
| 0:15 – 0:50 | **Built with Tirion:** short cuts of Tirion sessions (plan, build, Vortex finding fixed), SonarQube Cloud project with gate `OK` on `main`. |
| 0:50 – 1:25 | **Agents at work:** dashboard; Scout → Triage → Tirion fix → tests → draft PR → SonarQube gate for the head SHA → ready. Show gate conditions and the SHA match. |
| 1:25 – 2:15 | **Pull the plug (longest):** kill during `fix`, restart, log shows `recovery.task_resumed`, no repeated steps, one PR. |
| 2:15 – 2:40 | **6-hour proof:** `verify-run` output, timestamps span, heartbeat chart. |
| 2:40 – 3:00 | **Morning report** on screen long enough to read, including "what went wrong". Close with the repo link. |

---

## 10. Submission checklist

**Qualification (from the event page)**
- [ ] Public GitHub repo, first commit after 2026-12-17 00:01 IST (check `git log --reverse`).
- [ ] Built with Tirion: `docs/tirion-evidence.md` populated; other tools used (including Kiro for specs) listed in README.
- [ ] SonarQube Cloud project link; gate `OK` on `main` (screenshot in `docs/screenshots/`).
- [ ] Agents run on Omega (`@future-agi/*` packages only; no `@omega` scope).
- [ ] ≥ 6 h unattended run log in `runs/` with timestamps; `verify-run` output included.
- [ ] Pull-the-plug test passes and is shown in the video; README tells judges how to run it.
- [ ] Demo video ≤ 3 min, public link, shows Tirion building, agents working, pull-the-plug.
- [ ] Tirion and Omega feedback form submitted.
- [ ] Every team member registered.

**Repo hygiene**
- [ ] README: what the agents do, how to run, `.env.example`, safety guarantees.
- [ ] MIT LICENSE with your name. No secrets, tokens, AWS account ids, personal email; commits use the GitHub noreply address.
- [ ] Secret scan of repo, `runs/`, screenshots clean. `runs/` sanitized.
- [ ] Open `nightops/*` PRs on the target repo are left unmerged and linked from the report.

**Bonuses**
- [ ] Morning report visible in the video and in `runs/night-1/`.
- [ ] X post and LinkedIn post live before the deadline, tagging Sonar, Future AGI, WeMakeDevs; links added to the submission.
- [ ] Omega repo starred (draw entry).

**Submit**
- [ ] Submit on the Night Shift page by 12-23 18:00 IST target (hard deadline 23:59 IST).
- [ ] Open every submitted link in a logged-out browser window to confirm it works.

---

## 11. Phase mapping (your 11 phases)

| Phase | Tasks |
|---|---|
| 1 Foundation and specs | 0.x, spikes, G1 |
| 2 Omega orchestrator and persistent state | 1.x, G2 |
| 3 Scout and Triage | 2.1 – 2.6 |
| 4 Tirion integration | 2.7, 2.8 |
| 5 Quality Guardian and SonarQube | 3.1, 3.2, 3.4, 3.5 |
| 6 GitHub PRs | 3.3, 3.6, 3.7 |
| 7 Morning Report | 4.x |
| 8 React dashboard | 7.x |
| 9 Testing and reliability | 5.x |
| 10 Six-hour run and crash demo | 6.x, 8.1 |
| 11 Documentation and submission | 8.2 – 8.5 |
