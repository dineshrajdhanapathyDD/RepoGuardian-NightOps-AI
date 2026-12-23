## Night shift handover

9 PRs ready for review, 1 failed, 0 abandoned, 0 crashes. One recovery event came from a manual stop by the operator at 10:26 IST, not a crash.
- Ready for review: [PR #15](https://github.com/dineshrajdhanapathyDD/async/pull/15), [PR #16](https://github.com/dineshrajdhanapathyDD/async/pull/16), [PR #17](https://github.com/dineshrajdhanapathyDD/async/pull/17), [PR #18](https://github.com/dineshrajdhanapathyDD/async/pull/18), [PR #19](https://github.com/dineshrajdhanapathyDD/async/pull/19), [PR #21](https://github.com/dineshrajdhanapathyDD/async/pull/21), [PR #22](https://github.com/dineshrajdhanapathyDD/async/pull/22), [PR #23](https://github.com/dineshrajdhanapathyDD/async/pull/23), [PR #24](https://github.com/dineshrajdhanapathyDD/async/pull/24)
- Failed gates: 1
- Recovery: 1 recovery event after a manual stop (not a crash), 0 resumed, 0 requeued, 0 duplicate effects
- Cost: 0.312978 USD

## Needs you first

Ready PRs: 9
Needs human: 0
Abandoned: 0
- [PR #15](https://github.com/dineshrajdhanapathyDD/async/pull/15) (task_29828dbed1c98a7a507fea5c)
- [PR #16](https://github.com/dineshrajdhanapathyDD/async/pull/16) (task_ae26a45ecbb8d720ae83f382)
- [PR #17](https://github.com/dineshrajdhanapathyDD/async/pull/17) (task_984f9d9052d7d8c6e664cc33)
- [PR #18](https://github.com/dineshrajdhanapathyDD/async/pull/18) (task_8ec17ba59e985ee4658583e9)
- [PR #19](https://github.com/dineshrajdhanapathyDD/async/pull/19) (task_7b8f2e78481282d29df56e01)
- [PR #21](https://github.com/dineshrajdhanapathyDD/async/pull/21) (task_616550b84796e329bc88472c)
- [PR #22](https://github.com/dineshrajdhanapathyDD/async/pull/22) (task_f5820092c183c37d03c0cafc)
- [PR #23](https://github.com/dineshrajdhanapathyDD/async/pull/23) (task_29f17a4270722fb1ec35463e)
- [PR #24](https://github.com/dineshrajdhanapathyDD/async/pull/24) (task_650d7317d6a15ed701cbc2f7)
- task_6603a0c82abf61c2e1d62b8a: failed

## What was fixed

Ready PRs: 9
| Task | Rule | File | Gate | Tests |
| --- | --- | --- | --- | --- |
| task_29828dbed1c98a7a507fea5c | javascript:S8786 | lib/autoInject.js | OK | passed |
| task_ae26a45ecbb8d720ae83f382 | javascript:S2137 | test/asyncify.js | OK | passed |
| task_984f9d9052d7d8c6e664cc33 | javascript:S2189 | lib/auto.js | OK | passed |
| task_8ec17ba59e985ee4658583e9 | javascript:S9383 | test/groupBy.js | OK | passed |
| task_7b8f2e78481282d29df56e01 | javascript:S9383 | test/reduce.js | OK | passed |
| task_616550b84796e329bc88472c | javascript:S9383 | test/timeout.js | OK | passed |
| task_f5820092c183c37d03c0cafc | javascript:S9383 | test/transform.js | OK | passed |
| task_29f17a4270722fb1ec35463e | javascript:S9383 | test/until.js | OK | passed |
| task_650d7317d6a15ed701cbc2f7 | javascript:S7773 | test/eachOf.js | OK | passed |

## What went wrong

Failed tasks: 1
Gate timeouts: 0
Abandoned: 0
Needs human: 0
- task_6603a0c82abf61c2e1d62b8a attempt 1: failed

## Crashes and recovery

Crashes: 0 (the one recovery event followed a manual stop by the operator at 10:26 IST; the process was not crashed)
Resumed: 0
Requeued: 0
Duplicate effects: 0
- Recovery events are recorded in the ledger.
- Sleep: the laptop slept from 14:30 to 17:04 IST (about 2 h 35 min), so the shift made no progress in that period. This is not included in the crash count.

## Run facts

Shift: sh_20261223_0421
Status: completed
Repo: dineshrajdhanapathyDD/async
Base branch: main
Started: 2026-12-23T04:21:03.663Z
Ends: 2026-12-23T11:21:03.663Z
Duration seconds: 25200
Findings scanned: 12
Findings triaged: 10
Tasks queued: 0
Attempts: 10
Heartbeats: 237
First event: 2026-12-23T04:21:03.649Z
Last event: 2026-12-23T11:34:30.300Z
Cost: 0.312978 USD

## Evidence

Ledger: D:\github work\nightshift\runs\sh_20261223_0421.jsonl
Verify: `nightops verify-run sh_20261223_0421`
