import { mkdir, mkdtemp, readdir, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPorts } from '../../../../src/core/ports';
import type {
  SiteDeployContext,
  SiteDeployOutcome,
  SiteDeployPlan,
} from '../../../../src/core/capabilities/site-deploy';
import {
  CREDENTIALS_NAMESPACE,
  DEFAULT_NAMESPACE,
  saveCredential,
} from '../../../../src/modules/deploy/main/credentials';
import { siteDeployer } from '../../../../src/modules/deploy/main/deploy';
import {
  findSite,
  listSites,
  setPendingDomain,
} from '../../../../src/modules/deploy/main/registry';
import { removeSite } from '../../../../src/modules/deploy/main/remove';
import { provideTestHostPorts } from '../../../core/host-mock';
import { fakePlatform, jsonBody, memoryDatabase, type Call } from './fake-platform';

const api = 'https://api.vercel.com';
const fakeToken = ['ghp', '_', 'FAKE0'.repeat(7), 'X'].join('');
const notFound = () =>
  new Response(JSON.stringify({ error: { code: 'not_found', message: 'Project not found' } }), {
    status: 404,
  });
let workspace: string;
let context: SiteDeployContext;

beforeEach(async () => {
  const db = memoryDatabase();
  provideTestHostPorts({ database: () => db });
  hostPorts().secrets.remove(CREDENTIALS_NAMESPACE);
  hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  await saveCredential({ provider: 'vercel', token: 'fake-vercel-token' }, async () => {});
  workspace = await realpath(await mkdtemp(join(tmpdir(), 'delion-deploy-')));
  await mkdir(join(workspace, 'dist'));
  await writeFile(join(workspace, 'dist/index.html'), '<h1>hi</h1>');
  await writeFile(join(workspace, 'dist/app.js'), `const key = "${fakeToken}";`);
  await writeFile(join(workspace, 'dist/.env'), 'SECRET=1');
  context = {
    sessionId: 'session-1',
    projectId: 'project-1',
    roots: [workspace],
    signal: new AbortController().signal,
    progress: vi.fn(),
  };
});

async function plan(input: Record<string, unknown>): Promise<SiteDeployPlan> {
  const prepared = await siteDeployer.prepare(
    { path: join(workspace, 'dist'), projectName: 'my-site', ...input } as never,
    context,
  );
  if ('outcome' in prepared) throw new Error(JSON.stringify(prepared.outcome));
  return prepared.plan;
}

async function outcome(input: Record<string, unknown>): Promise<SiteDeployOutcome> {
  const prepared = await siteDeployer.prepare(
    { path: join(workspace, 'dist'), projectName: 'my-site', ...input } as never,
    context,
  );
  if (!('outcome' in prepared)) throw new Error('expected an outcome');
  return prepared.outcome;
}

const bindingTip = (prepared: SiteDeployPlan) =>
  prepared.fields.some((field) => field.value.includes('可在平台绑定自定义域名'));

const deployCall = (calls: Call[]) =>
  calls.findLast(
    (call) => call.method === 'POST' && call.url.startsWith(`${api}/v13/deployments`),
  )!;

const ready = (alias: string[] = ['my-site.vercel.app']) => ({
  id: 'dpl_1',
  url: 'my-site-abc.vercel.app',
  readyState: 'READY',
  projectId: 'prj_1',
  alias,
});

describe('a new site', () => {
  it('shows what will be published, flags secrets and registers the site only after success', async () => {
    const platform = fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on(
        'POST',
        `${api}/v13/deployments`,
        ready(['my-site-team.vercel.app', 'my-site.vercel.app']),
      )
      .on('GET', `${api}/v9/projects/prj_1/domains?production=true&redirects=false`, {
        domains: [{ name: 'my-site.vercel.app', verified: true }],
      })
      .on('GET', `${api}/v9/projects/prj_1`, { id: 'prj_1', ssoProtection: null })
      .on('GET', 'https://my-site.vercel.app/', () => new Response('<h1>hi</h1>'));

    const prepared = await plan({ spa: true });

    expect(
      Object.fromEntries(prepared.fields.map((field) => [field.label, field.value])),
    ).toMatchObject({
      平台: 'Vercel',
      操作: '新建站点 my-site',
      目录: join(workspace, 'dist'),
      文件数: '3',
      单页应用: '未知路径返回 index.html',
      已忽略: '.env',
      疑似敏感内容: 'app.js（github-pat）',
      公开范围: expect.stringContaining('保存的是 Vercel 的正式地址'),
    });
    expect(
      prepared.fields.filter((field) => field.label === '提示').map((field) => field.value),
    ).toEqual([expect.stringContaining('Hobby'), expect.stringContaining('中国大陆')]);
    expect(JSON.stringify(prepared.fields)).not.toContain(fakeToken);
    expect(prepared.findings).toEqual([{ path: 'app.js', rule: 'github-pat' }]);
    expect(listSites()).toEqual([]);

    const result = await prepared.run(context);

    expect(result).toMatchObject({
      ok: true,
      provider: 'vercel',
      name: 'my-site',
      url: 'https://my-site.vercel.app',
      access: { kind: 'public', note: '已用未登录的方式打开过这个网址，任何人都能访问。' },
      deploymentUrl: 'https://my-site-abc.vercel.app',
      mode: 'created',
      fileCount: 3,
      ignored: ['.env'],
      sensitiveFindings: [{ path: 'app.js', rule: 'github-pat' }],
    });
    expect(platform.pending()).toEqual([]);
    const probe = platform.calls.find((call) => call.url === 'https://my-site.vercel.app/')!;
    expect(probe.headers.authorization).toBeUndefined();
    const files = (jsonBody(deployCall(platform.calls)).files as { file: string }[]).map(
      (entry) => entry.file,
    );
    expect(files).toEqual(['app.js', 'index.html', 'vercel.json']);
    expect(await readdir(join(workspace, 'dist'))).toEqual(['.env', 'app.js', 'index.html']);
    const [site] = listSites();
    expect(site).toMatchObject({
      provider: 'vercel',
      projectRef: 'prj_1',
      workspaceDir: join(workspace, 'dist'),
      sessionId: 'session-1',
      projectId: 'project-1',
      lastState: {
        fileCount: 3,
        spa: true,
        findings: [{ path: 'app.js', rule: 'github-pat' }],
        access: { kind: 'public', checked: true },
        deploymentUrl: 'https://my-site-abc.vercel.app',
      },
    });
  });

  it('refuses a name that already exists on the platform but is not registered here', async () => {
    fakePlatform().on('GET', `${api}/v9/projects/my-site`, { id: 'prj_other', name: 'my-site' });
    const result = await outcome({});
    expect(result).toMatchObject({
      ok: false,
      error: { provider: 'vercel', stage: 'validate', retryable: false },
    });
    expect(JSON.stringify(result)).toContain('本机没有它的发布记录');
    expect(JSON.stringify(result)).not.toContain('请传 siteId');
  });

  it('points at the registered site instead of the platform when the name is already registered here', async () => {
    fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, ready());
    await (await plan({})).run(context);
    const [site] = listSites();
    const fetch = vi.mocked(hostPorts().network.fetch);
    fetch.mockClear();

    const result = await outcome({});

    expect(result).toMatchObject({ ok: false, error: { stage: 'validate', retryable: false } });
    const text = JSON.stringify(result);
    expect(text).toContain(`siteId ${site!.id}`);
    expect(text).toContain('要更新它，请传这个 siteId');
    expect(text).not.toContain('本机没有');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('keeps the registry unchanged when the platform fails', async () => {
    fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, () => new Response('Service Unavailable', { status: 503 }))
      .on('POST', `${api}/v2/files`, () => new Response('Service Unavailable', { status: 503 }));
    const result = await (await plan({})).run(context);
    expect(result).toMatchObject({
      ok: false,
      error: { provider: 'vercel', stage: 'upload', status: 503, retryable: true },
    });
    expect(listSites()).toEqual([]);
  });

  it('asks for setup instead of a token when the platform is not configured', async () => {
    const result = await outcome({ provider: 'netlify' });
    expect(result).toMatchObject({
      ok: false,
      error: { code: 'NOT_CONFIGURED', retryable: false },
    });
    expect(JSON.stringify(result)).toContain('设置 › 网站发布');
  });

  it('rejects invalid names and html files before touching the network', async () => {
    const fetch = vi.mocked(hostPorts().network.fetch);
    fetch.mockClear();
    expect(await outcome({ projectName: 'My Site!' })).toMatchObject({
      ok: false,
      error: { stage: 'validate' },
    });
    expect(await outcome({ path: join(workspace, 'dist/index.html') })).toMatchObject({
      ok: false,
      error: { stage: 'validate' },
    });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('an update', () => {
  async function registered() {
    fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, ready());
    await (await plan({})).run(context);
    return listSites()[0]!;
  }

  it('overwrites the registered site without a name check and keeps its platform', async () => {
    const site = await registered();
    const platform = fakePlatform()
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, ready(['my-site.vercel.app', 'www.example.test']));

    const prepared = await plan({ siteId: site.id, projectName: 'ignored-name' });
    expect(prepared.fields.find((field) => field.label === '操作')?.value).toBe(
      '覆盖已登记的站点 my-site（https://my-site.vercel.app）',
    );
    expect(prepared.fields.find((field) => field.label === '公开范围')?.value).toMatch(
      /^上次发布后：这台电脑没能打开这个网址/,
    );
    const result = await prepared.run(context);

    expect(result).toMatchObject({
      ok: true,
      siteId: site.id,
      mode: 'updated',
      customDomain: 'https://www.example.test',
    });
    expect(jsonBody(deployCall(platform.calls))).toMatchObject({
      name: 'my-site',
      project: 'prj_1',
    });
    expect(listSites()).toHaveLength(1);
    expect(findSite(site.id)?.customDomain).toBe('www.example.test');
    expect(bindingTip(prepared)).toBe(true);
    expect(bindingTip(await plan({ siteId: site.id, projectName: 'ignored-name' }))).toBe(false);
  });

  it('does not suggest binding a domain while one is waiting for DNS', async () => {
    const site = await registered();
    setPendingDomain(site.id, 'www.example.test', 'pending');

    expect(bindingTip(await plan({ siteId: site.id, projectName: 'ignored-name' }))).toBe(false);
  });

  it('refuses to move a registered site to another platform', async () => {
    const site = await registered();
    const result = await outcome({ siteId: site.id, provider: 'netlify' });
    expect(JSON.stringify(result)).toContain('更新时不能换平台');
  });
});

describe('removeSite', () => {
  it('deletes on the platform first and keeps the record when that fails', async () => {
    fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, ready())
      .on(
        'DELETE',
        `${api}/v9/projects/prj_1`,
        () =>
          new Response(JSON.stringify({ error: { code: 'forbidden', message: 'No access' } }), {
            status: 403,
          }),
      )
      .on('DELETE', `${api}/v9/projects/prj_1`, notFound);
    await (await plan({})).run(context);
    const [site] = listSites();

    expect(await removeSite(site!.id)).toMatchObject({
      ok: false,
      error: { stage: 'remove', status: 403, message: 'No access' },
    });
    expect(findSite(site!.id)).not.toBeNull();
    expect(await removeSite(site!.id)).toMatchObject({ ok: true, remote: 'missing' });
    expect(findSite(site!.id)).toBeNull();
  });

  it('can forget a site locally and leave the platform project alone', async () => {
    fakePlatform()
      .on('GET', `${api}/v9/projects/my-site`, notFound)
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, ready());
    await (await plan({})).run(context);
    const [site] = listSites();
    const fetch = vi.mocked(hostPorts().network.fetch);
    fetch.mockClear();
    expect(await removeSite(site!.id, { localOnly: true })).toMatchObject({
      ok: true,
      remote: 'kept',
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(listSites()).toEqual([]);
  });
});
