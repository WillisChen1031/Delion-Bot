import Database from 'better-sqlite3';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { isPackaged: false } }));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../../src/core/capabilities/skills', () => ({
  builtinSkillsDirectory: () => '/tmp/skills',
  ensureBuiltinSkills: () => {},
  effectiveDisabledSkills: () => new Set<string>(),
  globalSkillDirectories: () => [],
  listGlobalSkills: () => [],
  readDisabledSkillPaths: () => new Set<string>(),
}));
vi.mock('../../../src/core/capabilities/mcp', () => ({ mcpToolDefinitions: async () => [] }));

import { hostPorts, type Approval } from '../../../src/core/ports';
import { tempRoot } from '../host';
import { installCoreSchema, provideTestHostPorts } from '../host-mock';
import { agentEnvironment } from '../../../src/core/agent/environment';
import { permissionGates } from '../../../src/core/agent/sandbox/permission-gates';
import {
  chatSessionDirectory,
  insertSession,
  writePermissionMode,
} from '../../../src/core/agent/session/store';
import {
  registerSiteDeployer,
  SITE_DEPLOY_DESCRIPTION,
  SITE_DEPLOY_TOOL,
  type SiteDeployPlan,
} from '../../../src/core/capabilities/site-deploy';

const root = tempRoot('delion-site-deploy-tool-');
const db = new Database(':memory:');
const approve = vi.fn(async (): Promise<Approval> => ({ approved: true }));
const run = vi.fn<SiteDeployPlan['run']>(async () => ({ ok: true, siteId: 'site-1' }) as never);
const findings = vi.fn((): SiteDeployPlan['findings'] => []);
installCoreSchema(db);
db.exec(`
  CREATE TABLE workspace_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE workspace_entries (id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL,
    kind TEXT NOT NULL, local_path TEXT, remote_id TEXT, updated_at TEXT NOT NULL);
`);
provideTestHostPorts({
  database: () => db,
  paths: {
    userData: () => join(root, 'user'),
    storage: () => join(root, 'storage'),
    home: () => join(root, 'home'),
    temp: () => join(root, 'temp'),
  },
  desktop: { ...hostPorts().desktop, approve },
});

type Mode = 'plan' | 'approval' | 'auto-approval' | 'full';
async function tools(mode: Mode) {
  const id = insertSession(null);
  writePermissionMode(id, mode);
  const cwd = chatSessionDirectory(id);
  const { customTools } = await agentEnvironment().sessionOptions(null, cwd, { sessionId: id });
  const tool = customTools.find((entry) => entry.name === SITE_DEPLOY_TOOL);
  return {
    tool,
    call: (input: object) =>
      tool!.execute('call', input, undefined, undefined, { cwd } as never) as Promise<{
        content: { type: string; text: string }[];
        isError?: boolean;
      }>,
  };
}

beforeAll(() => {
  registerSiteDeployer({
    async prepare() {
      return {
        plan: { fields: [{ label: '平台', value: 'Netlify' }], findings: findings(), run },
      };
    },
  });
});
afterEach(() => {
  approve.mockClear();
  approve.mockResolvedValue({ approved: true });
  run.mockClear();
  findings.mockReturnValue([]);
});
afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it('gates publishing as a restricted write in every mode', () => {
  expect(permissionGates.siteDeploy).toEqual({
    plan: 'deny',
    approval: 'ask',
    'auto-approval': 'ask',
    full: 'never',
  });
  expect(permissionGates.reviewTool(SITE_DEPLOY_TOOL)).toBe('deny');
});

it('tells the model the site is public and new or update is the user’s choice', () => {
  expect(SITE_DEPLOY_DESCRIPTION).toMatch(/public/i);
  expect(SITE_DEPLOY_DESCRIPTION).toMatch(/siteId/);
});

describe('site_deploy', () => {
  it('is not offered in plan mode', async () => {
    expect((await tools('plan')).tool).toBeUndefined();
  });

  it.each(['approval', 'auto-approval'] as const)(
    'asks before publishing in %s mode and stops when declined',
    async (mode) => {
      const { call } = await tools(mode);
      await call({ path: '/tmp/site', projectName: 'my-site' });
      expect(approve).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'tool',
          title: '公开发布网站',
          fields: [{ label: '平台', value: 'Netlify' }],
        }),
      );
      expect(run).toHaveBeenCalledOnce();

      approve.mockResolvedValueOnce({ approved: false, reason: 'rejected' });
      const declined = await call({ path: '/tmp/site', projectName: 'my-site' });
      expect(declined.isError).toBe(true);
      expect(declined.content[0]!.text).toContain('declined it on the confirmation card');
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it('publishes without a prompt in full mode unless the scan found something', async () => {
    const { call } = await tools('full');
    await call({ path: '/tmp/site', projectName: 'my-site' });
    expect(approve).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();

    findings.mockReturnValue([{ path: '.env', rule: 'env-file' }]);
    await call({ path: '/tmp/site', projectName: 'my-site' });
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({ title: '公开发布网站（含疑似敏感内容）' }),
    );
  });
});
