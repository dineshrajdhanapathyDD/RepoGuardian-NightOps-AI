# RepoGuardian NightOps AI

RepoGuardian NightOps AI runs overnight. It reads SonarQube Cloud findings on a target repository, has Tirion fix one finding group per task, checks the result locally, waits for SonarQube to analyze the pull request, and opens a pull request. It never merges. A person reviews and merges.

Target repository in the evidence: `dineshrajdhanapathyDD/async` (SonarQube project `dineshrajdhanapathyDD_async`).

## What a shift does

1. Scan: fetch open SonarQube issues for the target, keep only the rules and paths the prefilter allows, and skip files that already have an open NightOps pull request.
2. Enqueue: store one task per finding group in the local SQLite state. Each task has a durable checkpoint.
3. Repair: create a git worktree from the base commit, let Tirion edit the code, and run the project's install and test commands with a sanitized environment.
4. Verify locally: refuse changes outside the allowed scope, larger diffs than the limit, or new test failures.
5. Publish: push a `nightops/...` branch and open a pull request. Publishing never force-pushes. If a remote branch exists with a different tree, the task stops with `BranchAlreadyPublishedError`.
6. Gate: wait for the SonarQube quality gate on the exact head commit and record the result.
7. Report: write a morning report and an append-only JSONL run log.

## Safety rules

- Pull requests are created as drafts or left for a person to review. The agent does not merge.
- No force-push, no branch deletion, no direct commits to `main`.
- Secrets come from `.env`, which is git-ignored, and are never written to logs. Tokens are redacted.
- Install and test commands run with an allow-list of environment variables that contains no tokens.
- Tirion is the only code-editing tool. NightOps runs the tests itself; Tirion is told not to run npm, npx, or test runners.
- At most one NightOps pull request per file, so pull requests do not overlap.

## Architecture

| Part | Location | Role |
| --- | --- | --- |
| Conductor | `src/conductor/` | Shift loop, task dispatch, leases, crash recovery |
| Omega workflows | `src/omega/` | Scan-triage, repair, and guardian workflows with durable checkpoints |
| Tools | `src/tools/` | GitHub, SonarQube, git, prefilter, Tirion runner, test runner |
| Guards | `src/guards/` | Branch policy, scope limits, redaction, glob matching |
| Store | `src/store/` | SQLite schema, repositories, effect log |
| Report and verify | `src/report/`, `src/verify-run/` | Morning report and run-log verification |

The agent models run on Amazon Bedrock. The Omega triage and guardian agents use `NIGHT_MODEL`. Tirion uses its own configured profile.

## Setup

1. Install Node.js 22.18 or later.
2. Install Tirion and note the full path to `tirion.exe`.
3. Install dependencies:
   ```bash
   npm ci
   ```
4. Copy the template and fill in the values:
   ```bash
   cp .env.example .env
   ```
   Required values: `TARGET_REPO`, `GITHUB_TOKEN`, `SONAR_HOST`, `SONAR_TOKEN`, `SONAR_ORG`, `SONAR_PROJECT_KEY`, `NIGHT_MODEL`, `TIRION_BIN`, and `TEST_CMD`. Set `INSTALL_CMD` and `AWS_REGION` if your target needs them. Other keys have defaults in `.env.example`.
5. Check the setup:
   ```bash
   node --disable-warning=ExperimentalWarning src/cli.ts doctor
   ```

## Run

One shift:

```bash
node --disable-warning=ExperimentalWarning src/cli.ts shift
```

Overnight, with a watchdog that restarts the shift when it exits with an error and logs each restart:

```powershell
powershell -File scripts/run-night.ps1 -Hours 7 -Tag night-run
```

Morning report and run-log checks:

```bash
node --disable-warning=ExperimentalWarning src/cli.ts report [shiftId]
node --disable-warning=ExperimentalWarning src/cli.ts verify-run [shiftId]
```

Remove tokens and private paths from run logs before committing them:

```powershell
powershell -File scripts/sanitize-runs.ps1 -WhatIf
powershell -File scripts/sanitize-runs.ps1
```

## Plug-pull test

The shift survives an abrupt stop. Recovery runs at the next start and resumes or requeues every task whose process is gone. To rehearse:

```powershell
powershell -File scripts/pull-the-plug.ps1 -At publish
```

The `-At` stage can be `fix`, `publish`, `await_sonar`, `mark_ready`, or `prepare`. A written drill record with results does not exist yet; it is a remaining item.

## Checks

```bash
npm run typecheck
npm run lint
npm test
npm run test:coverage
npm run test:crash
```

## Evidence

- `docs/e2e-repair-evidence.md`: the first real repair, with its pull request and gate result.
- `docs/verified-apis.md`: the GitHub and SonarQube endpoints this code calls, checked against live responses.
- `docs/tirion-evidence.md`: Tirion session records.
- `docs/final-readiness-audit.md`: the readiness audit. Its verdict predates later fixes.

## Attribution

Built with Kiro (specs and steering), Tirion (code edits), and Omega by Future AGI (durable workflows). SonarQube Cloud provides the quality gate.
