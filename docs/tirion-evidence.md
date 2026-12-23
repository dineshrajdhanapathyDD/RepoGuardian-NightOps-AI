# Tirion Evidence

Every code task is built with Tirion (model: Bedrock us.amazon.ergo-1.0). Evidence rules: record the task, full Tirion session id, date in IST, resulting commit, gate result, and relevant notes for each run; list failed or superseded sessions separately with the reason; do not mark a gate as passed until it has actually run; and redact secrets from all evidence.

| Task | Tirion session id | Date (IST) | Commit | Gate result | Notes |
|---|---|---|---|---|---|
| 0.4 | sess_0f71cd85ec875ed6 | 2026-12-22 | 26ec878 | PR #1 gate OK at a47ca36 | scaffold; deps installed by hand because npm is blocked in the Tirion sandbox |
| 0.6 | sess_42cf48e159aece34 | 2026-12-22 | ad45f81 | PR #1 gate OK at a47ca36 | evidence log and API register |
| S-1 | sess_53993e92b319675a | 2026-12-22 | see git log | PR #1 gate OK at a47ca36 | Omega spike scripts; run by hand, results in docs/verified-apis.md |
| 1.1 | sess_72b75cd125750f8a | 2026-12-22 | 5a17e56 | PR #1 gate OK at a47ca36 | config, redaction, ledger |
| 1.2 | sess_353741f739cf1911 | 2026-12-22 | 5a17e56 | PR #1 gate OK at a47ca36 | SQLite store |
| 1.3 | sess_ad42f9b8c9f25027 | 2026-12-22 | 60ff1d8 | PR #1 gate OK at a47ca36 | Omega runtime wrapper, checkpoints |
| 1.4 | sess_fa9c791073fb0843 | 2026-12-22 | 60ff1d8 | PR #1 gate OK at a47ca36 | conductor, lock, heartbeat, CLI; Tirion stopped early on a bad vitest flag, work verified by hand |
| 1.5 | sess_0f46f0e48f82e5d1 | 2026-12-22 | see git log | PR #1 gate OK at a47ca36 | recovery core and crash test; crash test failed once in 10 runs (not reproduced), harden in 5.4 |
| gate-fix | sess_99dd4042014fe1e0 | 2026-12-22 | a47ca36 | OK at a47ca36 | S2871 comparator and cli.ts coverage; 111 tests, 91.16 percent |
| 0.5 | sess_43afdf9d499348db | 2026-12-22 | 0d688a6 | PR #1 gate OK at a47ca36 | SonarQube CI workflow; project key case corrected by hand |
| 2.1 | sess_b3a366b31ad19079 | 2026-12-22 | see git log | not yet analysed (feat/m2-offline, no PR yet) | git.ts; ran in parallel with 2.4, 3.2, 2.7 and reported incomplete because of cross-session churn; verified together |
| 2.4 | sess_f509ae08264a6b0e | 2026-12-22 | see git log | not yet analysed (feat/m2-offline, no PR yet) | prefilter |
| 3.2 | sess_5d8e9da155766a72 | 2026-12-22 | see git log | not yet analysed (feat/m2-offline, no PR yet) | guards |
| 2.7 | sess_58ca442937756eb7 | 2026-12-22 | see git log | not yet analysed (feat/m2-offline, no PR yet) | tirion.ts |
| S-4 | sess_ab4ce036718b3149 | 2026-12-22 | see git log | not yet analysed (feat/m2-core, no PR yet) | GitHub spike scripts; run by hand, real draft PR on the async fork, closed and cleaned up |
| 2.2 + 3.3 | sess_e03b8cef27584778 | 2026-12-22 | see git log | not yet analysed (feat/m2-core, no PR yet) | github.ts and github-body.ts; Tirion session tools-github |
| 2.3 + 3.4 | sess_cbb523af66bd573a | 2026-12-22 | see git log | not yet analysed (feat/m2-core, no PR yet) | sonar.ts and sonar-gate.ts; Tirion session tools-sonar |
| 3.1 + 2.8 | sess_8c767a6786d093d9 | 2026-12-22 | see git log | pending | tests.ts runner with baseline cache and safe-command guard; prompt.ts fenced Tirion prompt builder |
| 2.5 + 3.5 | sess_2b1f3ff201e868b1 | 2026-12-22 | see git log | pending | triage.ts and guardian.ts agent specs with zod validation, deterministic fallbacks and the applyGuardianRule truth table |
| 2.6 + 3.6 | sess_2cf25eeb635ab3dd | 2026-12-22 | see git log | pending | scan-triage and repair-task production workflows, crew builder, full CLI wiring replacing placeholder callbacks; session hit its time wall during final verification, completed checks run by hand (527 tests, 90.03 percent, crash green) |
| 4.x attempt | sess_022db8febb74a5ba | 2026-12-22 | none | n/a | report/verify-run session aborted: model stopped at max_tokens before writing any file; superseded by split sessions |
| 4.1-4.3 | sess_361ff8bf7de75819 | 2026-12-23 | see git log | pending | morning report facts, verified template narrative, renderer with honest zero handling, atomic writes and the guarded conductor hook |
| 5.2 | sess_e427470e2cd7c273 | 2026-12-23 | see git log | pending | verify-run module plus report and verify-run CLI commands; session flagged incomplete only because an ad-hoc two-file coverage command tripped the global threshold; hand verification: 562 tests, both commands exercised on real shift data |

## Failed or superseded sessions

- sess_98c1b2f359047814, sess_416f7f47ca4cade2, sess_b938cb05ea4adb4a, sess_3f2bf1d7d9efd7e2 â€” Nova Pro attempts; npm network denied or incomplete.
- sess_ca5070309da8fa19 â€” Nova Pro apply_patch failure repeated.

## Quality Gate record (SonarQube Cloud, project dineshrajdhanapathyDD_RepoGuardian-NightOps-AI)

| PR | Commit | Result | Evidence |
|---|---|---|---|
| #1 (feat/m0-scaffold) | 0d688a6 | CI scan failed: Automatic Analysis was still enabled for the project | Actions run 51031486644, scanner exit code 3 |
| #1 | 2c1ed8e | **Quality Gate ERROR**: new_reliability_rating 4 (required 1, bug typescript:S2871 at src/config.ts:109) and new_coverage 76.8 (required at least 80; src/cli.ts was not in the LCOV report) | Actions run 51033353788; analysis commit 2c1ed8e |
| #1 | a47ca36bbd320cbfcc65c557638723c6bfec2ea9 | **Quality Gate OK**: reliability 1, security 1, maintainability 1, new_coverage 87.7, duplication 0.0, hotspots reviewed 100 | Actions run 51041461131 (typecheck, lint, tests with coverage, scan all success); SonarQube pull request analysis commit equals a47ca36bbd320cbfcc65c557638723c6bfec2ea9; GitHub check "SonarCloud Code Analysis" success |

Fix session: `sess_99dd4042014fe1e0` (Tirion, Bedrock amazon.ergo-1.0, about $0.47). Local validation before the push: typecheck, lint and 111 unit tests passed; coverage run from a clean report gave 91.16 percent lines (701 of 769) with `src/cli.ts` at 86.7 percent (143 of 165) and all 16 `src` files present in `coverage/lcov.info`; the crash test passed. The gate was marked OK only after SonarQube returned OK for the exact commit above. PR #1 is not merged.