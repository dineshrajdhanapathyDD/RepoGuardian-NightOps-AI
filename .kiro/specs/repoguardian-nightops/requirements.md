# Requirements: RepoGuardian – NightOps AI

WeMakeDevs **Night Shift** Hackathon 2026 (Dec 17–23 IST). Status: **DRAFT for approval. No implementation has started.**

Sources checked while writing this spec (all fetched 2026-12-22): the [hackathon page](https://www.wemakedevs.org/hackathons/nightshift), the [crash-recovery blog](https://www.wemakedevs.org/blogs/how-to-build-agents-that-pick-up-after-a-crash), the [Omega docs](https://docs.futureagi.com/docs/omega) and [cookbook](https://github.com/future-agi/omega/tree/main/examples/cookbook), the [Tirion reference](https://www.tirioncode.com/reference/), the [SonarQube Cloud Web API page](https://docs.sonarsource.com/sonarqube-cloud/appendices/web-api) and the [GitHub REST pull-request docs](https://docs.github.com/en/rest/pulls/pulls).

---

## 0. Read first: constraints that shape this spec

| # | Fact | Consequence |
|---|------|-------------|
| C-1 | Today is **2026-12-22 01:11 IST**. Submissions close **2026-12-23 23:59 IST** (about 46 h). | Scope is cut to the smallest system that still qualifies and scores. The 6-hour run must **start no later than 2026-12-23 12:00 IST**. Target start: the night of 12-22. |
| C-2 | Qualification requires the project to be **built with Tirion** ("Tirion has to be the main tool you build with"), connected to SonarQube Cloud with a **passing gate on `main`**. | Tirion is not installed on this machine yet. Every implementation task in `tasks.md` is written as a Tirion prompt, and a Tirion evidence log is kept. Kiro writes specs; code is produced by Tirion. See decision D-4. |
| C-3 | Omega docs state "Subagents have not been run on Windows. Known issue." This machine is Windows 11 (build 26300). | The product does **not** use Omega's `CommandSubagentRunner`/`SubagentSupervisor`. Tirion is called by our own typed Omega tool that uses `child_process.spawn`. WSL2 Ubuntu is available as a fallback host. |
| C-4 | `@future-agi/omega-core`, `-sdk`, `-memory`, `omega` are all at **1.9.0** on npm (checked with `npm view`). The docs pages were generated from an older commit (docs say 1.7.0 on npm). The cookbook imports `@omega/core`, but the hackathon says **never install anything from the `@omega` scope**. | Use only `@future-agi/*` packages. Spike S-1 compiles every Omega symbol we use against 1.9.0 before any feature work. |
| C-5 | SonarQube Cloud's `api/qualitygates/project_status` is reported deprecated (community thread and a third-party guide; still answers). The community-documented replacement is `api/measures/component` with metric `quality_gate_details`. | Gate reading is isolated behind one module with the replacement as primary and the old endpoint as fallback. Spike S-3 confirms against our organization. |
| C-6 | Tirion's SonarQube integration (Vortex) is only active if the SonarQube Cloud **organization offers Vortex**. | Unverified for the user's organization. Spike S-2 checks `tirion vortex status`. If unavailable, the gate still comes from SonarQube PR analysis; the "Tirion + Sonar" score story weakens. |

---

## 1. Problem statement

Maintainers carry a standing backlog of small code-quality and security findings (bugs, code smells, vulnerabilities flagged by SonarQube). Nobody wants to fix them, but they accumulate. Existing "AI fixers" are hard to trust unattended: they may break tests, game the quality gate, open duplicate PRs after a crash, or leave no honest account of what happened.

**RepoGuardian – NightOps AI** is a small team of agents that works the night shift on one GitHub repository. Overnight it reads SonarQube findings, picks the safe ones, delegates each fix to the **Tirion** coding agent, proves the fix with local tests and the **SonarQube Cloud quality gate**, and opens GitHub pull requests that are ready for human review. It survives crashes by resuming from durable checkpoints (**Omega**), never merges anything, and leaves a candid morning report.

### Goals
- G-1. Unattended run of **at least 6 consecutive hours** with a genuine timestamped log.
- G-2. Real fixes, produced by Tirion, validated by tests and a SonarQube Cloud gate that is bound to the exact commit.
- G-3. "Pull the plug" at any step, restart, and no finished work is redone and no duplicate side effects occur (commits, PRs, comments).
- G-4. A morning report that is accurate, short, and admits failures.

### Non-goals (explicitly out of scope)
- Merging PRs, approving PRs, pushing to default/protected branches, force-pushing, deleting branches.
- Multi-repository fleets, multi-tenant use, authentication/authorization for the dashboard beyond localhost binding.
- Dependency-upgrade automation, security-hotspot auto-fixing (hotspots need human review; they are only reported).
- Hosting in the cloud. The run happens on the developer machine.
- Simulated integrations. Fakes exist only under `test/` and the shift command refuses to start with them.

---

## 2. Personas and user stories

**Maya, the maintainer** sleeps while the system works and reviews PRs in the morning. **Raj, the reviewer** judges whether a PR is safe to merge. **The operator** (the hackathon participant, then the judges) starts, kills and restarts the process and inspects logs.

| ID | Story |
|----|-------|
| US-1 | As Maya, I want the agents to scan my repository and find fixable SonarQube issues, so that the backlog shrinks without my effort. |
| US-2 | As Maya, I want issues ranked by value and risk, so that low-risk, high-impact fixes go first and risky ones are left alone. |
| US-3 | As Maya, I want each fix made by Tirion on its own branch, so that my default branch is never touched. |
| US-4 | As Raj, I want a PR to become "ready for review" only after tests pass and the SonarQube quality gate passes for the exact head commit, so that I can trust the label. |
| US-5 | As Raj, I want each PR to explain the finding, the change, the test result and the gate conditions, so that review is quick. |
| US-6 | As the operator, I want to kill the process at any moment and restart it, so that work resumes from the last checkpoint without duplicates. |
| US-7 | As Maya, I want a morning report listing what was fixed, what failed and why, what needs me, and how recovery went, so that I can start the day informed. |
| US-8 | As the operator, I want a dashboard showing live and historical shift state, so that I can verify the run without reading raw logs. |
| US-9 | As the operator, I want a verifiable run log (timestamps, heartbeats, no human input), so that I can prove a 6-hour unattended run. |
| US-10 | As Maya, I want hard safety limits (no merges, no secrets leaked, no gate-gaming edits, bounded cost), so that I can leave it running. |

---

## 3. Functional requirements

Each requirement has EARS-style acceptance criteria. "The system" means the NightOps process.

### FR-1 Shift lifecycle
- **FR-1.1** `nightops shift` starts a shift with an id, a start time, and an end time = start + `SHIFT_DURATION_HOURS` (default 7).
  - *AC:* WHEN a shift starts, THE system SHALL write a `shift.started` event with ISO-8601 UTC time and config (secrets redacted), and refuse to start if another live process holds the shift lock.
- **FR-1.2** The system SHALL keep working until the shift end time, scanning again every `SCAN_INTERVAL_MIN` (default 15) and monitoring open NightOps PRs even when the queue is empty.
  - *AC:* WHEN the queue is empty, THE system SHALL emit a heartbeat at least every 60 s and a scan at each interval.
- **FR-1.3** At shift end (or on SIGINT/SIGTERM) the system SHALL finish or checkpoint the current step, stop taking tasks, run the morning report, and exit 0.
- **FR-1.4** `nightops doctor` SHALL verify prerequisites (Node ≥ 22.18, `tirion` on PATH, `tirion vortex status`, GitHub token scopes, Sonar token, model credentials, writable state dir) and exit non-zero with a precise reason when something is missing.

### FR-2 Repository scouting (agent: Scout)
- **FR-2.1** The Scout SHALL read the target repository (`TARGET_REPO=owner/name`) from GitHub: default branch, head SHA, open NightOps PRs (head branch prefix `nightops/`).
- **FR-2.2** The Scout SHALL read unresolved SonarQube Cloud issues for the default branch and the default branch's gate status.
- **FR-2.3** The Scout SHALL keep a local clone and one git worktree per task under `work/`.
- **FR-2.4** Security hotspots SHALL be listed for the report but never auto-fixed.
  - *AC:* GIVEN a hotspot, THE system SHALL NOT create a task for it.

### FR-3 Triage and prioritization (agent: Triage)
- **FR-3.1** Deterministic pre-filter first: allowed issue types, severity floor, max estimated effort, file allow/deny globs, not already covered by an open NightOps PR, not abandoned twice before.
- **FR-3.2** An Omega agent (Triage) SHALL rank the filtered candidates, assign a risk label (`low|medium|high`), and propose groupings of same-rule/same-file findings. `high` risk tasks SHALL NOT be enqueued.
- **FR-3.3** The agent output SHALL be schema-validated. WHEN the output is invalid after one retry, THE system SHALL fall back to deterministic ranking (severity, then effort) and log `triage.fallback`.
- **FR-3.4** The queue SHALL be capped (`MAX_TASKS_PER_SHIFT`, default 40) and each task SHALL have a stable idempotency key `sha256(repo + findingKey(s))`.
  - *AC:* WHEN the same finding is scanned twice, THE system SHALL create one task.

### FR-4 Orchestration on Omega
- **FR-4.1** Work SHALL run as Omega workflows executed by `AgentWorkflowRunner`: `scan-triage`, `repair-task` (one run per task attempt), `morning-report`.
- **FR-4.2** Agents hand work to each other through typed JSON step outputs (see design §3). The workflow graph SHALL show Scout → Triage → Fixer(Tirion) → Quality Guardian → Publisher → Reporter.
- **FR-4.3** A failed attempt MAY be retried up to `MAX_ATTEMPTS_PER_TASK` (default 2) with the Guardian's feedback passed to Tirion. Retries create a new attempt and workflow run, not a cyclic graph.
- **FR-4.4** Concurrency SHALL be 1 task at a time (simplicity, determinism, Windows safety).

### FR-5 Tirion delegation (agent: Fixer)
- **FR-5.1** The Fixer SHALL invoke Tirion headless (`tirion --prompt ... --format result-json`) inside the task's worktree, with a bounded time and model-request cap, and capture session id, outcome, cost.
- **FR-5.2** Tirion SHALL run with no GitHub token, an allow-listed environment, `--prompt-permission-mode fail-on-ask`, restricted network hosts, and a required shell sandbox where available.
- **FR-5.3** The prompt SHALL contain the rule key, message, file and line, the Sonar rule description, and explicit constraints (minimal diff, no new dependencies, no config or test-disabling edits, keep tests passing).
- **FR-5.4** Tirion exit codes SHALL be handled per design §5 (retry on 75, fail attempt on 1/143, mark `needs-human` on `permission_fail`).

### FR-6 Local verification (agent: Quality Guardian, deterministic part)
- **FR-6.1** After Tirion, the system SHALL run the repository test command (`TEST_CMD`) and compare against a cached baseline for the same base SHA.
  - *AC:* A task SHALL NOT proceed if tests that passed at baseline now fail.
- **FR-6.2** A scope guard SHALL reject diffs that: exceed `MAX_DIFF_LINES` (default 80) or `MAX_FILES` (default 3), touch denied paths (`.github/**`, `sonar-project.properties`, lockfiles, `.env*`, CI config), delete or skip tests, or add suppression markers (`NOSONAR`, `eslint-disable`, `@ts-ignore`, `// istanbul ignore`).
- **FR-6.3** Rejected diffs SHALL be recorded with the exact rule that rejected them. Nothing is pushed.

### FR-7 SonarQube validation (agent: Quality Guardian)
- **FR-7.1** After pushing the branch and opening a draft PR, the system SHALL wait for the SonarQube Cloud analysis of **that PR's head SHA** and read its quality gate.
  - *AC:* THE system SHALL treat the gate as passed only when status is `OK` **and** the analysis revision equals the PR head SHA at decision time.
- **FR-7.2** The system SHALL fetch the PR's new issues and gate conditions and store them with the task.
- **FR-7.3** WHEN the gate is `ERROR` or times out (`SONAR_WAIT_MIN`, default 20), THE system SHALL NOT mark the PR ready for review. The PR stays draft (or is closed after the final attempt) and the outcome is `gate_failed` or `gate_timeout`.
- **FR-7.4** An LLM verdict SHALL NOT be able to override a failed gate or failed tests. The LLM only chooses between `retry` and `abandon` and writes explanations.

### FR-8 GitHub integration (agent: Publisher)
- **FR-8.1** All branches SHALL be named `nightops/<task-slug>-<shortid>`. The GitHub client SHALL refuse to push to, update, or create any ref outside that prefix.
- **FR-8.2** PRs SHALL be created as **draft** against the default branch and converted to "ready for review" only after FR-7.1 is satisfied.
- **FR-8.3** The client SHALL expose no merge, approve, force-push or branch-delete operation.
  - *AC:* A unit test SHALL assert that the module's public surface contains none of these and that a non-`nightops/` push is rejected.
- **FR-8.4** Each PR body SHALL include the finding link, rule, change summary, test result, gate conditions, head SHA, Tirion session id, and a hidden marker `<!-- nightops task=<id> -->`.

### FR-9 Persistence and checkpoints
- **FR-9.1** State SHALL live in SQLite (`state/nightops.db`, WAL mode) and an append-only JSONL log (`runs/<shift-id>.jsonl`).
- **FR-9.2** On every Omega `workflow.checkpointed` event, the checkpoint SHALL be written atomically (temp file + rename) and recorded before the next step starts.
- **FR-9.3** Every external side effect SHALL be recorded in an `effects` ledger keyed by an idempotency key, with `intent` written before the call and `done` after.

### FR-10 Crash recovery and idempotency
- **FR-10.1** On start, the system SHALL detect that the previous process died (stale lease/heartbeat), mark it `crashed`, and resume each interrupted task from its last checkpoint.
- **FR-10.2** A step interrupted before its checkpoint MAY re-run; every step SHALL therefore reconcile first (look for an existing result) before acting.
  - *AC:* After a kill at any step and a restart, THE system SHALL produce exactly one commit, one remote branch, one PR, and one comment per task action.
- **FR-10.3** Orphaned Tirion child processes SHALL be terminated on recovery, and the task worktree SHALL be reset to its base SHA before Tirion is re-run.
- **FR-10.4** Recovery SHALL be visible: events `recovery.started`, `recovery.task_resumed` (with the checkpoint node), `recovery.completed`, plus a dashboard panel and a morning-report section.

### FR-11 Execution logging
- **FR-11.1** Every agent/tool step SHALL write one JSON line with `ts` (UTC, millisecond), `shiftId`, `taskId`, `attempt`, `agent`, `step`, `event`, `durationMs`, and a redacted `data` object.
- **FR-11.2** The log SHALL be append-only, flushed per line, and contain heartbeats with the process id and uptime.
- **FR-11.3** A verification script SHALL compute from the log alone: first and last timestamp, total span, longest gap between events, number of restarts, and count of operator-input events (must be 0 during the 6-hour window).

### FR-12 Morning report (agent: Reporter)
- **FR-12.1** Facts (counts, PR links, gate results, durations, costs, failures, recoveries) SHALL be computed from the database by code, not by an LLM.
- **FR-12.2** An Omega agent MAY write a short narrative on top of the facts. A verifier SHALL check that every number in the narrative exists in the facts; on mismatch the narrative is replaced by a template.
- **FR-12.3** The report SHALL contain: headline, timeline, PRs ready for review, PRs that failed the gate and why, things that went wrong (including crashes and the recovery), items needing a human (hotspots, high-risk findings), cost, and links to log evidence. Output: `runs/<shift-id>/morning-report.md` and `.json`, shown in the dashboard.
- **FR-12.4** The report SHALL be honest. A shift with failures SHALL say so in the headline.

### FR-13 Dashboard (React + Tailwind)
- **FR-13.1** Read-only dashboard served on `127.0.0.1` with pages: Overview (live status, heartbeat, current task), Tasks (board by state), Task detail (timeline, diff stats, gate conditions, PR link), Log (tail with filters), Recovery (crashes and resumes), Morning Report.
- **FR-13.2** Data comes from a local read-only HTTP API over the SQLite database and JSONL log; live updates via polling or Server-Sent Events.

### FR-14 CLI
`nightops doctor | shift | resume | report | serve | verify-run`. `resume` is implied by `shift` (it detects unfinished work) and exists as an explicit alias for the demo.

### FR-15 Configuration and secrets
- **FR-15.1** All secrets come from environment variables (loaded from a git-ignored `.env`), documented in `.env.example` with no real values.
- **FR-15.2** Known secret values SHALL be redacted from logs, DB rows, PR bodies and reports.

---

## 4. Non-functional requirements

| ID | Requirement |
|----|-------------|
| NFR-1 Reliability | The conductor SHALL survive transient errors (HTTP 429/5xx, Tirion exit 75) with bounded exponential backoff. One failed task SHALL NOT stop the shift. Memory use SHALL stay flat over 7 h (logged every 10 min). |
| NFR-2 Durability | After any crash, at most one in-flight step is repeated. No more than the current step's output is lost. |
| NFR-3 Idempotency | Repeating any step with the same inputs SHALL not duplicate external effects (FR-10.2). |
| NFR-4 Security | Least-privilege fine-grained GitHub token limited to the target repo; no secrets in logs, PRs or reports; Tirion receives an allow-listed environment; dashboard binds to localhost; prompt-injection from issue text or repo files is treated as untrusted (design §9). |
| NFR-5 Safety | The system cannot merge, cannot write to the default branch, cannot weaken the gate (no config/exclusion/suppression edits), and cannot mark ready on a stale or missing gate. |
| NFR-6 Observability | A human can answer "what is it doing now, what did it do, what failed" from the dashboard or the JSONL file alone. |
| NFR-7 Simplicity | One process, one repo, concurrency 1, SQLite, no queue broker, no containers. TypeScript strict mode. |
| NFR-8 Cost | Per-run caps (`--timeout`, `--max-model-requests`), per-shift task cap, cost logged from Tirion `usage` when reported. Unknown cost is reported as unknown, not zero. |
| NFR-9 Portability | Primary: Windows 11 native. Fallback: WSL2 Ubuntu. Node ≥ 22.18. |
| NFR-10 Quality | Unit coverage ≥ 80 % on `src/` so the project's own SonarQube gate passes on real code. Real code is not excluded from analysis. |
| NFR-11 Licensing | MIT license, public GitHub repo, no employer code, no third-party secrets. |

---

## 5. Hackathon judging alignment

Scorecard from the event page (100 points). Evidence is what a judge can open.

| Criterion (pts, judge) | How this project earns it | Evidence artifact |
|---|---|---|
| Tirion + SonarQube use (25, Sonar) | Project built by Tirion with Vortex/SonarQube connected; Tirion fixes SonarQube issues in the product itself; gate passes on real code with ≥ 80 % coverage. | `docs/tirion-evidence.md` (session ids, exports), SonarQube Cloud project link, PR history with gate checks. |
| Omega use (25, Future AGI) | Distinct agent roles with typed handoffs; workflow checkpoints persisted after every superstep; resume without redoing finished steps; 7-hour log with heartbeats. | `runs/<shift>.jsonl`, `docs/crash-drill.md`, `verify-run` output. |
| Tools work together (20, Sonar + Future AGI) | Target level is **Best**: every code change is handed to Tirion; nothing becomes ready for review until SonarQube passes it for the exact SHA; Omega agents read SonarQube results and act on them. Tie-break criterion. | Task detail view, PR bodies, gate conditions stored per task. |
| Real team would leave it running (20, WeMakeDevs) | Real chore (tech-debt backlog), conservative guardrails, never merges, honest failures, bounded cost. | Safety section of README, scope-guard tests, morning report. |
| Demo video ≤ 3 min (10) | Scripted storyboard in `tasks.md` §9. | `docs/demo-storyboard.md`, video link. |
| Bonus: Best Morning Report | Honest, scannable report in markdown and dashboard, with a "what went wrong" section. | `runs/<shift>/morning-report.md`. |
| Bonus: social post | X and LinkedIn posts tagging Sonar, Future AGI, WeMakeDevs before the deadline. | Links in the submission form. |

**Qualification gates (all must be true, from the event page):** built with Tirion; repo connected to SonarQube and gate passing on `main`; agents run on Omega for ≥ 6 h with a log; pull-the-plug test passes; demo ≤ 3 min showing all of it; public repo started during the hackathon with README; SonarQube Cloud project link; feedback form submitted.

---

## 6. Acceptance criteria for the whole system (Definition of Done)

1. **AC-1 Unattended run.** `verify-run` on the submitted log reports: span ≥ 6 h 00 min, longest gap between events ≤ 5 min, 0 operator-input events, and the final event is `shift.completed`.
2. **AC-2 Real repairs.** At least 5 PRs on the target repo opened by the system, each created by a Tirion session, each with a SonarQube PR analysis for its head SHA; at least 3 are marked ready for review after a gate `OK`.
3. **AC-3 Gate honesty.** For every PR marked ready, the stored gate result's revision equals the PR head SHA. For every gate `ERROR` or timeout, the PR is not marked ready. Checked by `verify-run`.
4. **AC-4 Pull the plug.** Kill the process (hard kill, not Ctrl+C) during each of: Tirion run, after push before PR creation, during Sonar wait. After restart: exactly one PR per task, no repeated completed steps in the log, and the task completes. Demonstrated on video and in `docs/crash-drill.md`.
5. **AC-5 Safety.** No merge call exists in code; no commit on the default branch by the system; scope-guard tests pass; secret scan of repo, logs and report finds nothing.
6. **AC-6 Self-quality.** The NightOps repo's own SonarQube Cloud gate is `OK` on `main`, with unit coverage ≥ 80 %.
7. **AC-7 Morning report.** Generated automatically at shift end, numbers verified against the database, includes crash/recovery and failures.
8. **AC-8 Dashboard.** All six pages render real data from a finished shift.
9. **AC-9 Tests.** Unit tests, integration tests against real GitHub/SonarQube/Tirion (env-gated), and a crash-recovery test that kills a real child process, all pass.
10. **AC-10 Docs.** README explains what the agents do and how to run them; `.env.example`; MIT license; submission checklist complete.

---

## 7. Decisions needed from you (please answer on approval)

| ID | Decision | My recommendation |
|----|----------|-------------------|
| D-1 | **Target repository** the agents will repair (must be yours or an open-source fork, TypeScript/JavaScript with an automated test command, and enough SonarQube findings to keep the crew busy for 6 h, roughly 40+ low-risk issues). | A fork or sample Node/TS app you own, imported into SonarQube Cloud. I have not picked a repo because I have not verified one. |
| D-2 | **Models.** (a) Omega agents (Triage, Guardian, Reporter): `vendor:model` string, e.g. `bedrock:<id>` (Omega documents a Bedrock provider) or an Ollama model. (b) Tirion's own provider. | Your earlier choice was Amazon Nova on Bedrock; that needs a region confirmed. LLM output is kept small and verified because Nova 2 Lite has shown format and instruction-following weaknesses in your other projects. |
| D-3 | **Run host** for the 6-hour run. | Windows native (our own `spawn` wrapper, no Omega subagents). Keep WSL2 as the fallback. Disable sleep, plug in power. |
| D-4 | **Who executes the build.** Tirion must be the main build tool. | You install Tirion; I either drive `tirion --prompt` headless from here or you drive it in the desktop app. Either way each task is a Tirion prompt and gets logged. |
| D-5 | **Branch policy for this repo.** | One bootstrap commit to `main` (empty repo), then feature branches and PRs only. You merge in the GitHub UI. About 5 PRs total, not 11, to save time. |
| D-6 | **Morning report delivery.** | Markdown file plus dashboard page. Slack/Discord webhook is a stretch item. |
| D-7 | **Cut line.** If M3 (first real end-to-end PR) is not reached by 2026-12-23 06:00 IST, drop retries, grouping, and dashboard polish. | Agree to this plan up front. |

---

## 8. Assumptions and risks

| ID | Item | Mitigation |
|----|------|------------|
| R-1 | Time (46 h). | Milestones with hard cut line (D-7), soak test before the real run. |
| R-2 | Tirion unproven on this machine. | Spike S-2 first; fall back to WSL2. |
| R-3 | Vortex may not be offered to the org. | S-2; gate still from SonarQube PR analysis. |
| R-4 | SonarQube PR analysis needs CI or automatic analysis on the **target** repo, and its latency is unknown. | S-3 measures it; `SONAR_WAIT_MIN` tunable; target repo gets a Sonar workflow task. |
| R-5 | "Ready for review" conversion uses GitHub GraphQL `markPullRequestReadyForReview`, which I recall but did not find in the fetched docs. | S-4 verifies. If it fails, PRs stay draft and a `nightops/ready` label plus comment signals readiness. |
| R-6 | Not enough fixable issues to fill 6 h, or tasks finish too fast. | Choose D-1 repo with 40+ findings; scan every 15 min; PR monitoring continues; report states honestly if the queue ran dry. |
| R-7 | Tirion edits `sonar-project.properties` or adds suppressions to game the gate. | Scope guard (FR-6.2) plus Tirion prompt constraints. |
| R-8 | Laptop sleeps or loses network. | Power settings, backoff, watchdog loop restarts the process (also a recovery demonstration). |
| R-9 | Omega API names differ in 1.9.0 from the docs. | S-1 compiles a spike first; nothing else starts until it passes. |
