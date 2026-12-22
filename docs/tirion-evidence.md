# Tirion Evidence

Every code task is built with Tirion (model: Bedrock us.amazon.ergo-1.0). Evidence rules: record the task, full Tirion session id, date in IST, resulting commit, gate result, and relevant notes for each run; list failed or superseded sessions separately with the reason; do not mark a gate as passed until it has actually run; and redact secrets from all evidence.

| Task | Tirion session id | Date (IST) | Commit | Gate result | Notes |
|---|---|---|---|---|---|
| 0.4 | sess_0f71cd85ec875ed6 | 2026-12-22 | 26ec878 | pending | scaffold; deps installed by hand because npm is blocked in the Tirion sandbox |

## Failed or superseded sessions

- sess_98c1b2f359047814, sess_416f7f47ca4cade2, sess_b938cb05ea4adb4a, sess_3f2bf1d7d9efd7e2 — Nova Pro attempts; npm network denied or incomplete.
- sess_ca5070309da8fa19 — Nova Pro apply_patch failure repeated.
