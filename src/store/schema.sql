CREATE TABLE shifts(id TEXT PRIMARY KEY, started_at TEXT, ends_at TEXT, status TEXT,
                    repo TEXT, base_branch TEXT, config_json TEXT, git_sha TEXT, host TEXT);
CREATE TABLE processes(id TEXT PRIMARY KEY, shift_id TEXT, pid INTEGER, started_at TEXT,
                       last_heartbeat_at TEXT, status TEXT, exit_reason TEXT);       -- running|exited|crashed
CREATE TABLE findings(key TEXT, shift_id TEXT, rule TEXT, type TEXT, severity TEXT, file TEXT,
                      line INTEGER, message TEXT, effort_min INTEGER, status TEXT,
                      PRIMARY KEY(key, shift_id));
CREATE TABLE tasks(id TEXT PRIMARY KEY, idem_key TEXT UNIQUE, shift_id TEXT, finding_keys TEXT,
                   title TEXT, priority INTEGER, risk TEXT,
                   state TEXT,            -- queued|running|awaiting_gate|ready_for_review|failed|abandoned|needs_human|gate_timeout
                   attempts INTEGER, branch TEXT, pr_number INTEGER, head_sha TEXT, base_sha TEXT,
                   lease_owner TEXT, lease_expires_at TEXT, created_at TEXT, updated_at TEXT, last_error TEXT);
CREATE TABLE attempts(id TEXT PRIMARY KEY, task_id TEXT, n INTEGER, workflow_run_id TEXT,
                      started_at TEXT, ended_at TEXT, outcome TEXT, tirion_session TEXT,
                      tirion_pid INTEGER, tirion_cost_usd REAL, feedback TEXT);
CREATE TABLE steps(attempt_id TEXT, node_id TEXT, status TEXT, started_at TEXT, ended_at TEXT,
                   duration_ms INTEGER, result_json TEXT, PRIMARY KEY(attempt_id, node_id));
CREATE TABLE checkpoints(attempt_id TEXT, superstep INTEGER, next_nodes TEXT, saved_at TEXT, path TEXT,
                         PRIMARY KEY(attempt_id, superstep));
CREATE TABLE effects(idem_key TEXT PRIMARY KEY, kind TEXT, task_id TEXT, state TEXT, -- intent|done
                     request_json TEXT, result_json TEXT, created_at TEXT, done_at TEXT);
CREATE TABLE gate_results(id INTEGER PRIMARY KEY, task_id TEXT, pr_number INTEGER, revision TEXT,
                          status TEXT, conditions_json TEXT, issues_json TEXT, fetched_at TEXT);
CREATE TABLE baselines(base_sha TEXT, test_cmd TEXT, passed INTEGER, failing_json TEXT, ran_at TEXT,
                       PRIMARY KEY(base_sha, test_cmd));
CREATE TABLE events(id INTEGER PRIMARY KEY, ts TEXT, shift_id TEXT, task_id TEXT, attempt INTEGER,
                    agent TEXT, step TEXT, event TEXT, level TEXT, duration_ms INTEGER, data_json TEXT);
CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT);
CREATE INDEX idx_tasks_state_priority ON tasks(state, priority);
CREATE INDEX idx_events_ts ON events(ts);
CREATE INDEX idx_events_task_id ON events(task_id);
CREATE INDEX idx_attempts_task_id ON attempts(task_id);