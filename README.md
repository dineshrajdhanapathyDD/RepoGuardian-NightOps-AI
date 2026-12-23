# RepoGuardian NightOps AI

RepoGuardian NightOps AI is a set of AI agents that fixes code-quality findings in another repository while you sleep. It reads SonarQube Cloud issues, repairs them with Tirion, checks each repair locally, waits for SonarQube to analyze the exact commit, and opens a **draft** pull request. It never merges. A person reviews and merges.

## Start here

If you are new to this project, read in this order:

1. This page, for what the project does and how to run it.
2. [Architecture](docs/architecture.md), for how the parts fit together.
3. The [morning report](#links), for what one night's run produced and what went wrong.

## Links

| What | Link |
| --- | --- |
| This repository | https://github.com/dineshrajdhanapathyDD/RepoGuardian-NightOps-AI |
| Target repository used in the evidence | https://github.com/dineshrajdhanapathyDD/async |
| Architecture | https://github.com/dineshrajdhanapathyDD/RepoGuardian-NightOps-AI/blob/main/docs/architecture.md |
| Morning report (file) | https://github.com/dineshrajdhanapathyDD/RepoGuardian-NightOps-AI/blob/main/runs/sh_20261223_0421/morning-report.md |
| Morning report (static page) | https://d3i99msurgcv89.cloudfront.net/index.html |
| Run log for that morning report | https://github.com/dineshrajdhanapathyDD/RepoGuardian-NightOps-AI/blob/main/runs/sh_20261223_0421.jsonl |
| SonarQube Cloud project (main) | https://sonarcloud.io/project/overview?id=dineshrajdhanapathyDD_RepoGuardian-NightOps-AI&branch=main |
| Demo video (YouTube) | https://youtu.be/VreIsqPc_gw |

### Target repository link format

The agents work on a repository you choose. Two forms are used:

- In the browser: `https://github.com/OWNER/REPO`, for example `https://github.com/dineshrajdhanapathyDD/async`
- In `.env`: `TARGET_REPO=OWNER/REPO`, for example `TARGET_REPO=dineshrajdhanapathyDD/async`

The SonarQube project key for that repository goes in `SONAR_PROJECT_KEY`. For the evidence in this repository it is `dineshrajdhanapathyDD_async`.

## Architecture diagram

```mermaid
flowchart TB
  subgraph EXT["External services"]
    SQ[("SonarQube Cloud")]
    GH[("GitHub")]
    BR[("Amazon Bedrock: Nova Pro")]
    TI[["Tirion: Amazon Ergo"]]
  end

  subgraph NO["NightOps, runs on your machine"]
    WD["Watchdog: run-night.ps1"]
    CO["Conductor: shift loop, leases, heartbeats, recovery"]
    SC["Scout: scan, prefilter, enqueue, worktree, local tests"]
    TR["Triage: rank findings by risk"]
    FX["Fixer: runs Tirion in a worktree"]
    GU["Guardian: publish, retry, or abandon"]
    PU["Publisher: push branch, draft PR, wait for gate"]
    DB[("SQLite store: tasks, attempts, findings, effects")]
    LG["runs/*.jsonl: timestamped run log"]
  end

  OUT["Outputs: draft PRs, morning report, static page"]

  WD --> CO
  CO -->|"next queued task"| DB
  CO --> SC
  SC -->|"open issues"| SQ
  SC --> TR
  TR -->|"model call"| BR
  TR --> DB
  CO --> FX
  FX -->|"edits code"| TI
  FX --> GU
  GU -->|"model call"| BR
  GU --> PU
  PU -->|"push branch, open draft PR"| GH
  PU -->|"read gate on head commit"| SQ
  PU --> DB
  CO --> LG
  SC --> LG
  PU --> LG
  DB --> OUT
```

Pull requests are drafts. Nothing in this system merges. The detailed design is in [docs/architecture.md](docs/architecture.md).

## What the agents do

One conductor runs each shift. It scans, then repairs one finding group per task. Every step writes a checkpoint and a timestamped log event.

| Agent | Role | Tools and models |
| --- | --- | --- |
| Conductor | Runs the shift loop, takes task leases, writes heartbeats, recovers after a crash | Node.js, SQLite state |
| Scout | Reads SonarQube issues, applies the prefilter, enqueues tasks, prepares the git worktree, runs baseline tests | SonarQube Cloud API, git, the project's test command |
| Triage | Ranks candidate findings by risk and priority | Amazon Nova Pro on Amazon Bedrock (`NIGHT_MODEL`) |
| Fixer | Edits code to fix one finding group | Tirion |
| Guardian | Runs local verification (tests, scope, diff limits), then decides publish, retry, or abandon | Local rules, plus Amazon Nova Pro on Amazon Bedrock |
| Publisher | Pushes the branch, opens the draft pull request, waits for the SonarQube gate on the head commit, posts the gate comment | GitHub REST and GraphQL, SonarQube Cloud API |

Agents pass work through the SQLite store and checkpoints. They do not share memory. The details are in [docs/architecture.md](docs/architecture.md).

Safety rules:
- Pull requests are drafts. The agents never merge.
- No force-push, no branch deletion, no direct commits to `main`.
- At most one NightOps pull request per file, so pull requests do not overlap.
- Secrets come from `.env`, which is git-ignored. Tokens are redacted from logs.
- Install and test commands run with an allow-list of environment variables that contains no tokens.

## AI tools used

- **Tirion** (code editing): builds and modifies the code, and performs the repairs on the target repository. The session log is in `docs/tirion-evidence.md`.
  - **Amazon Ergo** (`us.amazon.ergo-1.0` on Amazon Bedrock): the model Tirion used to build this project. Amazon Nova Pro failed on the build tasks, so Ergo completed them.
- **Omega** by Future AGI (agent workflows): durable workflows with checkpoints and resume.
- **Amazon Bedrock, Amazon Nova Pro** (`us.amazon.nova-pro-v1:0`): the Triage and Guardian agents.
- **Kiro** (specification-driven development): wrote the requirements, design, and task plan in `.kiro/specs/`.

## Setup

1. Install Node.js 22.18 or later.
2. Install Tirion and note the full path to `tirion.exe`.
3. Install dependencies:
   ```bash
   npm ci
   ```
4. Create the environment file:
   ```bash
   cp .env.example .env
   ```
   Fill in `TARGET_REPO`, `GITHUB_TOKEN`, `SONAR_HOST`, `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `NIGHT_MODEL`, `TIRION_BIN`, and `TEST_CMD`. Set `INSTALL_CMD` if the target needs it. `SCAN_DIRECTORIES` limits the scan to folders such as `test,lib`. `NIGHT_MARK_READY` defaults to `false`, which keeps pull requests as drafts.
5. Check the setup:
   ```bash
   node --disable-warning=ExperimentalWarning src/cli.ts doctor
   ```

## Run

One shift:

```bash
node --disable-warning=ExperimentalWarning src/cli.ts shift
```

Overnight, with a watchdog that restarts a crashed shift and logs each attempt:

```powershell
powershell -File scripts/run-night.ps1 -Hours 7 -Tag night-run
```

Morning report and run-log checks:

```bash
node --disable-warning=ExperimentalWarning src/cli.ts report [shiftId]
node --disable-warning=ExperimentalWarning src/cli.ts verify-run [shiftId]
```

Before committing run logs, remove private paths and tokens:

```powershell
powershell -File scripts/sanitize-runs.ps1 -WhatIf
powershell -File scripts/sanitize-runs.ps1
```

## Plug-pull test and crash recovery

The shift survives an abrupt stop. At the next start, recovery resumes each task whose process died, or requeues it if no checkpoint exists. A task that resumes continues from its last completed node, so a publish that already happened is not repeated.

The 22 December shift contains a real example. Process 17588 died while a task was in progress. Recovery resumed the task at `publish` and completed with `resumed: 1`. The log is `runs/sh_20261222_2120.jsonl`.

To rehearse a stop at a chosen stage:

```powershell
powershell -File scripts/pull-the-plug.ps1 -At publish
```

The `-At` stage can be `fix`, `publish`, `await_sonar`, `mark_ready`, or `prepare`. A written drill record with results does not exist yet.

## Run evidence and limitations

- Shift `sh_20261223_0421` ran from 09:51 to 17:04 IST, which is 7 hours 13 minutes of wall-clock time. It completed 15 scans and 10 repairs: 9 reached draft pull requests, and 1 failed.
- The laptop went to sleep at 14:30 IST and woke at 17:04 IST. During that time the shift made no progress. This gap is about 2 hours 35 minutes. The cause was the Windows power plan, which put the laptop to sleep on battery after 10 minutes of idle time. Sleep is now disabled on both battery and AC power.
- A second gap of about 11 minutes came from a manual stop by the operator at 10:26 IST, before recovery resumed the shift at 10:37 IST. The morning report originally labelled this as a crash. It is now labelled as a manual stop.
- Estimated awake execution time for this shift is about 4.5 hours.
- **Six-hour target:** This log shows about 4.5 hours of awake execution, out of 7 hours 13 minutes of wall-clock time. The six-hour unattended-run target was not reached in this repository.

## Checks

```bash
npm run typecheck
npm run lint
npm test
npm run test:coverage
npm run test:crash
```

Unit tests: 592 pass. SonarQube Cloud reports 84.6% coverage on new code for main at commit 371b816.

## Quality

SonarQube Cloud analyzes this project on every push and pull request. The quality gate passes on `main` at commit `371b816`. The project key is `dineshrajdhanapathyDD_RepoGuardian-NightOps-AI`.

## Evidence

- `docs/architecture.md`: components, data flow, hand-offs, safety boundaries, crash recovery.
- `docs/e2e-repair-evidence.md`: the first real repair, with its pull request and gate result.
- `docs/verified-apis.md`: the GitHub and SonarQube endpoints this code calls, checked against live responses.
- `docs/tirion-evidence.md`: Tirion session records.
- `docs/final-readiness-audit.md`: the readiness audit. Its verdict predates later fixes.
- `runs/`: shift logs and morning reports, sanitized.

## Attribution

Built with Kiro (specification and development assistance), Tirion (code editing), and Omega by Future AGI (durable agent workflows). SonarQube Cloud provides the quality gate. Amazon Bedrock provides the Nova Pro models for the Triage and Guardian agents.
