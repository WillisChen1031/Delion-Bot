import { beforeEach, describe, expect, it } from 'vitest';
import { hostPorts } from '../../../../../src/core/ports';
import type { SiteProvider } from '../../../../../src/modules/deploy/contract';
import {
  CREDENTIALS_NAMESPACE,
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
import { fakePlatform, jsonBody, memoryDatabase, type Call } from '../fake-platform';

const cloudflare = 'https://api.cloudflare.com/client/v4';
const netlify = 'https://api.netlify.com/api/v1';
const vercel = 'https://api.vercel.com';
const edgeone = 'https://pages-api.edgeone.ai/v1';
const signal = new AbortController().signal;
const ok = (result: unknown) => ({ success: true, errors: [], result });
const unreachable = () => {
  throw new TypeError('fetch failed');
};

function site(provider: SiteProvider, projectRef: string) {
  return recordDeployment({
    provider,
    name: 'my-site',
    projectRef,
    url: 'https://my-site.example.app',
    customDomain: null,
    workspaceDir: '/workspace/site',
    projectId: null,
    sessionId: null,
    state: {
      status: 'ready',
      deployId: 'dpl_1',
      fileCount: 1,
      totalBytes: 10,
      ignored: [],
      findings: [],
      spa: false,
      deployedAt: '2026-12-16T00:00:00.000Z',
    },
  });
}

beforeEach(async () => {
  const db = memoryDatabase();
  provideTestHostPorts({ database: () => db });
  hostPorts().secrets.remove(CREDENTIALS_NAMESPACE);
  hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  const accept = async () => {};
  await saveCredential(
    { provider: 'cloudflare', apiToken: 'fake-cloudflare-token', accountId: 'acct-test' },
    accept,
  );
  await saveCredential({ provider: 'netlify', token: 'fake-netlify-token' }, accept);
  await saveCredential({ provider: 'vercel', token: 'fake-vercel-token' }, accept);
  await saveCredential(
    { provider: 'edgeone', token: 'fake-edgeone-token', area: 'overseas' },
    accept,
  );
});

describe('bindDomain', () => {
  it('binds a Cloudflare Worker to the deepest active zone and saves the domain once it opens', async () => {
    const worker = site('cloudflare', 'my-site');
    const platform = fakePlatform()
      .on(
        'GET',
        `${cloudflare}/zones?account.id=acct-test&per_page=50`,
        ok([
          { id: 'zone-root', name: 'example.test', status: 'active' },
          { id: 'zone-shop', name: 'shop.example.test', status: 'active' },
        ]),
      )
      .on('PUT', `${cloudflare}/accounts/acct-test/workers/domains`, ok({ id: 'd1' }))
      .on('GET', 'https://www.shop.example.test/', '<h1>hi</h1>');

    const result = await bindDomain(worker.id, 'www.shop.example.test', signal);

    expect(jsonBody(platform.calls[1]!)).toEqual({
      hostname: 'www.shop.example.test',
      service: 'my-site',
      zone_id: 'zone-shop',
    });
    expect(result).toMatchObject({ state: 'active', records: [] });
    expect(findSite(worker.id)?.customDomain).toBe('www.shop.example.test');
    expect((await visitorLink(findSite(worker.id)!, signal)).url).toBe(
      'https://www.shop.example.test',
    );
  });

  it('refuses a domain outside the Cloudflare account and names the missing zone permission', async () => {
    const worker = site('cloudflare', 'my-site');
    fakePlatform()
      .on('GET', /\/zones\?/, ok([{ id: 'zone-root', name: 'example.test', status: 'pending' }]))
      .on(
        'GET',
        /\/zones\?/,
        new Response(
          JSON.stringify({
            success: false,
            errors: [{ code: 10000, message: 'Authentication error' }],
          }),
          {
            status: 403,
          },
        ),
      );

    await expect(bindDomain(worker.id, 'blog.other.test', signal)).rejects.toThrow(
      /不在这个 Cloudflare 账号里/,
    );
    const denied = await bindDomain(worker.id, 'blog.example.test', signal).catch(
      (error: unknown) => error,
    );
    expect(denied).toBeInstanceOf(DeployError);
    expect((denied as DeployError).failure.message).toContain('区域 › 区域 › 读取');
  });

  it('gives the CNAME record for a Netlify site whose DNS is elsewhere and keeps it pending', async () => {
    const netlifySite = site('netlify', 'site-1');
    const platform = fakePlatform()
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: null })
      .on('PATCH', `${netlify}/sites/site-1`, { name: 'my-site' })
      .on('GET', `${netlify}/dns_zones`, [])
      .on('GET', 'https://blog.example.test/', unreachable);

    const result = await bindDomain(netlifySite.id, 'blog.example.test', signal);

    expect(jsonBody(platform.calls[1]!)).toEqual({ custom_domain: 'blog.example.test' });
    expect(platform.calls.some((call: Call) => call.url.endsWith('/dns'))).toBe(false);
    expect(result).toMatchObject({
      state: 'pending',
      records: [{ type: 'CNAME', name: 'blog.example.test', value: 'my-site.netlify.app' }],
    });
    expect(findSite(netlifySite.id)?.customDomain).toBeNull();
  });

  it('reuses a domain Vercel already has and returns the TXT proof plus the CNAME it recommends', async () => {
    const project = site('vercel', 'prj_1');
    fakePlatform()
      .on(
        'POST',
        `${vercel}/v10/projects/prj_1/domains`,
        new Response(
          JSON.stringify({ error: { code: 'domain_already_in_use', message: 'in use' } }),
          {
            status: 409,
          },
        ),
      )
      .on('GET', `${vercel}/v9/projects/prj_1/domains/blog.example.test`, {
        name: 'blog.example.test',
        apexName: 'example.test',
        verified: false,
        verification: [
          { type: 'TXT', domain: '_vercel.example.test', value: 'vc-domain-verify=1' },
        ],
      })
      .on('GET', /\/v6\/domains\/blog\.example\.test\/config/, {
        misconfigured: true,
        recommendedCNAME: [
          { rank: 2, value: 'old.vercel-dns.test.' },
          { rank: 1, value: 'abc.vercel-dns.test.' },
        ],
      });

    const result = await bindDomain(project.id, 'blog.example.test', signal);

    expect(result).toMatchObject({
      state: 'pending',
      records: [
        { type: 'TXT', name: '_vercel.example.test', value: 'vc-domain-verify=1' },
        { type: 'CNAME', name: 'blog.example.test', value: 'abc.vercel-dns.test.' },
      ],
    });
  });

  it('adds the domain to the EdgeOne project and returns the records EdgeOne asks for', async () => {
    const pages = site('edgeone', 'pages-1');
    const platform = fakePlatform()
      .on('POST', edgeone, {
        Code: 0,
        Data: { Response: { Domain: 'blog.example.test', Id: 'd1' } },
      })
      .on('POST', edgeone, {
        Code: 0,
        Data: {
          Response: {
            PagesDomains: [
              {
                Type: 'Custom',
                Domain: 'blog.example.test',
                Status: 'Verify',
                Cname: 'blog.example.test.eo.dnse1.test',
                OwnershipVerification: {
                  DnsVerification: { RecordType: 'TXT', Subdomain: '_eo', RecordValue: 'proof-1' },
                },
              },
            ],
          },
        },
      });

    const result = await bindDomain(pages.id, 'blog.example.test', signal);

    expect(platform.calls.map((call) => jsonBody(call).Action)).toEqual([
      'CreatePagesZoneCustomDomain',
      'DescribePagesZoneCustomDomains',
    ]);
    expect(jsonBody(platform.calls[0]!)).toMatchObject({
      ProjectId: 'pages-1',
      Domain: 'blog.example.test',
    });
    expect(result).toMatchObject({
      state: 'pending',
      records: [
        { type: 'TXT', name: '_eo', value: 'proof-1' },
        { type: 'CNAME', name: 'blog.example.test', value: 'blog.example.test.eo.dnse1.test' },
      ],
    });
  });
});

describe('domainOptions', () => {
  it('lists domains from every configured platform with how each would bind, and why a lookup failed', async () => {
    const netlifySite = site('netlify', 'site-1');
    fakePlatform()
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: null })
      .on('GET', `${netlify}/dns_zones`, [{ name: 'netlify-dns.test' }])
      .on(
        'GET',
        `${cloudflare}/zones?account.id=acct-test&per_page=50`,
        ok([
          { id: 'z1', name: 'cf-dns.test', status: 'active' },
          { id: 'z2', name: 'netlify-dns.test', status: 'active' },
        ]),
      )
      .on('GET', `${netlify}/dns_zones`, [{ name: 'netlify-dns.test' }])
      .on(
        'GET',
        `${vercel}/v5/domains?limit=100`,
        new Response(JSON.stringify({ error: { code: 'forbidden', message: 'Not authorized' } }), {
          status: 403,
        }),
      );

    const options = await domainOptions(netlifySite.id, signal);

    expect(options.bound).toEqual([]);
    expect(
      options.choices.map(({ domain, listedBy, binding }) => ({ domain, listedBy, binding })),
    ).toEqual([
      { domain: 'netlify-dns.test', listedBy: 'netlify', binding: 'auto' },
      { domain: 'cf-dns.test', listedBy: 'cloudflare', binding: 'manual' },
    ]);
    expect(options.lookupErrors.map((error) => error.provider)).toEqual(['vercel']);
  });
});

describe('domainStatus', () => {
  it('saves the first domain that opens and clears one the platform no longer has', async () => {
    const worker = site('cloudflare', 'my-site');
    fakePlatform()
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`,
        ok([{ hostname: 'www.example.test', enabled: true }]),
      )
      .on('GET', 'https://www.example.test/', '<h1>hi</h1>')
      .on('GET', `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`, ok([]));

    expect((await domainStatus(worker.id, signal))[0]).toMatchObject({ state: 'active' });
    expect(findSite(worker.id)?.customDomain).toBe('www.example.test');

    expect(await domainStatus(worker.id, signal)).toEqual([]);
    expect(findSite(worker.id)?.customDomain).toBeNull();
  });
});
