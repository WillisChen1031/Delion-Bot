import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { closeDatabase, openDatabase } from '../../../../src/app/main/database';
import { deploySchema } from '../../../../src/modules/deploy/data/schema';
import { provideTestHostPorts } from '../../../core/host-mock';

let root = '';

afterEach(() => {
  closeDatabase();
  rmSync(root, { recursive: true, force: true });
});

const columns =
  'id, provider, name, project_ref, url, custom_domain, workspace_dir, last_state, created_at, updated_at';

function oldDatabase(table: string, migrations: string[], insert: string) {
  root = mkdtempSync(join(tmpdir(), 'delion-deploy-db-'));
  provideTestHostPorts({ paths: { userData: () => root } });
  const old = openDatabase([
    {
      id: 'deploy',
      schema: {
        tables: [table],
        migrations: Object.fromEntries(migrations.map((name) => [name, () => {}])),
      },
    },
  ]);
  old.prepare(insert).run();
  closeDatabase();
  return openDatabase([{ id: 'deploy', schema: deploySchema }]);
}

const siteColumns = (db: ReturnType<typeof openDatabase>) =>
  (db.prepare('PRAGMA table_info(deployed_sites)').all() as { name: string }[]).map(
    (column) => column.name,
  );

describe('deploySchema', () => {
  it('adds the pending domains column to a site table that predates it and keeps its rows', () => {
    const before = deploySchema.tables[0]!.replace('      pending_domains TEXT,\n', '');
    const upgraded = oldDatabase(
      before,
      [],
      `INSERT INTO deployed_sites (${columns}) VALUES ('s1', 'netlify', 'my-site', 'site-1', 'https://my-site.netlify.app', NULL, '/site', '{}', 'now', 'now')`,
    );

    expect(upgraded.prepare('SELECT id, pending_domains FROM deployed_sites').all()).toEqual([
      { id: 's1', pending_domains: null },
    ]);
    expect(siteColumns(upgraded)).not.toContain('pending_domain');
  });

  it('moves the one pending domain of the previous version into the list and drops the old columns', () => {
    const before = deploySchema.tables[0]!.replace(
      '      pending_domains TEXT,\n',
      '      pending_domain TEXT,\n      pending_state TEXT,\n',
    );
    const upgraded = oldDatabase(
      before,
      ['20261217-site-pending-domain', '20261217-site-pending-state'],
      `INSERT INTO deployed_sites (${columns}, pending_domain, pending_state) VALUES ('s1', 'edgeone-china', 'my-site', 'p-1', 'https://my-site.edgeone.cool', NULL, '/site', '{}', 'now', 'now', 'test1.example.test', 'certificate'), ('s2', 'vercel', 'other', 'prj_2', 'https://other.vercel.app', NULL, '/other', '{}', 'now', 'now', NULL, NULL)`,
    );

    const rows = upgraded
      .prepare('SELECT id, pending_domains FROM deployed_sites ORDER BY id')
      .all() as { id: string; pending_domains: string | null }[];
    expect(
      rows.map((row) => [row.id, row.pending_domains && JSON.parse(row.pending_domains)]),
    ).toEqual([
      ['s1', [{ domain: 'test1.example.test', state: 'certificate' }]],
      ['s2', null],
    ]);
    expect(siteColumns(upgraded)).not.toContain('pending_domain');
    expect(siteColumns(upgraded)).not.toContain('pending_state');
  });
});
