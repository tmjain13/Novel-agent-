-- Novel Agent — Night Shift Autonomous Overnight Execution D1 Migration
-- Status: PREPARED ONLY (NOT applied remotely; zero Cloudflare resources created)
-- Security Notes:
--   * Zero raw API keys, PATs, or OAuth tokens may ever be stored in these tables.
--   * All queries MUST use parameterized prepared statements (`.bind(...)`).
--   * Enforce `WHERE user_id = ?` ownership checks on every read and mutation.

CREATE TABLE IF NOT EXISTS night_shift_tasks (
  task_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  prompt_sanitized TEXT NOT NULL,
  state TEXT NOT NULL,
  execution_mode TEXT NOT NULL CHECK (execution_mode IN ('remote_background', 'local_companion')),
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  permission_profile TEXT NOT NULL CHECK (permission_profile IN ('OBSERVE', 'ASSISTED_DEVELOPMENT', 'AUTONOMOUS_DEVELOPMENT', 'CUSTOM_POLICY')),
  custom_policy_json TEXT,
  connector_id TEXT NOT NULL,
  repository TEXT,
  git_context_json TEXT,
  expected_deliverables_json TEXT NOT NULL,
  priority TEXT NOT NULL CHECK (priority IN ('low', 'normal', 'high')),
  risk_level TEXT NOT NULL,
  budget_limits_json TEXT NOT NULL,
  multi_agent_roles_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  current_phase TEXT NOT NULL,
  current_step TEXT NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 2,
  external_interaction_id TEXT,
  last_checkpoint_id TEXT,
  files_accessed_json TEXT NOT NULL DEFAULT '[]',
  files_modified_json TEXT NOT NULL DEFAULT '[]',
  protected_files_touched_json TEXT NOT NULL DEFAULT '[]',
  last_error_json TEXT,
  verification_json TEXT,
  schedule_id TEXT,
  depends_on_task_id TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  retention_days INTEGER NOT NULL DEFAULT 30,
  version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (user_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_ns_tasks_user_state ON night_shift_tasks(user_id, state, updated_at);

CREATE TABLE IF NOT EXISTS night_shift_schedules (
  schedule_id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  timezone TEXT NOT NULL,
  scheduled_for_ms INTEGER,
  nightly_hour INTEGER,
  nightly_minute INTEGER,
  after_task_id TEXT,
  repository_event TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  duplicate_guard_key TEXT NOT NULL UNIQUE,
  last_triggered_at INTEGER,
  next_run_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_schedules_next ON night_shift_schedules(enabled, next_run_at);

CREATE TABLE IF NOT EXISTS night_shift_executions (
  execution_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  state TEXT NOT NULL,
  external_interaction_id TEXT,
  environment_id TEXT,
  started_at INTEGER NOT NULL,
  ended_at INTEGER,
  duration_ms INTEGER,
  steps_completed INTEGER NOT NULL DEFAULT 0,
  output_summary TEXT,
  raw_result_verified INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_exec_task ON night_shift_executions(task_id, user_id);

CREATE TABLE IF NOT EXISTS night_shift_checkpoints (
  checkpoint_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  phase TEXT NOT NULL,
  step_summary TEXT NOT NULL,
  external_interaction_id TEXT,
  environment_id TEXT,
  completed_step_keys_json TEXT NOT NULL,
  pending_step_keys_json TEXT NOT NULL,
  decisions_json TEXT NOT NULL,
  constraints_json TEXT NOT NULL,
  protected_files_json TEXT NOT NULL,
  files_accessed_json TEXT NOT NULL,
  files_modified_json TEXT NOT NULL,
  smart_handoff_text TEXT NOT NULL,
  context_source_label TEXT NOT NULL,
  context_utilization_percent REAL,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_chk_task ON night_shift_checkpoints(task_id, sequence);

CREATE TABLE IF NOT EXISTS night_shift_approvals (
  approval_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  action TEXT NOT NULL,
  resource_scope TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  reason TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_at INTEGER NOT NULL,
  decided_at INTEGER,
  expires_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_appr_user_status ON night_shift_approvals(user_id, status);

CREATE TABLE IF NOT EXISTS night_shift_usage (
  usage_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  execution_id TEXT,
  user_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  input_tokens INTEGER,
  output_tokens INTEGER,
  total_tokens INTEGER,
  usage_source TEXT NOT NULL CHECK (usage_source IN ('actual', 'estimated', 'unknown')),
  estimated_cost_usd REAL,
  actual_billed_cost_usd REAL,
  cost_source TEXT NOT NULL CHECK (cost_source IN ('actual', 'estimated', 'unknown')),
  steps_executed INTEGER NOT NULL DEFAULT 0,
  runtime_ms INTEGER NOT NULL DEFAULT 0,
  recorded_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_usage_user_time ON night_shift_usage(user_id, recorded_at);

CREATE TABLE IF NOT EXISTS night_shift_artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  byte_length INTEGER NOT NULL,
  sha256 TEXT,
  content_preview TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  retention_days INTEGER NOT NULL DEFAULT 30,
  version INTEGER NOT NULL DEFAULT 1,
  FOREIGN KEY (task_id) REFERENCES night_shift_tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_ns_art_task ON night_shift_artifacts(task_id, user_id);

CREATE TABLE IF NOT EXISTS night_shift_audit_events (
  event_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  type TEXT NOT NULL,
  previous_state TEXT,
  next_state TEXT,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  metadata_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  version INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_ns_audit_task ON night_shift_audit_events(task_id, created_at);
