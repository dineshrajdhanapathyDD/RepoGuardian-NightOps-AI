# Verified APIs

Nothing is recorded here unless it was run for real. Secrets redacted.

## S-1 Omega

### Command run

Not yet run.

### Real output (redacted)

Not yet run.

### Conclusion

Not yet run.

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

## S-4 GitHub

### Command run

Not yet run.

### Real output (redacted)

Not yet run.

### Conclusion

Not yet run.
