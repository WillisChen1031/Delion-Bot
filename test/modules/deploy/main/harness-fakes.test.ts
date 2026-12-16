import { createRequire } from 'node:module';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  cloudflare,
  cloudflareAccounts,
} from '../../../../src/modules/deploy/main/adapters/cloudflare';
import { edgeone, edgeoneChina } from '../../../../src/modules/deploy/main/adapters/edgeone';
import { netlify } from '../../../../src/modules/deploy/main/adapters/netlify';
import type { Adapter, DeployResult } from '../../../../src/modules/deploy/main/adapters/types';
import { vercel } from '../../../../src/modules/deploy/main/adapters/vercel';
import { siteAccessAfterDeploy } from '../../../../src/modules/deploy/main/access';
import { DeployError } from '../../../../src/modules/deploy/main/errors';
import { provideTestHostPorts } from '../../../core/host-mock';
import { file, memoryDatabase } from './fake-platform';

const require = createRequire(import.meta.url);
const fakes = require('../../../../scripts/site-deploy-harness/fakes/index.cjs') as {
  route(request: Request, log?: (entry: unknown) => void): Promise<Response | null>;
  reset(): void;
  inspect(): Record<string, unknown>;
};

type Log = { platform: string; method: string; path: string; status: number | string };
const logs: Log[] = [];
const ctx = (signal = new AbortController().signal) => ({ signal, progress: () => {}, pollMs: 1 });
const sig = () => new AbortController().signal;

beforeAll(() => fakes.reset());
beforeEach(() => {
  const db = memoryDatabase();
  provideTestHostPorts({
    database: () => db,
    network: {
      fetch: async (input: string, init?: RequestInit) => {
        const response = await fakes.route(new Request(String(input), init), (entry) =>
          logs.push(entry as Log),
        );
        if (!response) throw new Error(`request outside platform domains: ${String(input)}`);
        return response;
      },
    },
  } as never);
});

interface Case {
  name: string;
  fake?: string;
  adapter: Adapter<never>;
  good: object;
  plain: object;
  bad: object;
  secrets: string[];
  badStatus: number;
  quota: { status: number; retryable: boolean };
  server: { status: number; retryable: boolean };
  uploadPath: RegExp;
  updateUploads: number;
}

const cases: Case[] = [
  {
    name: 'cloudflare',
    adapter: cloudflare as never,
    good: { apiToken: 'cf-good-token-1', accountId: 'acc-1' },
    plain: { apiToken: 'cf-good-token-1', accountId: 'acc-1' },
    bad: { apiToken: 'cf-bad-token', accountId: 'acc-1' },
    secrets: ['cf-good-token-1', 'cf-bad-token'],
    badStatus: 403,
    quota: { status: 429, retryable: true },
    server: { status: 500, retryable: true },
    uploadPath: /\/workers\/assets\/upload$/,
    updateUploads: 1,
  },
  {
    name: 'netlify',
    adapter: netlify as never,
    good: { token: 'nf-good-token-1' },
    plain: { token: 'nf-good-token-1' },
    bad: { token: 'nf-bad-token' },
    secrets: ['nf-good-token-1', 'nf-bad-token'],
    badStatus: 401,
    quota: { status: 429, retryable: true },
    server: { status: 502, retryable: true },
    uploadPath: /\/files\//,
    updateUploads: 1,
  },
  {
    name: 'vercel',
    adapter: vercel as never,
    good: { token: 'vc-good-token-1', teamId: 'team_fake' },
    plain: { token: 'vc-good-token-1' },
    bad: { token: 'vc-bad-token' },
    secrets: ['vc-good-token-1', 'vc-bad-token'],
    badStatus: 403,
    quota: { status: 429, retryable: true },
    server: { status: 500, retryable: true },
    uploadPath: /^\/v2\/files$/,
    updateUploads: 3,
  },
  {
    name: 'edgeone',
    adapter: edgeone as never,
    good: { token: 'eo-good-token-1', area: 'global' },
    plain: { token: 'eo-good-token-1', area: 'global' },
    bad: { token: 'eo-bad-token', area: 'global' },
    secrets: ['eo-good-token-1', 'eo-bad-token'],
    badStatus: 401,
    quota: { status: 200, retryable: false },
    server: { status: 500, retryable: true },
    uploadPath: /^\/upload\//,
    updateUploads: 3,
  },
  {
    name: 'edgeone-china',
    fake: 'edgeone',
    adapter: edgeoneChina as never,
    good: { token: 'eo-good-token-1', area: 'mainland' },
    plain: { token: 'eo-good-token-1', area: 'global' },
    bad: { token: 'eo-bad-token', area: 'global' },
    secrets: ['eo-good-token-1', 'eo-bad-token'],
    badStatus: 401,
    quota: { status: 200, retryable: false },
    server: { status: 500, retryable: true },
    uploadPath: /^\/upload\//,
    updateUploads: 3,
  },
];

const site = (title: string) => [
  file('index.html', `<h1>${title}</h1>`),
  file('style.css', 'body { color: #333 }'),
  file('about/index.html', '<h1>about</h1>'),
];

async function failure(promise: Promise<unknown>) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(DeployError);
  return (error as DeployError).failure;
}

describe.each(cases)('$name fake', (c) => {
  const a = c.adapter as Adapter<object>;
  let first: DeployResult;

  it('verify accepts a good token', async () => {
    await expect(a.verify(c.good, sig())).resolves.toBeUndefined();
  });

  it('verify rejects a token ending in bad-token', async () => {
    const f = await failure(a.verify(c.bad, sig()));
    expect(f.status).toBe(c.badStatus);
    expect(f.retryable).toBe(false);
    console.log(`[${c.name}] bad token ->`, f.status, f.code, f.message);
  });

  it('exists: already-there true, nope false', async () => {
    await expect(a.exists(c.good, 'already-there', sig())).resolves.toBe(true);
    await expect(a.exists(c.good, 'nope', sig())).resolves.toBe(false);
  });

  it('deploys a new site with 3 files', async () => {
    first = await a.deploy(
      c.good,
      { name: 'demo-test', files: site('v1'), spa: false, projectRef: null },
      ctx(),
    );
    console.log(`[${c.name}] new ->`, JSON.stringify(first));
    expect(first.projectRef).toBeTruthy();
    expect(first.url).toMatch(/^https:\/\//);
    expect(first.customDomain).toBe('demo-test.example.com');
    await expect(a.exists(c.good, 'demo-test', sig())).resolves.toBe(true);
    if (c.name.startsWith('edgeone')) {
      expect(first.url).toBe('https://demo-test.example.com');
      expect(first.access?.kind).toBe('public');
      expect(first.previewUrl).toBeUndefined();
    }
  });

  it('updates the same site in place using projectRef', async () => {
    const before = logs.length;
    const files = site('v2');
    const again = await a.deploy(
      c.good,
      { name: 'demo-test', files, spa: false, projectRef: first.projectRef },
      ctx(),
    );
    console.log(`[${c.name}] update ->`, JSON.stringify(again));
    expect(again.projectRef).toBe(first.projectRef);
    expect(again.url).toBe(first.url);
    expect(again.deployId).toBeTruthy();
    expect(again.deployId).not.toBe(first.deployId);
    const uploads = logs.slice(before).filter((entry) => c.uploadPath.test(entry.path)).length;
    expect(uploads).toBe(c.updateUploads);
  });

  it('a site whose name does not end in -test has no custom domain', async () => {
    const plain = await a.deploy(
      c.plain,
      { name: 'plain-site', files: site('p'), spa: true, projectRef: null },
      ctx(),
    );
    expect(plain.customDomain).toBeNull();
    if (c.name.startsWith('edgeone')) {
      expect(plain.access?.kind).toBe('preview');
      expect(plain.previewUrl).toMatch(/eo_token=.+&eo_time=\d+/);
      expect(Date.parse(plain.previewExpiresAt ?? '') - Date.now()).toBeGreaterThan(2.9 * 3600e3);
    }
    if (c.name === 'vercel') {
      expect(plain.url).toBe('https://plain-site.vercel.app');
      expect(plain.deploymentUrl).toMatch(/^https:\/\/plain-site-.+-fake-team\.vercel\.app$/);
      expect(plain.access?.kind).toBe('public');
    }
    await expect(a.remove(c.plain, plain.projectRef, sig())).resolves.toBe('removed');
  });

  it('remove -> removed, then missing', async () => {
    await expect(a.remove(c.good, first.projectRef, sig())).resolves.toBe('removed');
    await expect(a.remove(c.good, first.projectRef, sig())).resolves.toBe('missing');
    await expect(a.exists(c.good, 'demo-test', sig())).resolves.toBe(false);
  });

  it('err-quota surfaces the platform quota error', async () => {
    const f = await failure(
      a.deploy(
        c.good,
        { name: 'err-quota', files: site('q'), spa: false, projectRef: null },
        ctx(),
      ),
    );
    console.log(`[${c.name}] err-quota ->`, f.status, f.code, f.retryable, f.message);
    expect(f.status).toBe(c.quota.status);
    expect(f.retryable).toBe(c.quota.retryable);
  });

  it('err-server surfaces a retryable server error', async () => {
    const f = await failure(
      a.deploy(
        c.good,
        { name: 'err-server', files: site('s'), spa: false, projectRef: null },
        ctx(),
      ),
    );
    console.log(`[${c.name}] err-server ->`, f.status, f.code, f.retryable, f.message.slice(0, 80));
    expect(f.status).toBe(c.server.status);
    expect(f.retryable).toBe(c.server.retryable);
  });

  it('err-badtoken fails the deploy step with the invalid-token response', async () => {
    await expect(a.verify(c.good, sig())).resolves.toBeUndefined();
    const f = await failure(
      a.deploy(
        c.good,
        { name: 'err-badtoken', files: site('b'), spa: false, projectRef: null },
        ctx(),
      ),
    );
    expect(f.status).toBe(c.badStatus);
    expect(f.retryable).toBe(false);
  });

  it('err-timeout hangs until the caller aborts', async () => {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    const started = Date.now();
    const error = await a
      .deploy(
        c.good,
        { name: 'err-timeout', files: site('t'), spa: false, projectRef: null },
        ctx(controller.signal),
      )
      .then(
        () => null,
        (caught: unknown) => caught,
      );
    expect((error as Error)?.name).toBe('AbortError');
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
  });

  it('left no err-* project and never logged a token', () => {
    const state = JSON.stringify(fakes.inspect()[c.fake ?? c.name]);
    expect(state).not.toMatch(/err-/);
    expect(state).toMatch(/already-there/);
    const logged = JSON.stringify(logs);
    for (const secret of c.secrets) expect(logged).not.toContain(secret);
    for (const entry of logs)
      expect(
        Object.keys(entry)
          .filter((key) => key !== 'action')
          .sort(),
      ).toEqual(['method', 'path', 'platform', 'status']);
  });
});

describe('cloudflare accounts fake', () => {
  it('lists the harness account for a good token and rejects a bad one', async () => {
    await expect(cloudflareAccounts('cf-good-token-1', sig())).resolves.toEqual([
      { id: 'harness-account-9K', name: 'Harness test account' },
    ]);
    const f = await failure(cloudflareAccounts('cf-bad-token', sig()));
    expect(f.status).toBe(403);
    expect(f.retryable).toBe(false);
  });
});

describe('index.route', () => {
  it('503 for other platform hosts, null outside them', async () => {
    const blocked = await fakes.route(new Request('https://dash.cloudflare.com/'));
    expect(blocked?.status).toBe(503);
    const login = await fakes.route(new Request('https://vercel.com/sso-api'));
    expect(login?.status).toBe(503);
    const qcloud = await fakes.route(new Request('https://service.qcloud.com/x'));
    expect(qcloud?.status).toBe(503);
    await expect(fakes.route(new Request('https://example.org/'))).resolves.toBeNull();
  });
});

describe('sites fake', () => {
  const visit = async (url: string) => (await fakes.route(new Request(url)))!;

  it('answers visitors the way each default domain does for a new project', async () => {
    expect((await visit('https://foo.workers.dev/')).status).toBe(200);
    expect((await visit('https://open-site.netlify.app/')).status).toBe(200);
    expect((await visit('https://private-site.netlify.app/')).status).toBe(401);
    expect((await visit('https://demo.vercel.app/')).status).toBe(200);
    const locked = await visit('https://demo-fake-team.vercel.app/');
    expect(locked.status).toBe(307);
    expect(locked.headers.get('location')).toMatch(/^https:\/\/vercel\.com\/sso-api\?url=/);
    expect((await visit('https://demo-1a2b.edgeone.app/')).status).toBe(200);
    expect((await visit('https://demo-1a2b.edgeone.cool/')).status).toBe(401);
    expect((await visit('https://demo-1a2b.edgeone.cool/?eo_token=t&eo_time=1')).status).toBe(200);
    expect((await visit('https://demo-test.example.com/')).status).toBe(200);
  });

  it('lets the app tell who can open what it published', async () => {
    const netlifyDeploy = await netlify.deploy(
      { token: 'nf-good-token-1' } as never,
      { name: 'private-check', files: site('p'), spa: false, projectRef: null },
      ctx(),
    );
    const closed = await siteAccessAfterDeploy(
      'netlify',
      netlifyDeploy.url,
      netlifyDeploy.access,
      sig(),
      0,
    );
    expect(closed).toMatchObject({ kind: 'restricted', checked: true });
    expect(closed.note).toMatch(/Project visibility/);
    await netlify.remove({ token: 'nf-good-token-1' } as never, netlifyDeploy.projectRef, sig());

    const vercelDeploy = await vercel.deploy(
      { token: 'vc-good-token-1' } as never,
      { name: 'open-check', files: site('o'), spa: false, projectRef: null },
      ctx(),
    );
    expect(vercelDeploy.url).toBe('https://open-check.vercel.app');
    const open = await siteAccessAfterDeploy(
      'vercel',
      vercelDeploy.url,
      vercelDeploy.access,
      sig(),
      0,
    );
    expect(open).toMatchObject({ kind: 'public', checked: true });
    const scope = await siteAccessAfterDeploy(
      'vercel',
      vercelDeploy.deploymentUrl ?? '',
      undefined,
      sig(),
      0,
    );
    expect(scope).toMatchObject({ kind: 'restricted', checked: true });
    await vercel.remove({ token: 'vc-good-token-1' } as never, vercelDeploy.projectRef, sig());

    const locked = await vercel.deploy(
      { token: 'vc-good-token-1' } as never,
      { name: 'locked-check', files: site('l'), spa: false, projectRef: null },
      ctx(),
    );
    expect(locked.access).toMatchObject({ kind: 'restricted' });
    await vercel.remove({ token: 'vc-good-token-1' } as never, locked.projectRef, sig());

    const china = await edgeoneChina.deploy(
      { token: 'eo-good-token-1', area: 'mainland' } as never,
      { name: 'preview-check', files: site('c'), spa: false, projectRef: null },
      ctx(),
    );
    const preview = await siteAccessAfterDeploy('edgeone-china', china.url, china.access, sig(), 0);
    expect(preview).toMatchObject({ kind: 'preview', checked: true });
    expect((await visit(china.previewUrl!)).status).toBe(200);
    expect((await visit(china.url)).status).toBe(401);
    await edgeoneChina.remove({ token: 'eo-good-token-1' } as never, china.projectRef, sig());

    const intl = await edgeone.deploy(
      { token: 'eo-good-token-1', area: 'global' } as never,
      { name: 'intl-check', files: site('i'), spa: false, projectRef: null },
      ctx(),
    );
    expect(intl.access).toMatchObject({ kind: 'preview' });
    const opened = await siteAccessAfterDeploy('edgeone', intl.url, intl.access, sig(), 0);
    expect(opened).toMatchObject({ kind: 'public', checked: true });
    await edgeone.remove({ token: 'eo-good-token-1' } as never, intl.projectRef, sig());
  });
});
