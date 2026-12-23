# RepoGuardian NightOps AI

RepoGuardian NightOps AI runs unattended. It reads SonarQube Cloud findings on a target repository, repairs them with Tirion inside Omega workflows, checks each result locally, waits for SonarQube to analyze the exact commit, and opens a draft pull request. It never merges. A person reviews and merges.

Target repository in the evidence: `dineshrajdhanapathyDD/async` (SonarQube project `dineshrajdhanapathyDD_async`).

## What the agents do

One conductor starts each shift. It runs a scan, then hands each finding group to a repair task. Every step writes a checkpoint and a log event.

| Agent | Role | Tools and models |
| --- | --- | --- |
| Conductor | Runs the shift loop, takes task leases, writes heartbeats, recovers after a crash | Node.js, SQLite state |
| Scout | Reads SonarQube issues, applies the prefilter, enqueues tasks, prepares the git worktree, runs baseline tests | SonarQube Cloud API, git, the project's test command |
| Triage | Ranks candidate findings by risk and priority | Amazon Nova Pro on Amazon Bedrock (`NIGHT_MODEL`) |
| Fixer | Edits code to fix one finding group | Tirion |
| Guardian | Runs local verification (tests, scope, diff limits). Then decides publish, retry, or abandon | Local rules, plus Amazon Nova Pro on Amazon Bedrock |
| Publisher | Pushes the branch, opens the draft pull request, waits for the SonarQube gate on the head commit, posts the gate comment | GitHub REST and GraphQL, SonarQube Cloud API |

Hand-offs go through the SQLite store. Each agent reads the previous step's output from its checkpoint and does not share memory with other agents.

Safety rules:
- Pull requests are drafts. The agents never merge.
- No force-push, no branch deletion, no direct commits to `main`.
- At most one NightOps pull request per file, so pull requests do not overlap.
- Secrets come from `.env`, which is git-ignored. Tokens are redacted from logs.
- Install and test commands run with an allow-list of environment variables that contains no tokens.

## AI tools used

- **Tirion** (code editing): builds and modifies the code, and performs the repairs on the target repository. The Tirion session log is in `docs/tirion-evidence.md`.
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

The 22 December shift contains a real example. Process 17588 died while a task was in its publish step. Recovery resumed the task at `publish` and completed with `resumed: 1`. The log is `runs/sh_20261222_2120.jsonl`.

To rehearse a stop at a chosen stage:

```powershell
powershell -File scripts/pull-the-plug.ps1 -At publish
```

The `-At` stage can be `fix`, `publish`, `await_sonar`, `mark_ready`, or `prepare`.

## Run evidence and limitations

- Shift `sh_20261223_0421` ran from 09:51 to 17:04 IST, which is 7 hours 13 minutes of wall-clock time. It completed 15 scans and 10 repairs: 9 reached draft pull requests, and 1 failed.
- The laptop went to sleep at 14:30 IST and woke at 17:04 IST. During that time the shift made no progress. This gap is about 2 hours 35 minutes. The cause was the Windows power plan, which put the laptop to sleep on battery after 10 minutes of idle time. Sleep is now disabled on both battery and AC power.
- A second gap of about 11 minutes came from a manual stop by the operator at 10:26 IST, before recovery resumed the shift at 10:37 IST. The morning report labels this as a crash. It was not one.
- Estimated awake execution time for this shift is about 4.5 hours.
- **The six-hour unattended-run requirement is not met by this log.** No other shift in the repository meets it.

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

- `docs/e2e-repair-evidence.md`: the first real repair, with its pull request and gate result.
- `docs/verified-apis.md`: the GitHub and SonarQube endpoints this code calls, checked against live responses.
- `docs/tirion-evidence.md`: Tirion session records.
- `docs/final-readiness-audit.md`: the readiness audit. Its verdict predates later fixes.
- `runs/`: shift logs and morning reports, sanitized.

## Attribution

Built with Kiro (specification and development assistance), Tirion (code editing), and Omega by Future AGI (durable agent workflows). SonarQube Cloud provides the quality gate. Amazon Bedrock provides the Nova Pro models for the Triage and Guardian agents.
