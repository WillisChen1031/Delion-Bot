import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPorts } from '../../../../../src/core/ports';
import {
  checkSummary,
  composeDomain,
  noConflicts,
  takesOtherApex,
  type SiteProvider,
} from '../../../../../src/modules/deploy/contract';
import {
  CREDENTIALS_NAMESPACE,
  DEFAULT_NAMESPACE,
  saveCertificateKey,
  saveCredential,
} from '../../../../../src/modules/deploy/main/credentials';
import {
  bindDomain,
  checkDomain,
  dnsPlan,
  domainOptions,
  domainStatus,
  pendingDomains,
  takenDomains,
} from '../../../../../src/modules/deploy/main/domains';
import {
  lookupAddresses,
  lookupName,
  type Answer,
} from '../../../../../src/modules/deploy/main/domains/dns';
import { DeployError } from '../../../../../src/modules/deploy/main/errors';
import { visitorLink } from '../../../../../src/modules/deploy/main/links';
import {
  findSite,
  recordDeployment,
  setPendingDomain,
} from '../../../../../src/modules/deploy/main/registry';
import { provideTestHostPorts } from '../../../../core/host-mock';
import { fakePlatform, jsonBody, memoryDatabase, type Call } from '../fake-platform';

vi.mock('../../../../../src/modules/deploy/main/domains/dns', () => ({
  lookupName: vi.fn(),
  lookupAddresses: vi.fn(),
}));

const cloudflare = 'https://api.cloudflare.com/client/v4';
const netlify = 'https://api.netlify.com/api/v1';
const vercel = 'https://api.vercel.com';
const edgeone = 'https://pages-api.edgeone.ai/v1';
const signal = new AbortController().signal;
const ok = (result: unknown) => ({ success: true, errors: [], result });
const unreachable = () => {
  throw new TypeError('fetch failed');
};

function site(provider: SiteProvider, projectRef: string, customDomain: string | null = null) {
  return recordDeployment({
    provider,
    name: 'my-site',
    projectRef,
    url: 'https://my-site.example.app',
    customDomain,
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

function answers(byName: Record<string, Answer[]> = {}, addresses: Record<string, Answer[]> = {}) {
  vi.mocked(lookupName).mockImplementation(async (name) => byName[name] ?? []);
  vi.mocked(lookupAddresses).mockImplementation(async (name) => addresses[name] ?? []);
}

function listed(
  platform: ReturnType<typeof fakePlatform>,
  {
    cloudflareZones = [],
    netlifyZones = [],
    vercelDomains = [],
  }: {
    cloudflareZones?: { id: string; name: string; status: string }[];
    netlifyZones?: { name: string }[];
    vercelDomains?: { name: string; serviceType?: string }[];
  },
) {
  return platform
    .on('GET', `${cloudflare}/zones?account.id=acct-test&per_page=50`, ok(cloudflareZones))
    .on('GET', `${netlify}/dns_zones`, netlifyZones)
    .on('GET', `${vercel}/v5/domains?limit=100`, { domains: vercelDomains });
}

const exampleZone = { id: 'zone-root', name: 'example.test', status: 'active' };

beforeEach(async () => {
  answers();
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
    const zones = [exampleZone, { id: 'zone-shop', name: 'shop.example.test', status: 'active' }];
    const platform = listed(fakePlatform(), { cloudflareZones: zones })
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?hostname=www.shop.example.test`,
        ok([]),
      )
      .on('GET', `${cloudflare}/zones?account.id=acct-test&per_page=50`, ok(zones))
      .on('PUT', `${cloudflare}/accounts/acct-test/workers/domains`, ok({ id: 'd1' }))
      .on('GET', 'https://www.shop.example.test/', '<h1>hi</h1>');

    const result = await bindDomain(
      worker.id,
      { apex: 'shop.example.test', subdomain: 'www' },
      signal,
    );

    expect(jsonBody(platform.calls.find((call) => call.method === 'PUT')!)).toEqual({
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

  it('only takes a main domain found in the accounts, and names the missing zone permission', async () => {
    const worker = site('cloudflare', 'my-site');
    listed(fakePlatform(), { cloudflareZones: [exampleZone] });

    await expect(
      bindDomain(worker.id, { apex: 'other.test', subdomain: 'blog' }, signal),
    ).rejects.toThrow(/主域名要从账号里查到的域名里选：example\.test/);

    const denied403 = new Response(
      JSON.stringify({
        success: false,
        errors: [{ code: 10000, message: 'Authentication error' }],
      }),
      { status: 403 },
    );
    listed(fakePlatform(), {})
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?hostname=blog.example.test`,
        ok([]),
      )
      .on('GET', `${cloudflare}/zones?account.id=acct-test&per_page=50`, denied403);
    const denied = await bindDomain(
      worker.id,
      { apex: 'example.test', subdomain: 'blog' },
      signal,
    ).catch((error: unknown) => error);
    expect(denied).toBeInstanceOf(DeployError);
    expect((denied as DeployError).failure.message).toContain('区域 › 区域 › 读取');
  });

  it('gives the CNAME record for a Netlify site whose DNS is elsewhere and keeps it pending', async () => {
    const netlifySite = site('netlify', 'site-1');
    const platform = listed(fakePlatform(), { cloudflareZones: [exampleZone] })
      .on('GET', `${netlify}/sites?filter=all&per_page=100&page=1`, [
        { id: 'site-1', name: 'my-site', custom_domain: null },
      ])
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: null })
      .on('PATCH', `${netlify}/sites/site-1`, { name: 'my-site' })
      .on('GET', `${netlify}/dns_zones`, [])
      .on('GET', 'https://blog.example.test/', unreachable);

    const result = await bindDomain(
      netlifySite.id,
      { apex: 'example.test', subdomain: 'blog' },
      signal,
    );

    expect(jsonBody(platform.calls.find((call) => call.method === 'PATCH')!)).toEqual({
      custom_domain: 'blog.example.test',
    });
    expect(platform.calls.some((call: Call) => call.url.endsWith('/dns'))).toBe(false);
    expect(result).toMatchObject({
      state: 'pending',
      records: [{ type: 'CNAME', name: 'blog.example.test', value: 'my-site.netlify.app' }],
    });
    expect(findSite(netlifySite.id)?.customDomain).toBeNull();
  });

  it('reuses a domain Vercel already has and returns the TXT proof plus the CNAME it recommends', async () => {
    const project = site('vercel', 'prj_1');
    listed(fakePlatform(), { vercelDomains: [{ name: 'example.test' }] })
      .on('GET', `${vercel}/v1/domains/example.test/project-domains?limit=100`, {
        projectDomains: [],
      })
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

    const result = await bindDomain(
      project.id,
      { apex: 'example.test', subdomain: 'blog' },
      signal,
    );

    expect(result).toMatchObject({
      state: 'pending',
      records: [
        { type: 'TXT', name: '_vercel.example.test', value: 'vc-domain-verify=1' },
        { type: 'CNAME', name: 'blog.example.test', value: 'abc.vercel-dns.test.' },
      ],
    });
  });

  it('binds a Vercel domain whose main domain is outside the Vercel account and returns the CNAME', async () => {
    const project = site('vercel', 'prj_1');
    const outside = (name: string) =>
      new Response(
        JSON.stringify({
          error: { code: 'forbidden', message: `You don't have access to "${name}"` },
        }),
        { status: 403 },
      );
    const platform = listed(fakePlatform(), { cloudflareZones: [exampleZone] })
      .on(
        'GET',
        `${vercel}/v1/domains/example.test/project-domains?limit=100`,
        outside('example.test'),
      )
      .on(
        'GET',
        `${vercel}/v9/projects/prj_1/domains/test1.example.test`,
        new Response(JSON.stringify({ error: { code: 'not_found', message: 'not found' } }), {
          status: 404,
        }),
      )
      .on('POST', `${vercel}/v10/projects/prj_1/domains`, {
        name: 'test1.example.test',
        apexName: 'example.test',
        verified: true,
      })
      .on('GET', /\/v6\/domains\/test1\.example\.test\/config/, {
        misconfigured: true,
        recommendedCNAME: [{ rank: 1, value: 'abc.vercel-dns.test.' }],
      })
      .on('GET', `${vercel}/v5/domains/example.test`, outside('example.test'));

    const result = await bindDomain(
      project.id,
      { apex: 'example.test', subdomain: 'test1' },
      signal,
    );

    expect(result).toMatchObject({
      state: 'pending',
      records: [{ type: 'CNAME', name: 'test1.example.test', value: 'abc.vercel-dns.test.' }],
    });
    expect(result.check.checked).toContain('Vercel 上已绑定的域名');
    expect(result.check.conflicts).toEqual([]);
    expect(findSite(project.id)?.pendingDomains).toEqual([
      { domain: 'test1.example.test', state: 'pending' },
    ]);
    expect(platform.pending()).toEqual([]);
  });

  it('stops a second Vercel bind of a domain this project already has, outside the account too', async () => {
    const project = site('vercel', 'prj_1');
    listed(fakePlatform(), { cloudflareZones: [exampleZone] })
      .on(
        'GET',
        `${vercel}/v1/domains/example.test/project-domains?limit=100`,
        new Response(JSON.stringify({ error: { code: 'forbidden', message: 'no access' } }), {
          status: 403,
        }),
      )
      .on('GET', `${vercel}/v9/projects/prj_1/domains/test1.example.test`, {
        name: 'test1.example.test',
        apexName: 'example.test',
        verified: true,
      });

    await expect(
      bindDomain(project.id, { apex: 'example.test', subdomain: 'test1' }, signal),
    ).rejects.toThrow('已经绑在这个网站上了');
  });

  it('adds the domain to the EdgeOne project and returns the records EdgeOne asks for', async () => {
    const pages = site('edgeone', 'pages-1');
    const platform = listed(fakePlatform(), { cloudflareZones: [exampleZone] })
      .on('POST', edgeone, {
        Code: 0,
        Data: {
          Response: { Projects: [{ ProjectId: 'pages-1', Name: 'my-site' }], TotalCount: 1 },
        },
      })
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
                Status: 'pending',
                Cname: 'blog.example.test.eo.dnse1.test',
                OwnershipVerification: {
                  DnsVerification: { RecordType: 'TXT', Subdomain: '_eo', RecordValue: 'proof-1' },
                },
              },
            ],
          },
        },
      });

    const result = await bindDomain(pages.id, { apex: 'example.test', subdomain: 'blog' }, signal);

    const actions = platform.calls.filter((call) => call.url === edgeone);
    expect(actions.map((call) => jsonBody(call).Action)).toEqual([
      'DescribePagesProjects',
      'CreatePagesZoneCustomDomain',
      'DescribePagesZoneCustomDomains',
    ]);
    expect(jsonBody(actions[1]!)).toMatchObject({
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

  it('says where to find the EdgeOne records when EdgeOne returns none yet, and opens an online one', async () => {
    await saveCredential(
      { provider: 'edgeone-china', token: 'fake-edgeone-token', area: 'mainland' },
      async () => {},
    );
    const pages = site('edgeone-china', 'pages-1');
    const row = (Status: string) => ({
      Code: 0,
      Data: {
        Response: {
          PagesDomains: [
            {
              Type: 'Custom',
              Domain: 'test1.mine.test',
              Status,
              Cname: '',
              OwnershipVerification: { DnsVerification: null },
            },
          ],
        },
      },
    });
    listed(fakePlatform(), {})
      .on('POST', /pages-api/, { Code: 0, Data: { Response: { Projects: [], TotalCount: 0 } } })
      .on('POST', /pages-api/, { Code: 0, Data: { Response: { Domain: 'test1.mine.test' } } })
      .on('POST', /pages-api/, row('pending'));

    const waiting = await bindDomain(pages.id, { apex: 'mine.test', subdomain: 'test1' }, signal);

    expect(waiting).toMatchObject({ state: 'pending', records: [] });
    expect(waiting.note).toContain('域名管理');
    expect(waiting.note).not.toContain('下面的记录');
    expect(waiting.check.conflicts).toEqual([
      {
        blocking: false,
        ask: true,
        message: expect.stringContaining('后缀 .test 不在常见的可备案后缀里'),
      },
      { blocking: false, message: expect.stringContaining('EdgeOne 的令牌不能列出账号里的域名') },
    ]);
    expect(checkSummary(waiting.check)).toMatch(
      /^没发现冲突（查了.+公共 DNS 解析）。.+EdgeOne 的令牌/,
    );

    fakePlatform()
      .on('POST', /pages-api/, row('online'))
      .on('GET', 'https://test1.mine.test/', '<html>ok</html>');
    expect((await domainStatus(pages.id, signal))[0]).toMatchObject({ state: 'active' });
    expect(findSite(pages.id)?.customDomain).toBe('test1.mine.test');
  });
});

describe('public DNS on a pending binding', () => {
  const target = 'test1.mine.test.pages.dnsoe5.com';
  const pending = (Status = 'pending', Cname = target) => ({
    Code: 0,
    Data: {
      Response: {
        PagesDomains: [
          {
            Type: 'Custom',
            Domain: 'test1.mine.test',
            Status,
            Cname,
            OwnershipVerification: { DnsVerification: null },
          },
        ],
      },
    },
  });

  it('counts A records that match the CNAME target as pointing right, and asks for the certificate', async () => {
    const pages = site('edgeone', 'pages-1');
    answers(
      { 'test1.mine.test': [{ type: 'A', value: '203.0.113.25' }] },
      {
        [target]: [
          { type: 'A', value: '203.0.113.25' },
          { type: 'A', value: '203.0.113.26' },
        ],
      },
    );
    fakePlatform().on('POST', edgeone, pending());

    const [flattened] = await domainStatus(pages.id, signal);

    expect(flattened).toMatchObject({
      state: 'pending',
      records: [{ type: 'CNAME', name: 'test1.mine.test', value: target }],
    });
    expect(flattened!.note).toContain('这样也算指对了');
    expect(flattened!.note).toContain('申请免费证书');

    answers();
    fakePlatform().on('POST', edgeone, pending());
    expect((await domainStatus(pages.id, signal))[0]!.note).toContain(
      '公共 DNS 里还查不到 test1.mine.test 的解析',
    );

    answers({ 'test1.mine.test': [{ type: 'CNAME', value: 'old.example.net' }] });
    fakePlatform().on('POST', edgeone, pending());
    expect((await domainStatus(pages.id, signal))[0]!.note).toContain(
      '现在指向 CNAME old.example.net，还不是',
    );

    answers();
    const unresolved = () => {
      throw new Error('net::ERR_NAME_NOT_RESOLVED');
    };
    fakePlatform()
      .on('POST', edgeone, pending('online'))
      .on('GET', 'https://test1.mine.test/', unresolved)
      .on('GET', 'http://test1.mine.test/', unresolved);
    const online = (await domainStatus(pages.id, signal))[0]!;
    expect(online).toMatchObject({
      state: 'pending',
      records: [{ type: 'CNAME', name: 'test1.mine.test', value: target }],
    });
    expect(online.note).toMatch(
      /^EdgeOne 那边已经接入这个域名，还要等域名的 DNS 解析生效。请确认.+下面这条 CNAME 记录。 公共 DNS 里还查不到 test1\.mine\.test 的解析。 现在还打不开（域名还解析不到地址，net::ERR_NAME_NOT_RESOLVED）.+申请免费证书/,
    );
    expect(online.note).not.toContain('已生效');
    expect(findSite(pages.id)).toMatchObject({
      pendingDomains: [{ domain: 'test1.mine.test', state: 'pending' }],
    });

    fakePlatform()
      .on('POST', edgeone, pending('online', ''))
      .on('GET', 'https://test1.mine.test/', unreachable)
      .on('GET', 'http://test1.mine.test/', '<html>ok</html>');
    const certificate = (await domainStatus(pages.id, signal))[0]!;
    expect(certificate).toMatchObject({ state: 'certificate', records: [] });
    expect(certificate.note).toMatch(
      /^解析已经生效.+http:\/\/test1\.mine\.test 返回 200.+只差 HTTPS 证书.+申请免费证书/,
    );
    expect(certificate.note).not.toContain('等待解析');
    expect(findSite(pages.id)).toMatchObject({
      customDomain: null,
      pendingDomains: [{ domain: 'test1.mine.test', state: 'certificate' }],
    });
  });

  it('applies for the EdgeOne certificate with the saved Tencent Cloud key once only the certificate is missing', async () => {
    await saveCertificateKey(
      { provider: 'edgeone', secretId: 'fake-secret-id', secretKey: 'fake-secret-key' },
      async () => [],
    );
    const pages = site('edgeone', 'pages-1');
    const zoned = (Status: string) => {
      const body = pending(Status, '');
      body.Data.Response.PagesDomains[0] = {
        ...body.Data.Response.PagesDomains[0]!,
        ZoneId: 'zone-pages',
      } as never;
      return body;
    };

    const waiting = fakePlatform().on('POST', edgeone, zoned('pending'));
    const [first] = await domainStatus(pages.id, signal);
    expect(first!.note).toContain('Delion Bot 会自动给它申请 EdgeOne 免费证书');
    expect(waiting.calls.some((call) => call.url.includes('tencentcloudapi'))).toBe(false);

    const teo = 'https://teo.intl.tencentcloudapi.com';
    const platform = fakePlatform()
      .on('POST', edgeone, zoned('online'))
      .on('GET', 'https://test1.mine.test/', unreachable)
      .on('GET', 'http://test1.mine.test/', '<html>ok</html>')
      .on('POST', teo, { Response: { HostCertificates: [], TotalCount: 0, RequestId: 'r1' } })
      .on('POST', teo, { Response: { RequestId: 'r2' } });
    const [certificate] = await domainStatus(pages.id, signal);
    expect(certificate).toMatchObject({ state: 'certificate' });
    expect(certificate!.note).toMatch(
      /只差 HTTPS 证书。已经用你的腾讯云 API 密钥给 test1\.mine\.test 申请了 EdgeOne 免费证书（站点 zone-pages）/,
    );
    expect(jsonBody(platform.calls.at(-1)!)).toEqual({
      ZoneId: 'zone-pages',
      Hosts: ['test1.mine.test'],
      Mode: 'eofreecert',
    });
  });

  it('says only the certificate is missing on Netlify too, where the platform issues it', async () => {
    const netlifySite = site('netlify', 'site-1');
    fakePlatform()
      .on('GET', `${netlify}/sites/site-1`, {
        id: 'site-1',
        custom_domain: 'blog.example.test',
        domain_aliases: [],
        ssl: false,
      })
      .on('GET', `${netlify}/dns_zones`, [])
      .on('GET', 'https://blog.example.test/', unreachable)
      .on('GET', 'http://blog.example.test/', '<html>ok</html>');

    const [binding] = await domainStatus(netlifySite.id, signal);

    expect(binding).toMatchObject({ domain: 'blog.example.test', state: 'certificate' });
    expect(binding!.note).toContain('证书一般由平台自动签发');
  });

  it('treats a name that already points at an EdgeOne Pages CNAME as EdgeOne', async () => {
    const pages = site('edgeone', 'pages-1');
    answers({ 'test1.mine.test': [{ type: 'CNAME', value: target }] });
    listed(fakePlatform(), {}).on('POST', edgeone, {
      Code: 0,
      Data: { Response: { Projects: [], TotalCount: 0 } },
    });

    const check = await checkDomain(pages.id, { apex: 'mine.test', subdomain: 'test1' }, signal);

    expect(check.conflicts).toContainEqual({
      blocking: false,
      message: expect.stringContaining('已经解析到 EdgeOne'),
    });
    expect(check.conflicts.some((conflict) => conflict.blocking)).toBe(false);
  });
});

describe('checkDomain', () => {
  it('takes another main domain on Netlify, Vercel and EdgeOne and still checks it', async () => {
    const netlifySite = site('netlify', 'site-1');
    answers({ 'www.mine.test': [{ type: 'A', value: '198.51.100.4' }] });
    const sites = `${netlify}/sites?filter=all&per_page=100&page=1`;
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on('GET', sites, []);
    const typed = await checkDomain(
      netlifySite.id,
      { apex: 'mine.test', subdomain: 'blog' },
      signal,
    );
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on('GET', sites, []);
    const taken = await checkDomain(
      netlifySite.id,
      { apex: 'mine.test', subdomain: 'www' },
      signal,
    );

    expect(typed.domain).toBe('blog.mine.test');
    expect(typed.conflicts).toEqual([
      { blocking: false, message: expect.stringContaining('手动填的主域名') },
    ]);
    expect(taken.conflicts.some((conflict) => conflict.blocking)).toBe(true);
    expect(takesOtherApex('cloudflare')).toBe(false);
    expect(
      ['netlify', 'vercel', 'edgeone', 'edgeone-china'].every((provider) =>
        takesOtherApex(provider as SiteProvider),
      ),
    ).toBe(true);
  });

  it('blocks a name that is in DNS, bound to another Worker or used by another site, and binds nothing', async () => {
    const worker = site('cloudflare', 'my-site');
    site('netlify', 'site-9', 'blog.example.test');
    answers({ 'blog.example.test': [{ type: 'A', value: '104.21.1.1' }] });
    const hostname = `${cloudflare}/accounts/acct-test/workers/domains?hostname=blog.example.test`;
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on(
      'GET',
      hostname,
      ok([{ hostname: 'blog.example.test', service: 'other-worker' }]),
    );

    const check = await checkDomain(worker.id, { apex: 'example.test', subdomain: 'blog' }, signal);

    expect(check.domain).toBe('blog.example.test');
    expect(check.conflicts.filter((conflict) => conflict.blocking)).toHaveLength(3);
    expect(check.conflicts.map((conflict) => conflict.message).join('\n')).toMatch(
      /Delion Bot 里网站「my-site」[\s\S]*Worker「other-worker」[\s\S]*A 104\.21\.1\.1/,
    );

    const platform = listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on(
      'GET',
      hostname,
      ok([{ hostname: 'blog.example.test', service: 'other-worker' }]),
    );
    await expect(
      bindDomain(worker.id, { apex: 'example.test', subdomain: 'blog' }, signal),
    ).rejects.toThrow(/没有绑定/);
    expect(platform.calls.some((call) => call.method === 'PUT')).toBe(false);
  });

  it('blocks a name another site in this app is still waiting on, and lists it as taken', async () => {
    const worker = site('cloudflare', 'my-site');
    const other = site('vercel', 'prj_9');
    setPendingDomain(other.id, 'test1.example.test', 'pending');
    setPendingDomain(other.id, 'test2.example.test', 'certificate');
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on(
      'GET',
      `${cloudflare}/accounts/acct-test/workers/domains?hostname=test1.example.test`,
      ok([]),
    );

    const check = await checkDomain(
      worker.id,
      { apex: 'example.test', subdomain: 'test1' },
      signal,
    );

    expect(check.conflicts).toEqual([
      {
        blocking: true,
        message: expect.stringContaining(
          '已经绑在 Delion Bot 里的网站「my-site」（Vercel）上，还在等生效',
        ),
      },
    ]);
    expect(takenDomains(worker.id)).toEqual([
      { domain: 'test1.example.test', site: 'my-site', provider: 'vercel', state: 'pending' },
      { domain: 'test2.example.test', site: 'my-site', provider: 'vercel', state: 'certificate' },
    ]);
    expect(takenDomains(other.id)).toEqual([]);
  });

  it('asks first about a suffix that most likely cannot be filed, only when the EdgeOne project serves mainland China', async () => {
    await saveCredential(
      { provider: 'edgeone-china', token: 'fake-edgeone-token', area: 'overseas' },
      async () => {},
    );
    const pages = site('edgeone-china', 'pages-1');
    const projects = (Area: string) => ({
      Code: 0,
      Data: {
        Response: {
          Projects: [{ ProjectId: 'pages-1', Name: 'my-site', Area, CustomDomains: [] }],
          TotalCount: 1,
        },
      },
    });

    listed(fakePlatform(), {}).on('POST', /pages-api/, projects('global'));
    const mainland = await checkDomain(pages.id, { apex: 'ift.onl', subdomain: 'test3' }, signal);
    expect(mainland.conflicts[0]).toEqual({
      blocking: false,
      ask: true,
      message: expect.stringContaining('test3.ift.onl 的后缀 .onl 不在常见的可备案后缀里'),
    });
    expect(checkSummary(mainland, { asked: false })).not.toContain('可备案');
    expect(checkSummary(mainland)).toContain('可备案');

    listed(fakePlatform(), {}).on('POST', /pages-api/, projects('overseas'));
    const overseas = await checkDomain(pages.id, { apex: 'ift.onl', subdomain: 'test3' }, signal);
    expect(overseas.conflicts.some((conflict) => conflict.ask)).toBe(false);

    listed(fakePlatform(), {}).on('POST', /pages-api/, projects('mainland'));
    const filable = await checkDomain(
      pages.id,
      { apex: 'madproducer.top', subdomain: 'test2' },
      signal,
    );
    expect(filable.conflicts.some((conflict) => conflict.ask)).toBe(false);
  });

  it('lets @ bind the main domain and only notes records that already point at the platform or come from a wildcard', async () => {
    const netlifySite = site('netlify', 'site-1');
    answers({
      'example.test': [{ type: 'CNAME', value: 'my-site.netlify.app' }],
      'shop.example.test': [{ type: 'A', value: '203.0.113.7' }],
    });
    vi.mocked(lookupName).mockImplementation(async (name) =>
      name === 'example.test'
        ? [{ type: 'CNAME', value: 'my-site.netlify.app' }]
        : [{ type: 'A', value: '203.0.113.7' }],
    );
    const sites = `${netlify}/sites?filter=all&per_page=100&page=1`;
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on('GET', sites, []);
    const apex = await checkDomain(
      netlifySite.id,
      { apex: 'example.test', subdomain: '@' },
      signal,
    );
    listed(fakePlatform(), { cloudflareZones: [exampleZone] }).on('GET', sites, []);
    const shop = await checkDomain(
      netlifySite.id,
      { apex: 'example.test', subdomain: 'shop' },
      signal,
    );

    expect(apex.domain).toBe('example.test');
    expect(apex.conflicts).toEqual([
      { blocking: false, message: expect.stringContaining('已经解析到 Netlify') },
    ]);
    expect(shop.conflicts).toEqual([
      { blocking: false, message: expect.stringContaining('通配记录') },
    ]);
    expect(composeDomain({ apex: 'example.test', subdomain: 'www.example.test' })).toBe(
      'www.example.test',
    );
    expect(noConflicts(['Delion Bot 里登记的网站', 'Netlify 上已绑定的域名'])).toBe(
      '没发现冲突（查了 Delion Bot 里登记的网站、Netlify 上已绑定的域名）。',
    );
    expect(noConflicts(['公共 DNS 解析'])).toBe('没发现冲突（查了公共 DNS 解析）。');
  });
});

describe('dnsPlan', () => {
  it('says for the chosen main domain where its records go, once the main domains were looked up', async () => {
    const netlifySite = site('netlify', 'site-1');
    const vercelSite = site('vercel', 'prj_1');
    expect(dnsPlan(netlifySite, 'example.test')).toBeNull();

    listed(fakePlatform(), {
      cloudflareZones: [exampleZone],
      netlifyZones: [{ name: 'netlify.test' }],
    })
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: null })
      .on('GET', `${netlify}/dns_zones`, [{ name: 'netlify.test' }]);
    await domainOptions(netlifySite.id, signal);

    expect(dnsPlan(netlifySite, 'example.test')).toBe(
      'example.test 的 DNS 在 Cloudflare，不在 Netlify：绑定后需要你到 Cloudflare 添加 Netlify 给出的记录。',
    );
    expect(dnsPlan(netlifySite, 'netlify.test')).toBe(
      'netlify.test 的 DNS 在这个 Netlify 账号里，Netlify 会自动添加解析记录。',
    );
    expect(dnsPlan(netlifySite, 'typed.test')).toMatch(/^typed\.test 是手动填的主域名/);
    expect(dnsPlan(vercelSite, 'example.test')).toBeNull();
    expect(dnsPlan({ ...netlifySite, provider: 'cloudflare' }, 'example.test')).toBeNull();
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

  it('keeps the saved domain as the address while it still opens, even with others listed first', async () => {
    const worker = site('cloudflare', 'my-site', 'new.example.test');
    fakePlatform()
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`,
        ok([
          { hostname: 'old.example.test', enabled: true },
          { hostname: 'new.example.test', enabled: true },
        ]),
      )
      .on('GET', 'https://old.example.test/', '<h1>hi</h1>')
      .on('GET', 'https://new.example.test/', '<h1>hi</h1>');

    await domainStatus(worker.id, signal);

    expect(findSite(worker.id)?.customDomain).toBe('new.example.test');
  });

  it('keeps a just-bound domain visible as pending until the platform lists it', async () => {
    const worker = site('cloudflare', 'my-site');
    listed(fakePlatform(), { cloudflareZones: [exampleZone] })
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?hostname=test.example.test`,
        ok([]),
      )
      .on('GET', `${cloudflare}/zones?account.id=acct-test&per_page=50`, ok([exampleZone]))
      .on('PUT', `${cloudflare}/accounts/acct-test/workers/domains`, ok({ id: 'd1' }))
      .on('GET', 'https://test.example.test/', unreachable)
      .on('GET', `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`, ok([]))
      .on(
        'GET',
        `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`,
        ok([{ hostname: 'test.example.test', enabled: true }]),
      )
      .on('GET', 'https://test.example.test/', '<h1>hi</h1>');

    const bound = await bindDomain(worker.id, { apex: 'example.test', subdomain: 'test' }, signal);

    expect(bound).toMatchObject({ domain: 'test.example.test', state: 'pending' });
    expect(bound.check).toEqual({
      domain: 'test.example.test',
      conflicts: [],
      checked: ['Delion Bot 里登记的网站', 'Cloudflare 上已绑定的域名', '公共 DNS 解析'],
    });
    expect(pendingDomains(worker.id)).toEqual(['test.example.test']);
    expect(findSite(worker.id)?.pendingDomains).toEqual([
      { domain: 'test.example.test', state: 'pending' },
    ]);

    const waiting = await domainStatus(worker.id, signal);
    expect(waiting).toEqual([
      expect.objectContaining({ domain: 'test.example.test', state: 'pending' }),
    ]);
    expect(waiting[0]!.note).toMatch(/已经接受了这个绑定/);
    expect(findSite(worker.id)?.customDomain).toBeNull();

    expect((await domainStatus(worker.id, signal))[0]).toMatchObject({ state: 'active' });
    expect(findSite(worker.id)?.customDomain).toBe('test.example.test');
    expect(findSite(worker.id)?.pendingDomains).toEqual([]);
    expect(pendingDomains(worker.id)).toEqual([]);
  });

  it('remembers every domain that is still waiting, not only the first', async () => {
    const worker = site('cloudflare', 'my-site');
    fakePlatform().on(
      'GET',
      `${cloudflare}/accounts/acct-test/workers/domains?service=my-site`,
      ok([
        { hostname: 'test1.example.test', enabled: true },
        { hostname: 'test2.example.test', enabled: true },
      ]),
    );

    await domainStatus(worker.id, signal);

    expect(findSite(worker.id)?.pendingDomains).toEqual([
      { domain: 'test1.example.test', state: 'pending' },
      { domain: 'test2.example.test', state: 'pending' },
    ]);
    expect(pendingDomains(worker.id)).toEqual(['test1.example.test', 'test2.example.test']);
  });

  it('remembers a domain the platform lists as pending, and forgets it once the platform drops it', async () => {
    const netlifySite = site('netlify', 'site-1');
    fakePlatform()
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: 'blog.example.test' })
      .on('GET', `${netlify}/dns_zones`, [])
      .on('GET', 'https://blog.example.test/', unreachable)
      .on('GET', `${netlify}/sites/site-1`, { name: 'my-site', custom_domain: null })
      .on('GET', `${netlify}/dns_zones`, []);

    expect((await domainStatus(netlifySite.id, signal))[0]).toMatchObject({ state: 'pending' });
    expect(findSite(netlifySite.id)?.pendingDomains).toEqual([
      { domain: 'blog.example.test', state: 'pending' },
    ]);

    expect(await domainStatus(netlifySite.id, signal)).toEqual([]);
    expect(findSite(netlifySite.id)?.pendingDomains).toEqual([]);
  });
});
