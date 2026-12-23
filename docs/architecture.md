# RepoGuardian NightOps AI: architecture

This document describes how the system is built: its components, how a shift runs, how work is handed between agents, and how a shift resumes after a crash. For setup and run commands, see the README.

## 1. Components

| Component | Location | Responsibility |
| --- | --- | --- |
| CLI | `src/cli.ts` | Commands: `doctor`, `shift`, `report`, `verify-run` |
| Conductor | `src/conductor/` | Shift loop, task dispatch, leases, heartbeats, crash recovery, attempt execution |
| Crew wiring | `src/conductor/crew.ts` | Connects the conductor to the scan and repair workflows, the GitHub and SonarQube clients, and the prefilter |
| Omega workflows | `src/omega/workflows/` | `scan-triage` (scan, prefilter, triage, enqueue) and `repair-task` (worktree, Tirion fix, local verify, publish, gate, mark ready) |
| Omega agents | `src/omega/agents/` | Triage and Guardian prompts and schemas; model output is validated before use |
| Tools | `src/tools/` | GitHub client, SonarQube client and gate reader, git wrapper, Tirion runner, test runner, prefilter |
| Guards | `src/guards/` | Branch policy, path scope, glob matching, secret redaction |
| Store | `src/store/` | SQLite schema and repositories: tasks, attempts, findings, effect records, shift state |
| Report | `src/report/` | Morning report generation |
| Verify run | `src/verify-run/` | Checks a run log for gaps, restarts, and duplicate effects |
| Scripts | `scripts/` | Overnight watchdog, plug-pull drill, log sanitizing |

## 2. Data flow

```mermaid
flowchart LR
  S[(SonarQube Cloud)] -->|open issues| SC[Scout: scan and prefilter]
  SC --> TR[Triage: rank by risk]
  TR --> DB[(SQLite store)]
  DB -->|next queued task| CO[Conductor: lease and dispatch]
  CO --> RP[Repair workflow]
  RP -->|edit code| TI[Fixer: Tirion]
  RP -->|tests, scope, diff limits| GU[Guardian]
  GU -->|publish| PU[Publisher]
  PU -->|push branch, draft PR| GH[(GitHub)]
  PU -->|wait for gate on head SHA| S
  PU -->|gate comment| GH
```

## 3. The agents and their hand-offs

Each step in a workflow writes a checkpoint to the store. The next step reads its input from that checkpoint, so agents do not share in-memory state.

- **Scout** (scan): reads open issues for the target project, applies the path and rule filters, and drops findings whose file already has an open NightOps PR.
- **Triage** (agent): ranks the remaining findings by risk and priority. The output is parsed and validated. Invalid output is rejected.
- **Scout** (enqueue): writes one task per finding group to the store. Tasks past `MAX_TASKS_PER_SHIFT` wait for the next shift.
- **Conductor**: takes a lease on the next queued task, then runs one attempt. Dispatch defers any task whose file another task holds.
- **Scout** (repair): creates a git worktree at the base commit and runs baseline tests.
- **Fixer** (Tirion): edits the code in the worktree. The prompt forbids running tests, linters, npm, or npx.
- **Scout** (local verify): runs the test command, checks the change stays in scope, and enforces diff limits.
- **Guardian** (agent): reads the facts from verification and returns a decision: publish, retry, or abandon. Its output is validated.
- **Publisher**: pushes the `nightops/...` branch, opens or reuses the draft PR, waits for the SonarQube gate on the exact head SHA, posts the gate comment, and marks the task `ready_for_review`.

## 4. Safety boundaries

- **Never merge.** No code path calls a merge API. Pull requests are drafts unless `NIGHT_MARK_READY=true`.
- **No force-push.** If a remote branch exists with a different tree, publish stops with `BranchAlreadyPublishedError`.
- **One PR per file.** The prefilter, the batch step, and dispatch all check open PRs and in-flight tasks.
- **Secrets.** Tokens come from `.env`, which is git-ignored. Logs pass through a redactor. Install and test commands run with an environment allow-list that contains no tokens.
- **Scope.** Tirion's changes are checked against the allowed paths and the diff limits before publish.
- **Gate on the exact commit.** The SonarQube gate is read for the head SHA that was pushed, not for the branch name.

## 5. Crash recovery

Each process writes a heartbeat to the store every minute. At startup, the conductor runs recovery:

1. It finds processes whose heartbeat is stale or whose PID is gone.
2. For each task left in a running state, it checks the last completed checkpoint.
3. It resumes the task at the next node after that checkpoint, or requeues the task if there is no checkpoint.
4. Effects are recorded with idempotency keys, so a publish that already happened is not repeated.

Known limit: Omega's tool journal is absent, so a tool call that was in flight at the crash can run again on resume. Effects with external side effects (GitHub writes) are guarded by these idempotency keys. Tirion edits are not, and they are re-run from the worktree.

Recorded example: in the 22 December shift (`runs/sh_20261222_2120.jsonl`), a task was resumed at its publish step after its process died.

## 6. Observability

- **Run log**: one JSON line per event in `runs/<shift>.jsonl`. Every event has a timestamp, agent, step, and event name.
- **Morning report**: generated from the store and the run log by `src/report/`.
- **verify-run**: reads the run log and reports gaps, restarts, and duplicate effect keys.

## 7. Configuration

The environment file sets the target repository, the SonarQube project, the models, the test and install commands, and the shift limits. The full key list is in `.env.example`.

## 8. Known limits

- Runs are only as long as the machine stays awake. A sleep interruption pauses the shift and shows up as a gap in the run log.
- The watchdog restarts a shift after a non-zero exit. A clean finish is not restarted.
- Triage and Guardian depend on model output. Invalid output is rejected, which can leave a finding unrepaired.
- The system has been run on one target repository (`dineshrajdhanapathyDD/async`).
