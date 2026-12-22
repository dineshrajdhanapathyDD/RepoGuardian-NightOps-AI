# Tirion Evidence

Every code task is built with Tirion (model: Bedrock us.amazon.ergo-1.0). Evidence rules: record the task, full Tirion session id, date in IST, resulting commit, gate result, and relevant notes for each run; list failed or superseded sessions separately with the reason; do not mark a gate as passed until it has actually run; and redact secrets from all evidence.

| Task | Tirion session id | Date (IST) | Commit | Gate result | Notes |
|---|---|---|---|---|---|
| 0.4 | sess_0f71cd85ec875ed6 | 2026-12-22 | 26ec878 | pending | scaffold; deps installed by hand because npm is blocked in the Tirion sandbox |
| 0.6 | sess_42cf48e159aece34 | 2026-12-22 | ad45f81 | pending | evidence log and API register |
| S-1 | sess_53993e92b319675a | 2026-12-22 | see git log | pending | Omega spike scripts; run by hand, results in docs/verified-apis.md |
| 1.1 | sess_72b75cd125750f8a | 2026-12-22 | 5a17e56 | pending | config, redaction, ledger |
| 1.2 | sess_353741f739cf1911 | 2026-12-22 | 5a17e56 | pending | SQLite store |
| 1.3 | sess_ad42f9b8c9f25027 | 2026-12-22 | 60ff1d8 | pending | Omega runtime wrapper, checkpoints |
| 1.4 | sess_fa9c791073fb0843 | 2026-12-22 | 60ff1d8 | pending | conductor, lock, heartbeat, CLI; Tirion stopped early on a bad vitest flag, work verified by hand |
| 1.5 | sess_0f46f0e48f82e5d1 | 2026-12-22 | see git log | pending | recovery core and crash test; crash test failed once in 10 runs (not reproduced), harden in 5.4 |
| 0.5 | sess_43afdf9d499348db | 2026-12-22 | 0d688a6 | pending | SonarQube CI workflow; project key case corrected by hand |
| 2.1 | sess_b3a366b31ad19079 | 2026-12-22 | see git log | pending | git.ts; ran in parallel with 2.4, 3.2, 2.7 and reported incomplete because of cross-session churn; verified together |
| 2.4 | sess_f509ae08264a6b0e | 2026-12-22 | see git log | pending | prefilter |
| 3.2 | sess_5d8e9da155766a72 | 2026-12-22 | see git log | pending | guards |
| 2.7 | sess_58ca442937756eb7 | 2026-12-22 | see git log | pending | tirion.ts |

## Failed or superseded sessions

- sess_98c1b2f359047814, sess_416f7f47ca4cade2, sess_b938cb05ea4adb4a, sess_3f2bf1d7d9efd7e2 â€” Nova Pro attempts; npm network denied or incomplete.
- sess_ca5070309da8fa19 â€” Nova Pro apply_patch failure repeated.
