import type { Schema } from '../../../core/ports';

export const deploySchema: Schema = {
  tables: [
    `CREATE TABLE IF NOT EXISTS deployed_sites (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      name TEXT NOT NULL,
      project_ref TEXT NOT NULL,
      url TEXT NOT NULL,
      custom_domain TEXT,
      pending_domains TEXT,
      workspace_dir TEXT NOT NULL,
      project_id TEXT,
      session_id TEXT,
      last_state TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (provider, project_ref)
    )`,
  ],
  migrations: {
    '20261217-site-pending-domain': (db) => {
      db.exec('ALTER TABLE deployed_sites ADD COLUMN pending_domain TEXT');
    },
    '20261217-site-pending-state': (db) => {
      db.exec('ALTER TABLE deployed_sites ADD COLUMN pending_state TEXT');
    },
    '20261218-site-pending-domains': (db) => {
      db.exec(`ALTER TABLE deployed_sites ADD COLUMN pending_domains TEXT;
        UPDATE deployed_sites SET pending_domains = json_array(json_object('domain', pending_domain, 'state', CASE pending_state WHEN 'certificate' THEN 'certificate' ELSE 'pending' END)) WHERE pending_domain IS NOT NULL;
        ALTER TABLE deployed_sites DROP COLUMN pending_domain;
        ALTER TABLE deployed_sites DROP COLUMN pending_state;`);
    },
  },
};
