# First real end-to-end repair (live, 2026-12-22/23)

Every value below was read from the live systems (GitHub API, SonarQube Cloud API, the NightOps SQLite store and run ledger) right after the run. Nothing here is simulated or reconstructed.

## The finding

| Field | Value |
|---|---|
| Target | `dineshrajdhanapathyDD/async` (fork of `caolan/async`), base branch `master` |
| SonarQube issue key | `AaKdDMhvvdg4iIux-P9J` |
| Rule | `javascript:S6861` (exporting a mutable `var` binding), CRITICAL, effort 5 min |
| Location | `lib/internal/setImmediate.js:3` |
| Base commit | `3921e54bd0704157dbea238fdfcc0c3619abde1a` |
| NightOps task | `task_277931231f5c1d17092a43d8` |

## What the crew did (attempt 1)

| Step | Agent | Result |
|---|---|---|
| Scan | Scout | 500 unresolved SonarQube issues read through `api/issues/search` |
| Prefilter | Scout | 1 candidate kept (`PREFILTER_ONLY_RULES=javascript:S6861`), the rest skipped as `rule_denied` |
| Triage | Triage (Omega agent, Bedrock Nova Pro) | risk `low`, priority 1, enqueued |
| Prepare | Scout | clone + isolated worktree outside the NightOps repo + `npm ci` |
| Baseline | Scout | real `npm test`: **703 passing**, exit 0, 33 s |
| Fix | Fixer → **Tirion** session `sess_3188cd1a258d2b19` (Bedrock `amazon.ergo-1.0`, $0.012) | read the file, one `apply_patch`, no other tool calls |
| Local verify | Guardian (deterministic) | real `npm test` **703 passing**; diff 1 file +1/−1; scope OK; 0 suppression markers |
| Publish | Publisher | branch `nightops/javascript-s6861-in-lib-internal-setimmediate.js-092a43d8`, **draft PR [#2](https://github.com/dineshrajdhanapathyDD/async/pull/2)**, head `e44ae88a9b57a212ab4bdd15feded48b6ba9e3ce` |
| SonarQube gate | Guardian | **OK** for analysed commit `e44ae88…` = PR head (SHA-bound); 0 new issues; all 5 conditions OK |
| Verdict | Guardian (Omega agent) + `applyGuardianRule` | `accept`, confirmed by the deterministic rule |
| Mark ready | Publisher | **failed: wiring bug** (fixed in `eb6aadd`) |

The change Tirion made (from the GitHub PR files API):

```diff
-export var hasQueueMicrotask = typeof queueMicrotask === 'function' && queueMicrotask;
+export const hasQueueMicrotask = typeof queueMicrotask === 'function' && queueMicrotask;
```

Independent checks on the PR head commit: GitHub check `SonarCloud Code Analysis` success, plus the target repository's own CI all green: build on Node 18, 20, 21 (Ubuntu) and Node 20 (Windows), and lint.

## What went wrong, honestly

1. **mark_ready never ran.** Its input template read `nodes.decide.content.*`, but an Omega `decisionStep` records its output unwrapped, so the PR fields resolved to nothing. PR #2 is therefore still a **draft** and the task row reads `failed`, although the gate and the Guardian both accepted it. Fixed in `eb6aadd` with a regression test that forbids templating through `.content` of any decision node.
2. **A manual re-attempt hit a non-fast-forward push.** To retry after the fix, the task was requeued by hand, which starts a *new attempt* (crash recovery would have resumed the same attempt). Attempt 2 made the same change with a new commit SHA; the push was rejected. Fixed in `830590d`: publish now adopts an already-published branch only when its git tree is byte-identical to the verified commit.
3. **Tirion is not deterministic.** Attempt 3 (`sess_95cf2ff2cdf134b7`) fixed lines 3, 4 and 5 (tree `056dda7…`) while PR #2 holds only line 3 (tree `8986d2d…`). The new guard therefore refused to adopt or push, exactly as designed: verified content must match the PR content.
4. Earlier in the night the same finding was stopped as `needs_human` (Tirion `sess_ba47771d7262847e`) because Tirion tried to run the target's test suite inside its sandbox; the prompt now tells Tirion not to run tests, since NightOps runs them itself.

Attempts 2 and 3 were operator-triggered requeues. They exceed `MAX_ATTEMPTS_PER_TASK=1`, which the conductor itself never does.

## Safety invariants observed on live data

- Exactly **one** NightOps pull request and **one** NightOps branch on the fork across all three attempts.
- `effects` table: **0** idempotency keys completed more than once; exactly **1** PR-creation effect row.
- Remote branch head stayed at `e44ae88…` through every attempt: **no force-push, no merge, no branch deletion**.
- No commit was made to `master`.

## Not yet demonstrated

- `mark_ready` and the gate comment on a live PR (the code path is fixed and unit-tested, not yet exercised live).
- The pull-the-plug drill on the real repair workflow, and the 6-hour unattended run.
