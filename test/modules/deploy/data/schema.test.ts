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

describe('deploySchema', () => {
  it('adds the pending domain columns to a site table that predates them and keeps its rows', () => {
    root = mkdtempSync(join(tmpdir(), 'delion-deploy-db-'));
    provideTestHostPorts({ paths: { userData: () => root } });
    const before = deploySchema.tables[0]!.replace(
      '      pending_domain TEXT,\n      pending_state TEXT,\n',
      '',
    );
    const old = openDatabase([{ id: 'deploy', schema: { tables: [before] } }]);
    old
      .prepare(
        `INSERT INTO deployed_sites (id, provider, name, project_ref, url, custom_domain, workspace_dir, last_state, created_at, updated_at) VALUES ('s1', 'netlify', 'my-site', 'site-1', 'https://my-site.netlify.app', NULL, '/site', '{}', 'now', 'now')`,
      )
      .run();
    closeDatabase();

    const upgraded = openDatabase([{ id: 'deploy', schema: deploySchema }]);

    expect(
      upgraded.prepare('SELECT id, pending_domain, pending_state FROM deployed_sites').all(),
    ).toEqual([{ id: 's1', pending_domain: null, pending_state: null }]);
  });
});
