import { createRequire } from 'node:module';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPorts } from '../../../../../src/core/ports';
import type { SiteProvider } from '../../../../../src/modules/deploy/contract';
import { adapterFor } from '../../../../../src/modules/deploy/main/adapters';
import {
  CREDENTIALS_NAMESPACE,
  credentialFor,
  DEFAULT_NAMESPACE,
  saveCredential,
} from '../../../../../src/modules/deploy/main/credentials';
import {
  bindDomain,
  domainOptions,
  domainStatus,
} from '../../../../../src/modules/deploy/main/domains';
import { DeployError } from '../../../../../src/modules/deploy/main/errors';
import { visitorLink } from '../../../../../src/modules/deploy/main/links';
import { findSite, recordDeployment } from '../../../../../src/modules/deploy/main/registry';
import { provideTestHostPorts } from '../../../../core/host-mock';
import { file, memoryDatabase } from '../fake-platform';

vi.mock('../../../../../src/modules/deploy/main/domains/dns', () => ({
  lookupName: async () => [],
}));

process.env.HARNESS_DNS_DELAY_MS = '150';
const require = createRequire(import.meta.url);
const fakes = require('../../../../../scripts/site-deploy-harness/fakes/index.cjs') as {
  route(request: Request, log?: (entry: unknown) => void): Promise<Response | null>;
  reset(): void;
};

const signal = new AbortController().signal;
const calls: { platform: string; method: string; path: string }[] = [];
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function publish(provider: SiteProvider, name: string) {
  const result = await adapterFor(provider).deploy(
    credentialFor(provider) as never,
    { name, files: [file('index.html', '<h1>hi</h1>')], spa: false, projectRef: null },
    { signal, progress: () => {}, pollMs: 1 },
  );
  return recordDeployment({
    provider,
    name: result.name,
    projectRef: result.projectRef,
    url: result.url,
    customDomain: result.customDomain,
    workspaceDir: '/workspace/site',
    projectId: null,
    sessionId: null,
    state: {
      status: 'ready',
      deployId: result.deployId,
      fileCount: 1,
      totalBytes: 11,
      ignored: [],
      findings: [],
      spa: false,
      deployedAt: '2026-12-16T00:00:00.000Z',
    },
  });
}

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error('expected a failure');
    },
    (error: unknown) => {
      if (!(error instanceof DeployError)) throw error;
      return error.failure;
    },
  );

beforeEach(async () => {
  fakes.reset();
  calls.length = 0;
  const db = memoryDatabase();
  provideTestHostPorts({
    database: () => db,
    network: {
      fetch: async (input: string, init?: RequestInit) => {
        const response = await fakes.route(new Request(String(input), init), (entry) =>
          calls.push(entry as never),
        );
        if (!response) throw new Error(`request outside the fakes: ${String(input)}`);
        return response;
      },
    },
  } as never);
  hostPorts().secrets.remove(CREDENTIALS_NAMESPACE);
  hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  const accept = async () => {};
  await saveCredential(
    { provider: 'cloudflare', apiToken: 'cf-harness-token', accountId: 'harness-account-9K' },
    accept,
  );
  await saveCredential({ provider: 'netlify', token: 'nf-harness-token' }, accept);
  await saveCredential({ provider: 'vercel', token: 'vc-harness-token' }, accept);
  await saveCredential(
    { provider: 'edgeone-china', token: 'ec-harness-token', area: 'global' },
    accept,
  );
});

describe('custom domains against the harness fakes', () => {
  it('Cloudflare lists its zones, binds an active one and refuses a pending one', async () => {
    const worker = await publish('cloudflare', 'harness-domains');
    const options = await domainOptions(worker.id, signal);
    expect(options.choices.find((choice) => choice.domain === 'cf.harness.test')?.binding).toBe(
      'auto',
    );
    expect(
      options.choices.find((choice) => choice.domain === 'waiting.harness.test')?.binding,
    ).toBe('unsupported');
    expect(options.choices.find((choice) => choice.domain === 'nf.harness.test')?.binding).toBe(
      'unsupported',
    );

    const bound = await bindDomain(
      worker.id,
      { apex: 'cf.harness.test', subdomain: 'www' },
      signal,
    );
    expect(bound).toMatchObject({ state: 'active', records: [] });
    expect((await visitorLink(findSite(worker.id)!, signal)).url).toBe(
      'https://www.cf.harness.test',
    );

    const pending = await failure(
      bindDomain(worker.id, { apex: 'waiting.harness.test', subdomain: 'www' }, signal),
    );
    expect(pending.message).toContain('还没生效');
    const taken = await failure(
      bindDomain(worker.id, { apex: 'cf.harness.test', subdomain: 'www' }, signal),
    );
    expect(taken.message).toContain('已经绑在这个网站上了');
    expect(
      calls.filter((call) => call.method === 'PUT' && call.path.endsWith('/domains')),
    ).toHaveLength(1);
  });

  it('Netlify gives a CNAME for outside DNS and turns active once the record resolves', async () => {
    const netlify = await publish('netlify', 'harness-domains');
    expect(netlify.url).toBe('https://harness-domains.netlify.app');
    const pending = await bindDomain(
      netlify.id,
      { apex: 'elsewhere.harness.test', subdomain: 'www' },
      signal,
    );
    expect(pending).toMatchObject({
      state: 'pending',
      records: [
        { type: 'CNAME', name: 'www.elsewhere.harness.test', value: 'harness-domains.netlify.app' },
      ],
    });
    expect(findSite(netlify.id)?.customDomain).toBeNull();
    await sleep(200);
    const [active] = await domainStatus(netlify.id, signal);
    expect(active?.state).toBe('active');
    expect(findSite(netlify.id)?.customDomain).toBe('www.elsewhere.harness.test');

    const zoned = await bindDomain(
      netlify.id,
      { apex: 'nf.harness.test', subdomain: 'blog' },
      signal,
    );
    expect(zoned).toMatchObject({ state: 'active', records: [] });
    expect(calls.some((call) => call.method === 'PUT' && call.path.endsWith('/dns'))).toBe(true);
  });

  it('Vercel binds a domain on Vercel DNS at once and gives the rank 1 CNAME otherwise', async () => {
    const project = await publish('vercel', 'harness-domains');
    expect(
      await bindDomain(project.id, { apex: 'vc.harness.test', subdomain: 'www' }, signal),
    ).toMatchObject({
      state: 'active',
      records: [],
    });
    const outside = await bindDomain(
      project.id,
      { apex: 'outside.harness.test', subdomain: 'www' },
      signal,
    );
    expect(outside.state).toBe('pending');
    expect(outside.records).toEqual([
      {
        type: 'CNAME',
        name: 'www.outside.harness.test',
        value: 'fake1d4fc829fe7.vercel-dns-017.com.',
      },
    ]);
    const claimed = await bindDomain(
      project.id,
      { apex: 'claimed.harness.test', subdomain: 'www' },
      signal,
    );
    expect(claimed.records.map((record) => record.type)).toEqual(['TXT', 'CNAME']);
    await sleep(200);
    const states = await domainStatus(project.id, signal);
    expect(states.map((binding) => [binding.domain, binding.state])).toEqual([
      ['www.vc.harness.test', 'active'],
      ['www.outside.harness.test', 'active'],
      ['www.claimed.harness.test', 'active'],
    ]);
  });

  it('EdgeOne 中国站 refuses a domain without ICP filing and verifies a filed one', async () => {
    const project = await publish('edgeone-china', 'harness-domains');
    const refused = await failure(
      bindDomain(project.id, { apex: 'plain.harness.test', subdomain: 'www' }, signal),
    );
    expect(refused.message).toContain('ICP filing');
    const pending = await bindDomain(
      project.id,
      { apex: 'beian.harness.test', subdomain: 'www' },
      signal,
    );
    expect(pending.state).toBe('pending');
    expect(pending.records.map((record) => [record.type, record.name])).toEqual([
      ['TXT', '_edgeonereclaim'],
      ['CNAME', 'www.beian.harness.test'],
    ]);
    await sleep(200);
    const [active] = await domainStatus(project.id, signal);
    expect(active).toMatchObject({ domain: 'www.beian.harness.test', state: 'active' });
    expect((await visitorLink(findSite(project.id)!, signal)).url).toBe(
      'https://www.beian.harness.test',
    );
  });
});
