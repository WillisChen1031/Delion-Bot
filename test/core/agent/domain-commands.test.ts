import Database from 'better-sqlite3';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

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
vi.mock('../../../src/modules/document/main/mineru', async () => {
  const { copyFile, mkdir } = await import('node:fs/promises');
  const { join } = await import('node:path');
  return {
    DOCUMENT_SKILL: 'document-reading',
    documentToken: () => 'token',
    parseDocument: async (_token: string, input: string, output: string) => {
      await mkdir(output);
      await copyFile(input, join(output, 'content.md'));
      return { content: join(output, 'content.md'), characters: 17, images: [] };
    },
  };
});
vi.mock('../../../src/core/capabilities/public-web-fetch', () => ({
  fetchPublicWebPage: (...args: Parameters<typeof fetch>) => fetch(...args),
}));

import { hostPorts, type Approval } from '../../../src/core/ports';
import { tempRoot } from '../host';
import { installCoreSchema, provideTestHostPorts } from '../host-mock';
import { agentEnvironment } from '../../../src/core/agent/environment';
import {
  chatSessionDirectory,
  insertSession,
  writePermissionMode,
} from '../../../src/core/agent/session/store';
import { registerCommandDomain } from '../../../src/core/capabilities/commands';
import { tool } from '../../../src/core/capabilities/domain-tools';
import { z } from 'zod';
import { permissionGates } from '../../../src/core/agent/sandbox/permission-gates';
import {
  registerDocumentReader,
  documentJobsDirectory,
  type PreparedDocument,
} from '../../../src/core/capabilities/documents';
import { registerResourceResolver } from '../../../src/core/capabilities/resources';
import { documentDomain } from '../../../src/modules/document/main/reader-agent';
import { prepareDocumentFile } from '../../../src/modules/document/main/resource-job';
import { workspaceDomain } from '../../../src/modules/workspace/main/agent';
import {
  resourceDomain,
  workspaceResourceResolver,
} from '../../../src/modules/workspace/main/read-resource';

const root = tempRoot('delion-domain-permissions-');
const helper = resolve(
  '.build',
  'scopedfs',
  process.platform === 'win32' ? 'scopedfs.exe' : 'scopedfs',
);
const canUseSandbox = existsSync(helper);
const db = new Database(':memory:');
const approve = vi.fn(async (): Promise<Approval> => ({ approved: true }));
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
const session = async (mode: 'plan' | 'approval' | 'auto-approval' | 'full') => {
  const id = insertSession(null);
  writePermissionMode(id, mode);
  const cwd = chatSessionDirectory(id);
  const { customTools } = await agentEnvironment().sessionOptions(null, cwd, { sessionId: id });
  const call = (name: string, input: object) =>
    customTools
      .find((tool) => tool.name === name)!
      .execute('call', input, undefined, undefined, { cwd } as never);
  const command = (name: string, input: object = {}) => call('delion', { command: name, input });
  return { id, cwd, call, command };
};
const json = (result: { content: { type: string; text?: string }[] }) =>
  JSON.parse(
    result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join(''),
  );

beforeAll(() => {
  for (const domain of [documentDomain, workspaceDomain, resourceDomain])
    registerCommandDomain(domain);
  registerResourceResolver('workspace', workspaceResourceResolver);
  registerDocumentReader({
    skill: 'document-reading',
    dependency: () => ({ status: 'ready' }),
    verify: async () => {},
    prepare: prepareDocumentFile,
  });
});
afterEach(() => {
  approve.mockClear();
  approve.mockResolvedValue({ approved: true });
  vi.unstubAllGlobals();
});
afterAll(() => {
  db.close();
  rmSync(root, { recursive: true, force: true });
});

it.skipIf(!canUseSandbox).each(['approval', 'auto-approval'] as const)(
  '文档任务可解析、读取和清理：%s',
  async (mode) => {
    const owner = await session(mode);
    const other = await session(mode);
    const source = join(owner.cwd, 'document.pdf');
    writeFileSync(source, 'document contents');
    const job = json(
      await owner.command('prepare_document', { ref: { type: 'workspace', id: source } }),
    ) as PreparedDocument;
    expect(dirname(dirname(dirname(job.content)))).toBe(documentJobsDirectory(owner.id));
    expect(await owner.call('read', { path: job.content })).toMatchObject({
      structuredContent: { output: 'document contents' },
    });
    expect(
      await owner.call('grep', { path: job.content, pattern: 'document contents' }),
    ).toMatchObject({ content: [{ text: expect.stringContaining('document contents') }] });
    expect(await other.call('read', { path: job.content })).toMatchObject({ isError: true });
    await expect(
      other.command('prepare_document', { ref: { type: 'workspace', id: source } }),
    ).rejects.toThrow('protected');
    await expect(
      other.command('read_resource', { ref: { type: 'workspace', id: source } }),
    ).rejects.toThrow('protected');
    await other.command('release_document', { jobId: job.jobId });
    expect(existsSync(job.content)).toBe(true);
    await owner.command('release_document', { jobId: job.jobId });
    expect(existsSync(dirname(dirname(job.content)))).toBe(false);
    expect(readFileSync(source, 'utf8')).toBe('document contents');
  },
);

it.skipIf(!canUseSandbox).each(['approval', 'auto-approval'] as const)(
  '项目管理和文件导入按模式决定审批，资源读取遵循文件权限：%s',
  async (mode) => {
    const owner = await session(mode);
    const original = join(owner.cwd, 'source.txt');
    writeFileSync(original, 'imported text');
    const project = json(
      await owner.command('create_entry', {
        parentId: null,
        kind: 'project',
        name: `Project ${mode}`,
      }),
    );
    const imported = json(
      await owner.command('copy_file_to_project', {
        source: { type: 'workspace', id: original },
        parentId: project.entry.id,
      }),
    );
    expect(json(await owner.command('read_resource', { ref: imported.ref }))).toMatchObject({
      text: 'imported text',
    });
    expect(await owner.call('read', { path: imported.entry.path })).toMatchObject({
      structuredContent: { output: 'imported text' },
    });
    const renamed = json(
      await owner.command('update_entry', { id: project.entry.id, name: `Renamed ${mode}` }),
    );
    expect(renamed.entry.name).toBe(`Renamed ${mode}`);
    const credential = join(owner.cwd, '.env');
    writeFileSync(credential, 'secret');
    await expect(
      owner.command('read_resource', { ref: { type: 'workspace', id: credential } }),
    ).rejects.toThrow('protected');
    await expect(
      owner.command('prepare_document', { ref: { type: 'workspace', id: credential } }),
    ).rejects.toThrow('protected');
    await expect(
      owner.command('copy_file_to_project', {
        source: { type: 'workspace', id: credential },
        parentId: project.entry.id,
      }),
    ).rejects.toThrow('protected');
    await owner.command('remove_entry', { id: project.entry.id });
    expect(
      db.prepare('SELECT id FROM workspace_entries WHERE id=?').get(project.entry.id),
    ).toBeUndefined();
    expect(existsSync(renamed.entry.path)).toBe(true);
    if (mode === 'approval') expect(approve).toHaveBeenCalled();
    else expect(approve).not.toHaveBeenCalled();
  },
);

it.skipIf(!canUseSandbox)('拒绝应用操作的审批后不创建项目，计划模式保留只读资源查询', async () => {
  const owner = await session('approval');
  approve.mockResolvedValue({ approved: false, reason: 'rejected' });
  const result = await owner.command('create_entry', {
    parentId: null,
    kind: 'project',
    name: 'denied',
  });
  expect(result).toMatchObject({ isError: true });
  expect(db.prepare('SELECT id FROM workspace_entries WHERE name=?').get('denied')).toBeUndefined();
  const planner = await session('plan');
  const note = join(planner.cwd, 'note.md');
  writeFileSync(note, 'planning reference');
  expect(
    json(await planner.command('read_resource', { ref: { type: 'workspace', id: note } })),
  ).toMatchObject({ text: 'planning reference' });
  expect(
    await planner.command('prepare_document', { ref: { type: 'workspace', id: note } }),
  ).toMatchObject({ isError: true });
});

it('新注册的命令按作用决定 help 可见性和执行审批', async () => {
  const execute = vi.fn(() => 'done');
  registerCommandDomain({
    name: 'test',
    description: 'Test commands',
    commands: {
      new_write: { ...workspaceDomain.commands.create_entry, execute },
    },
  });
  const plan = await session('plan');
  expect(json(await plan.command('help', { command: 'new_write' }))).toEqual([]);
  expect(await plan.command('new_write')).toMatchObject({ isError: true });
  expect(approve).not.toHaveBeenCalled();
  const automatic = await session('auto-approval');
  expect(json(await automatic.command('help', { command: 'new_write' }))).toMatchObject([
    { name: 'new_write' },
  ]);
  expect(json(await automatic.command('new_write'))).toBe('done');
  expect(approve).not.toHaveBeenCalled();
  const asker = await session('approval');
  approve.mockResolvedValueOnce({ approved: false, reason: 'rejected' });
  expect(await asker.command('new_write')).toMatchObject({ isError: true });
  expect(execute).toHaveBeenCalledOnce();
  expect(json(await asker.command('new_write'))).toBe('done');
  expect(execute).toHaveBeenCalledTimes(2);
});

it('受限写命令在自动批准模式也询问，并展示命令自己的确认内容', async () => {
  expect(
    (['plan', 'approval', 'auto-approval', 'full'] as const).map((mode) =>
      permissionGates.domainCommand(mode, 'restrictedWrite'),
    ),
  ).toEqual(['deny', 'ask', 'ask', 'never']);
  const execute = vi.fn(({ id }: { id: string }) => `removed ${id}`);
  registerCommandDomain({
    name: 'confirm-test',
    description: 'Commands that confirm',
    commands: {
      remove_thing: tool(
        'restrictedWrite',
        'Remove a thing',
        z.object({ id: z.string() }),
        execute,
        ({ id }) => ({
          title: '删除东西',
          fields: [{ label: '东西', value: id }],
        }),
      ),
    },
  });
  const card = { kind: 'tool', title: '删除东西', fields: [{ label: '东西', value: 'one' }] };

  const plan = await session('plan');
  expect(json(await plan.command('help', { command: 'remove_thing' }))).toEqual([]);
  expect(await plan.command('remove_thing', { id: 'one' })).toMatchObject({ isError: true });
  expect(approve).not.toHaveBeenCalled();

  for (const mode of ['approval', 'auto-approval'] as const) {
    approve.mockClear();
    execute.mockClear();
    const owner = await session(mode);
    approve.mockResolvedValueOnce({ approved: false, reason: 'rejected' });
    expect(await owner.command('remove_thing', { id: 'one' })).toMatchObject({
      isError: true,
      content: [{ text: expect.stringContaining('do not call it again unless the user asks') }],
    });
    expect(execute).not.toHaveBeenCalled();
    expect(json(await owner.command('remove_thing', { id: 'one' }))).toBe('removed one');
    expect(execute).toHaveBeenCalledOnce();
    expect(approve).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenNthCalledWith(1, expect.objectContaining(card));
    expect(approve).toHaveBeenNthCalledWith(2, expect.objectContaining(card));
    expect(approve).not.toHaveBeenCalledWith(expect.objectContaining({ grant: expect.anything() }));
  }

  approve.mockClear();
  execute.mockClear();
  const full = await session('full');
  expect(json(await full.command('remove_thing', { id: 'two' }))).toBe('removed two');
  expect(approve).not.toHaveBeenCalled();
});

it.each(['plan', 'approval', 'auto-approval'] as const)(
  'web_fetch PDF 使用会话任务目录并允许清理：%s',
  async (mode) => {
    const owner = await session(mode);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('%PDF-1.7\n', { headers: { 'content-type': 'application/pdf' } }),
      ),
    );
    const page = json(await owner.call('web_fetch', { url: 'https://example.com/report.pdf' }));
    expect(readFileSync(page.document.content, 'utf8')).toBe('%PDF-1.7\n');
    expect(dirname(dirname(dirname(page.document.content)))).toBe(documentJobsDirectory(owner.id));
    const approvals = approve.mock.calls.length;
    await owner.command('release_document', { jobId: page.document.jobId });
    expect(approve.mock.calls).toHaveLength(approvals);
    expect(existsSync(dirname(dirname(page.document.content)))).toBe(false);
  },
);
