# Omega 1.9.0 API spikes

These scripts prove which `@future-agi/omega-core` 1.9.0 APIs work, using only exports confirmed in
`node_modules/@future-agi/omega-core/dist/*.d.ts`. They import `@future-agi/omega-core` (never `@omega/core`).

Requirements:

- Node 22.18+ (the scripts are TypeScript run directly with `node file.ts`, using `.ts` import extensions
  where needed). No build step and no `npm install` beyond the repo's existing dependencies.
- Scripts `01` and `04` need `NIGHT_MODEL`, a `createProviderFromModel` model spec such as
  `openai:gpt-4o-mini`, plus that vendor's credentials. For a `bedrock:` model, set `AWS_REGION` and the
  normal AWS credentials (or `AWS_BEARER_TOKEN_BEDROCK`).
- Scripts `02`, `03` and `05` need no model, no network and no credentials.

Run each script from the repository root:

```sh
node spikes/omega/01-basic.ts
node spikes/omega/02-crash.ts
node spikes/omega/03-branch.ts
node spikes/omega/04-agent-json.ts
node spikes/omega/05-graph-mismatch.ts
```

Every script writes under `spikes/omega/out/<nn>/` (git-ignored), prints its observations, exits non-zero
on a failed assertion, and ends with `RESULT: PASS` or `RESULT: FAIL <reason>`.

## 01-basic.ts

`input -> toolStep (pure function) -> agentStep -> outputStep`, run with `AgentWorkflowRunner`.
`onEvent` atomically saves each `workflow.checkpointed` event to `out/01/checkpoint.json`
(temp file + rename) and appends every event, with a UTC timestamp, to `out/01/events.jsonl`.

Environment: `NIGHT_MODEL`; `AWS_REGION` for Bedrock.

Expected output: `run status: succeeded`, ordered node ids
`input -> uppercase -> answer -> final`, a one-sentence agent answer, a non-zero checkpoint count,
and event kinds including `workflow.started`, `workflow.checkpointed`, `workflow.finished`.

## 02-crash.ts

Parent/child crash test modelled on cookbook 39. The child runs
`input -> step_a -> step_b (hangs with HANG=1) -> step_c -> output`; each tool appends to
`out/02/effects.jsonl`. The parent waits for step_b's line, kills the child, reads the last
checkpoint, and calls `runner.resume` with `HANG` unset. The running step (step_b) reruns.

Environment: none. `HANG=1` is set only on the spawned child.

Expected output (platform varies):

```text
process.platform: win32
checkpoint nextNodeIds at kill: ["step_b"]
checkpoint completedNodeIds at kill: ["input","step_a"]
effects line counts: {"step_a":1,"step_b":2,"step_c":1}
resumed run status: succeeded
RESULT: PASS
```

## 03-branch.ts

`decisionStep` with branch edges for `output.decision` equal to `ok` and `retry`, plus a
`fallback` edge. All three tools converge on one `outputStep`. Runs three times with inputs
`ok`, `retry` and `other`.

Environment: none.

Expected output:

```text
input decision=ok: status=succeeded tools=["ok_tool"]
input decision=retry: status=succeeded tools=["retry_tool"]
input decision=other: status=succeeded tools=["fallback_tool"]
RESULT: PASS
```

## 04-agent-json.ts

An `agentStep` instructed to return only
`{"decision":"accept"|"retry"|"abandon","reasons":["..."]}`, run three times on a short
made-up fact sheet. Prints the raw agent content and whether `JSON.parse` plus a zod schema
check succeeded.

Environment: `NIGHT_MODEL`; `AWS_REGION` for Bedrock.

Expected output: three `run N raw agent content: {...}` lines, three
`run N JSON.parse + zod: ok` lines, then `RESULT: PASS`. A model that wraps the JSON in prose
or markdown fails the check.

## 05-graph-mismatch.ts

Runs graph v1 (`input -> step_a -> step_b (hangs) -> step_c -> output`) in a child, kills it,
then resumes from the v1 checkpoint under a changed graph (an extra `extra` tool step inserted).
The runner's graph fingerprint check must throw `WorkflowGraphChangedError`; resuming under the
unchanged v1 graph must succeed.

Environment: none. `HANG=1` is set only on the spawned child.

Expected output:

```text
checkpoint nextNodeIds at kill: ["step_b"]
changed graph error name: WorkflowGraphChangedError
changed graph error message: The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph.
same graph resumed status: succeeded
RESULT: PASS
```