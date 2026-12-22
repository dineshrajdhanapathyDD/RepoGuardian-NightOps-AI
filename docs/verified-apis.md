# Verified APIs

Nothing is recorded here unless it was run for real. Secrets redacted.

## S-1 Omega
Verified 2026-12-22 on Windows 11 (build 26300), Node v22.23.2, `@future-agi/omega-core@1.9.0`. Scripts are in `spikes/omega/` (written by Tirion session `sess_53993e92b319675a`, run by hand).
### Command run
`node spikes/omega/03-branch.ts`, `02-crash.ts`, `05-graph-mismatch.ts` (no model); `01-basic.ts`, `04-agent-json.ts` with `NIGHT_MODEL=bedrock:us.amazon.nova-pro-v1:0` and `AWS_REGION=us-east-1` (credentials from the default AWS profile).
### Real output (redacted)
- Runtime check: `AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, ToolRegistry, createOmega, createProviderFromModel, defineWorkflow, agentStep, toolStep, decisionStep, inputStep, outputStep, workflowEdge, tool, runAgent, createBedrockProvider, workflowRunRecord` are all `function` exports of `@future-agi/omega-core`.
- `03-branch`: `decision=ok` ran `ok_tool`, `retry` ran `retry_tool`, `other` ran `fallback_tool`; all three runs `succeeded`; RESULT: PASS. Omega prints warning `OMEGA_WORKFLOW_TOOL_JOURNAL_ABSENT`: tool calls re-run on resume because there is no durable tool journal.
- `02-crash` (platform `win32`): child killed (`signal=SIGTERM`, which is a hard terminate on Windows) while `step_b` was running. Checkpoint at kill: `nextNodeIds=["step_b"]`, `completedNodeIds=["input","step_a"]`. After resume in a new process: effect counts `{step_a:1, step_b:2, step_c:1}`, status `succeeded`; RESULT: PASS.
- `05-graph-mismatch`: resume with a changed graph throws `WorkflowGraphChangedError`: "The workflow graph changed since this checkpoint was written. Resume with allowGraphChange: true to run it under the new graph." Resume with the same graph: `succeeded`.
- `01-basic` (real Bedrock call): status `succeeded`, steps `input -> uppercase -> answer -> final`, 5 checkpoints, event kinds `workflow.started, workflow.superstep.started, workflow.step.started, workflow.model.stream, workflow.step.finished, workflow.checkpointed, workflow.finished`. The agent ignored the instruction "answer in one sentence" and wrote a long answer.
- `04-agent-json` (real Bedrock call): 3 of 3 runs returned a flat JSON object `{decision, reasons[]}` that passed `JSON.parse` and a zod check.
### Conclusion
- Imports work from `@future-agi/omega-core` (types such as `AgentWorkflow`, `AgentWorkflowCheckpoint`, `AgentWorkflowStreamEvent` are exported). Tools are made with `tool({ name, description, inputSchema, execute })`, wired into `OmegaRuntime`/`ToolRegistry`, and run by `AgentWorkflowRunner` with an `onEvent` handler; see `spikes/omega/02-crash.ts` for the exact calls.
- The checkpoint pattern from cookbook 39 works on Windows: save the `workflow.checkpointed` event atomically, resume with `runner.resume`. A step that was running when the process died runs again, so every step needs its own idempotency (our effects ledger).
- `decisionStep` with `branch` edges and a `fallback` edge routes as designed (design section 4.5).
- `bedrock:<profile id>` works as `NIGHT_MODEL`. Nova Pro follows a strict JSON-only instruction but not a "one sentence" style instruction. Design consequence: keep agent outputs as small flat JSON validated in code (already the plan).
- A graph change makes resume throw `WorkflowGraphChangedError`; recovery must catch it and requeue as a new attempt (design section 9.1, step 3d).
## S-2 Tirion

### Command run

`tirion --prompt` (headless Windows run with Bedrock).

### Real output (redacted)

The result file contains the session, outcome, exit, final-text, and usage fields listed below.

### Conclusion (partial)

- `tirion --prompt` works headless on Windows with Bedrock.
- The result file contains `session_id`, `outcome.status`, `exit_code`, `exit_classification`, `final_text`, and `usage.turn.estimated_usd_micros`.
- `npm install` needs a bare `--allow-network`, and npm fails inside the Tirion shell sandbox.
- In PowerShell, `npm` resolves to `npm.ps1`, which can fail an AuthorizationManager check; use `npm.cmd` or `cmd /c`.
- Nova Pro repeatedly sent malformed tool arguments (`apply_patch` with `"false"` as a string) and was replaced by `amazon.ergo-1.0`.
- Ergo completed the scaffold task in 2m32s for about $0.08.

## S-3 SonarQube

### Command run

Not yet run.

### Real output (redacted)

Not yet run.

### Conclusion

Not yet run.

### CI analysis finding (partial, 2026-12-22)

- First CI run of PR #1 (GitHub Actions run 51031486644): typecheck, lint and tests with coverage passed on `ubuntu-latest`. The `SonarSource/sonarqube-scan-action@v8.5.1` step then failed with scanner exit code 3 and the message "You are running CI analysis while Automatic Analysis is enabled. Please consider disabling one or the other."
- A SonarQube Cloud project can use only one analysis method. Automatic Analysis was turned off for `RepoGuardian-NightOps-AI`, which needs CI analysis so that coverage is imported. It stays on for the target fork `async`, which has no CI workflow.

## S-4 GitHub

### Command run

Not yet run.

### Real output (redacted)

Not yet run.

### Conclusion

Not yet run.
