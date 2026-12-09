/** Appended once to the versioned migration list in src/db.ts. Kept dependency-free so db.ts stays light. */
export const portfolioMigrationDDL = `
CREATE TABLE portfolio_projects (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, path TEXT, repo TEXT, vercel TEXT,
  yard_project_id TEXT UNIQUE, hidden INTEGER NOT NULL DEFAULT 0, stack TEXT,
  added_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE TABLE portfolio_renewals (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, amount REAL NOT NULL, currency TEXT NOT NULL, next_due TEXT NOT NULL,
  interval TEXT NOT NULL, project_id TEXT, notes TEXT NOT NULL DEFAULT '', url TEXT NOT NULL DEFAULT '', updated_at INTEGER NOT NULL
);
CREATE INDEX portfolio_renewals_project ON portfolio_renewals(project_id);
`;

/** Migration 19: remember dismissed / free-tier detected subscriptions so they do not reappear on every scan. */
export const portfolioDismissedMigrationDDL = `
CREATE TABLE IF NOT EXISTS portfolio_dismissed_subscriptions (
  vendor_id TEXT PRIMARY KEY,
  dismissed_at INTEGER NOT NULL
);
`;

/** Migration 20: add dashboard/billing URL column to existing portfolio_renewals tables safely. */
export function ensureRenewalUrlColumn(db: { prepare: (sql: string) => { all: () => unknown[] }; exec: (sql: string) => void }): void {
  const cols = db.prepare('PRAGMA table_info(portfolio_renewals)').all() as { name: string }[];
  if (!cols.some((c) => c.name === 'url')) {
    db.exec("ALTER TABLE portfolio_renewals ADD COLUMN url TEXT NOT NULL DEFAULT ''");
  }
}
