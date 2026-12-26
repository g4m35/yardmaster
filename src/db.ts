import { DatabaseSync } from 'node:sqlite';
import { paths } from './paths.ts';
import { invitationProjectsDDL, machineUsesDDL, migrationDDL as fleetMigrationDDL } from './pairing.ts';
import { registryMigrationDDL } from './registry.ts';
import { tx } from './transaction.ts';
import { budgetMigrationDDL } from './budgets.ts';
import { ensureRenewalUrlColumn, portfolioDismissedMigrationDDL, portfolioMigrationDDL } from './portfolio/schema.ts';
import { dashboardSessionMigrationDDL, dashboardSessionRenewalDDL } from './dashboard-session.ts';
export { tx } from './transaction.ts';

const MIGRATIONS: (string | ((db: Db) => void))[] = [
  `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, root TEXT NOT NULL, base_branch TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, title TEXT NOT NULL, prompt TEXT NOT NULL,
    fingerprint TEXT NOT NULL, status TEXT NOT NULL, priority INTEGER NOT NULL DEFAULT 0,
    tier TEXT NOT NULL, agent TEXT, model TEXT, scope TEXT NOT NULL DEFAULT '[]', scope_inferred INTEGER NOT NULL DEFAULT 0,
    verify TEXT, allow_no_changes INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL,
    budget_usd REAL, cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0, tokens_out INTEGER NOT NULL DEFAULT 0,
    assignee TEXT, machine_id TEXT, branch TEXT, worktree TEXT, base_sha TEXT, head_sha TEXT,
    lease_until INTEGER, not_before INTEGER, wait_for TEXT, pending_rebase INTEGER NOT NULL DEFAULT 0, control TEXT,
    summary TEXT, last_error TEXT, retry_note TEXT, error_fp TEXT, same_error_count INTEGER NOT NULL DEFAULT 0,
    conflict_rounds INTEGER NOT NULL DEFAULT 0, attention TEXT, approved INTEGER NOT NULL DEFAULT 0,
    created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
    started_at INTEGER, finished_at INTEGER, ready_at INTEGER
  );
  CREATE INDEX tasks_project_status ON tasks(project_id, status);
  CREATE TABLE deps (task_id TEXT NOT NULL, depends_on TEXT NOT NULL, PRIMARY KEY (task_id, depends_on));
  CREATE TABLE locks (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, pattern TEXT NOT NULL, holder TEXT NOT NULL,
    reason TEXT, lease_until INTEGER NOT NULL, created_at INTEGER NOT NULL
  );
  CREATE TABLE runs (
    id TEXT PRIMARY KEY, task_id TEXT NOT NULL, attempt INTEGER NOT NULL, machine_id TEXT NOT NULL,
    agent TEXT NOT NULL, model TEXT, pid INTEGER, proc_started INTEGER, log_path TEXT, status TEXT NOT NULL,
    stop_reason TEXT, exit_code INTEGER, cost_usd REAL NOT NULL DEFAULT 0, tokens_in INTEGER NOT NULL DEFAULT 0,
    tokens_out INTEGER NOT NULL DEFAULT 0, cost_estimated INTEGER NOT NULL DEFAULT 0, last_activity TEXT,
    touched TEXT NOT NULL DEFAULT '[]', started_at INTEGER NOT NULL, ended_at INTEGER
  );
  CREATE INDEX runs_task ON runs(task_id);
  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, task_id TEXT, level TEXT NOT NULL,
    kind TEXT NOT NULL, message TEXT NOT NULL, data TEXT, ts INTEGER NOT NULL
  );
  CREATE TABLE messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT NOT NULL, sender TEXT NOT NULL, recipient TEXT NOT NULL,
    task_id TEXT, body TEXT NOT NULL, ts INTEGER NOT NULL
  );
  CREATE TABLE message_reads (message_id INTEGER NOT NULL, reader TEXT NOT NULL, PRIMARY KEY (message_id, reader));
  CREATE TABLE machines (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, info TEXT NOT NULL DEFAULT '{}', last_seen INTEGER NOT NULL, is_hub INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, agent TEXT, project_id TEXT, cwd TEXT, machine_id TEXT, last_seen INTEGER NOT NULL
  );
  `,
  `
  ALTER TABLE tasks ADD COLUMN review TEXT;
  ALTER TABLE tasks ADD COLUMN review_rounds INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN race_group TEXT;
  ALTER TABLE tasks ADD COLUMN guidance TEXT;
  ALTER TABLE tasks ADD COLUMN needs_approval INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN policies TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE runs ADD COLUMN role TEXT NOT NULL DEFAULT 'implement';
  ALTER TABLE runs ADD COLUMN tier TEXT;
  ALTER TABLE runs ADD COLUMN lessons TEXT NOT NULL DEFAULT '[]';
  ALTER TABLE runs ADD COLUMN verdict TEXT;
  CREATE TABLE lessons (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '[]', text TEXT NOT NULL,
    source TEXT NOT NULL, task_id TEXT, words TEXT NOT NULL, uses INTEGER NOT NULL DEFAULT 0, wins INTEGER NOT NULL DEFAULT 0,
    disabled INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, last_used INTEGER
  );
  CREATE INDEX lessons_project ON lessons(project_id);
  `,
  `
  CREATE INDEX runs_started ON runs(started_at);
  CREATE INDEX runs_task_role ON runs(task_id, role, started_at);
  CREATE INDEX deps_depends ON deps(depends_on);
  CREATE INDEX locks_project ON locks(project_id, lease_until);
  CREATE INDEX events_task ON events(task_id);
  CREATE INDEX tasks_status ON tasks(status, assignee);
  `,
  `
  ALTER TABLE tasks ADD COLUMN agent_session TEXT;
  ALTER TABLE tasks ADD COLUMN session_agent TEXT;
  ALTER TABLE tasks ADD COLUMN session_cost REAL NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN session_at INTEGER;
  ALTER TABLE tasks ADD COLUMN created_tier TEXT;
  ALTER TABLE runs ADD COLUMN phases TEXT NOT NULL DEFAULT '{}';
  ALTER TABLE runs ADD COLUMN resumed INTEGER NOT NULL DEFAULT 0;
  `,
  `
  CREATE INDEX tasks_project_finished ON tasks(project_id, status, finished_at);
  CREATE INDEX tasks_race ON tasks(race_group);
  `,
  `
  ALTER TABLE tasks ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
  `,
  fleetMigrationDDL,
  registryMigrationDDL,
  `
  ALTER TABLE tasks ADD COLUMN session_fingerprint TEXT;
  ALTER TABLE runs ADD COLUMN phase TEXT;
  ALTER TABLE runs ADD COLUMN effort TEXT;
  ALTER TABLE runs ADD COLUMN effort_source TEXT;
  ALTER TABLE runs ADD COLUMN launch_fingerprint TEXT;
  ALTER TABLE runs ADD COLUMN verdict_sha TEXT;
  ALTER TABLE runs ADD COLUMN usage_provenance TEXT NOT NULL DEFAULT 'unknown';
  ALTER TABLE runs ADD COLUMN cache_read_tokens INTEGER;
  ALTER TABLE runs ADD COLUMN cache_write_tokens INTEGER;
  ALTER TABLE runs ADD COLUMN usage_seq INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN accounted_cost REAL NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN accounted_in INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE runs ADD COLUMN accounted_out INTEGER NOT NULL DEFAULT 0;
  UPDATE runs SET accounted_cost = cost_usd, accounted_in = tokens_in, accounted_out = tokens_out,
    usage_provenance = CASE WHEN cost_usd > 0 THEN CASE WHEN cost_estimated = 1 THEN 'estimated' ELSE 'actual' END ELSE 'unknown' END;
  `,
  budgetMigrationDDL,
  `ALTER TABLE tasks ADD COLUMN native_handoff TEXT;`,
  // Machine-wide device/build leases (src/leases.ts) and portable device evidence (src/device-evidence.ts).
  `
  CREATE TABLE resource_leases (
    id TEXT PRIMARY KEY, pool TEXT NOT NULL, state TEXT NOT NULL, holder TEXT NOT NULL,
    project_id TEXT, task_id TEXT, request_id TEXT, host TEXT NOT NULL, pid INTEGER NOT NULL, proc_started INTEGER,
    queued_at INTEGER NOT NULL, acquired_at INTEGER, expires_at INTEGER NOT NULL, owned TEXT NOT NULL DEFAULT '[]', note TEXT
  );
  CREATE INDEX resource_leases_pool ON resource_leases(pool, state, queued_at);
  CREATE TABLE device_evidence (
    id TEXT PRIMARY KEY, project_id TEXT, task_id TEXT, sha TEXT, requirement TEXT NOT NULL, status TEXT NOT NULL,
    evidence TEXT NOT NULL, receipt_path TEXT, created_at INTEGER NOT NULL
  );
  CREATE INDEX device_evidence_task ON device_evidence(task_id, created_at);
  CREATE INDEX device_evidence_project ON device_evidence(project_id, created_at);
  `,
  // The holder's boot: a PID recorded before a reboot never names a live holder afterwards.
  `ALTER TABLE resource_leases ADD COLUMN boot_id TEXT;`,
  `CREATE INDEX tasks_status_finished ON tasks(status, finished_at DESC);`,
  `ALTER TABLE tasks ADD COLUMN approved_sha TEXT;
   ALTER TABLE tasks ADD COLUMN feedback_sha TEXT;
   ALTER TABLE tasks ADD COLUMN feedback_started INTEGER NOT NULL DEFAULT 0;
   UPDATE tasks SET approved = 0, needs_approval = 1,
     attention = CASE WHEN status = 'ready' THEN 'Waiting for your approval to merge' ELSE attention END
     WHERE approved = 1 AND status <> 'done';`,
  // Features (src/features.ts): what a person will be able to do, with tasks as its pieces. Work already waiting on the
  // owner gets the best moment the old columns can tell, so it does not look new after the upgrade.
  `
  CREATE TABLE features (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL, outcome TEXT,
    created_by TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE UNIQUE INDEX features_project_name ON features(project_id, name_key);
  ALTER TABLE tasks ADD COLUMN feature_id TEXT;
  ALTER TABLE tasks ADD COLUMN attention_since INTEGER;
  ALTER TABLE tasks ADD COLUMN landed_at INTEGER;
  CREATE INDEX tasks_feature ON tasks(feature_id);
  CREATE INDEX tasks_created ON tasks(created_at);
  UPDATE tasks SET attention_since = CASE status WHEN 'ready' THEN COALESCE(ready_at, updated_at) WHEN 'failed' THEN COALESCE(finished_at, updated_at) ELSE updated_at END
    WHERE status IN ('needs_human', 'failed') OR (status = 'ready' AND attention IS NOT NULL);
  `,
  portfolioMigrationDDL,
  dashboardSessionMigrationDDL,
  portfolioDismissedMigrationDDL,
  ensureRenewalUrlColumn,
  dashboardSessionRenewalDDL,
  invitationProjectsDDL,
  // Agents on joined computers: what a computer may do, where a task may run, and which computer something came from.
  `${machineUsesDDL}
  ALTER TABLE tasks ADD COLUMN run_on TEXT;
  ALTER TABLE tasks ADD COLUMN place_pending INTEGER NOT NULL DEFAULT 0;
  ALTER TABLE tasks ADD COLUMN origin_machine TEXT;
  ALTER TABLE tasks ADD COLUMN summary_machine TEXT;
  ALTER TABLE messages ADD COLUMN origin_machine TEXT;
  ALTER TABLE lessons ADD COLUMN origin_machine TEXT;
  `,
  // Which joined computers had a hand in a task. Paired computers ran tasks before this, so their runs are looked up once.
  `ALTER TABLE tasks ADD COLUMN joined_by TEXT NOT NULL DEFAULT '[]';
  UPDATE tasks SET joined_by = (SELECT json_group_array(DISTINCT r.machine_id) FROM runs r WHERE r.task_id = tasks.id AND r.machine_id IN (SELECT machine_id FROM fleet_credentials))
    WHERE id IN (SELECT task_id FROM runs WHERE machine_id IN (SELECT machine_id FROM fleet_credentials));
  `,
];

export type Db = DatabaseSync;

export function openDb(file = paths.db()): Db {
  const db = new DatabaseSync(file);
  // The busy timeout comes first: switching to WAL needs a lock another process (a hub, a hook) may be holding.
  db.exec('PRAGMA busy_timeout = 5000;');
  enableWal(db);
  db.exec('PRAGMA foreign_keys = OFF; PRAGMA synchronous = NORMAL;');
  migrate(db);
  return db;
}

/**
 * WAL mode is stored in the file, so only the first opener ever switches it. SQLite answers that switch with "busy"
 * immediately, without the busy timeout, when other connections are opening the same new file, so retry briefly.
 */
function enableWal(db: Db): void {
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const deadline = Date.now() + 10_000;
  for (let attempt = 0; ; attempt++) {
    try {
      // A disk without WAL support answers with another mode; that's fine, the database just works slower.
      db.exec('PRAGMA journal_mode = WAL');
      return;
    } catch (err) {
      if (!/locked|busy/i.test((err as Error).message) || Date.now() > deadline) throw err;
    }
    Atomics.wait(pause, 0, 0, Math.min(200, 20 + attempt * 10));
  }
}

export const SCHEMA_VERSION = MIGRATIONS.length;

function schemaVersion(db: Db): number {
  const hasMeta = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'meta'").get();
  if (!hasMeta) return 0;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  return row ? Number(row.value) : 0;
}

function newerSchema(version: number): Error {
  return new Error(`This database was upgraded by a newer Yardmaster (schema ${version}; this version knows ${SCHEMA_VERSION}). Update Yardmaster, or point YARDMASTER_HOME at another folder.`);
}

/**
 * Brings the schema up to date. Hubs, workers, the CLI and hooks often open the database at the same moment (first
 * run, or right after an upgrade), so the version is re-read inside the write lock and only one of them migrates.
 */
function migrate(db: Db): void {
  const seen = schemaVersion(db);
  if (seen > SCHEMA_VERSION) throw newerSchema(seen);
  if (seen === SCHEMA_VERSION) return;
  tx(db, () => {
    db.exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    let version = schemaVersion(db);
    if (version > SCHEMA_VERSION) throw newerSchema(version);
    while (version < SCHEMA_VERSION) {
      const step = MIGRATIONS[version]!;
      if (typeof step === 'function') step(db);
      else db.exec(step);
      version++;
    }
    db.prepare("INSERT INTO meta(key, value) VALUES ('schema_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(version));
  });
}
