import { describe, expect, it } from 'vitest';
import { permissionGaps, permissionNames } from '../../../../src/modules/deploy/main/permissions';
import { fakePlatform } from './fake-platform';

const signal = () => new AbortController().signal;
const cloudflare = 'https://api.cloudflare.com/client/v4';
const account = `${cloudflare}/accounts/acct-test`;
const zones = `${cloudflare}/zones?account.id=acct-test&per_page=5`;
const ok = (result: unknown) => ({ success: true, errors: [], result });
const authError = new Response(
  JSON.stringify({ success: false, errors: [{ code: 10000, message: 'Authentication error' }] }),
  { status: 403 },
);
const credential = { apiToken: 'fake-cloudflare-token', accountId: 'acct-test' };
const summary = (gaps: { name: string; required: boolean }[]) =>
  gaps.map(({ name, required }) => ({ name, required }));

describe('cloudflare', () => {
  it('marks a missing Workers permission as required and the domain permissions as optional, with reads only', async () => {
    const platform = fakePlatform()
      .on('GET', `${cloudflare}/user/tokens/verify`, ok({ status: 'active' }))
      .on('GET', `${account}/tokens/verify`, authError.clone())
      .on('GET', `${account}/workers/subdomain`, authError.clone())
      .on('GET', zones, authError.clone());
    expect(summary(await permissionGaps('cloudflare', credential, signal()))).toEqual([
      { name: permissionNames.cloudflareScripts, required: true },
      { name: permissionNames.cloudflareZones, required: false },
      { name: permissionNames.cloudflareRoutes, required: false },
    ]);
    expect(platform.calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('checks Workers routes on the first zone it can read', async () => {
    fakePlatform()
      .on('GET', `${cloudflare}/user/tokens/verify`, authError.clone())
      .on('GET', `${account}/tokens/verify`, ok({ status: 'active' }))
      .on('GET', `${account}/workers/subdomain`, ok({ subdomain: 'demo' }))
      .on('GET', zones, ok([{ id: 'zone-1' }]))
      .on('GET', `${cloudflare}/zones/zone-1/workers/routes`, authError.clone());
    expect(summary(await permissionGaps('cloudflare', credential, signal()))).toEqual([
      { name: permissionNames.cloudflareRoutes, required: false },
    ]);
  });

  it('leaves a token that is not active to the existing check', async () => {
    fakePlatform()
      .on('GET', `${cloudflare}/user/tokens/verify`, authError.clone())
      .on('GET', `${account}/tokens/verify`, authError.clone());
    expect(await permissionGaps('cloudflare', credential, signal())).toEqual([]);
  });
});

describe('vercel', () => {
  const api = 'https://api.vercel.com';

  it('names the grants a Developer lacks and an all-deployments protection default', async () => {
    fakePlatform()
      .on('GET', `${api}/v2/user`, { user: { defaultTeamId: 'team_default' } })
      .on('GET', `${api}/v5/user/tokens/current`, { token: { scopes: [{ type: 'user' }] } })
      .on('GET', `${api}/v2/teams/team_default`, {
        membership: { role: 'DEVELOPER', teamPermissions: [] },
        defaultDeploymentProtection: { ssoProtection: { deploymentType: 'all' } },
      });
    expect(summary(await permissionGaps('vercel', { token: 'fake' }, signal()))).toEqual([
      { name: permissionNames.vercelCreateProject, required: true },
      { name: permissionNames.vercelProduction, required: true },
      { name: permissionNames.vercelProtection, required: false },
    ]);
  });

  it('blocks a project-scoped token but leaves an invalid one to the existing check', async () => {
    const denied = (extra: object) =>
      new Response(
        JSON.stringify({ error: { code: 'forbidden', message: 'Not authorized', ...extra } }),
        { status: 403 },
      );
    fakePlatform()
      .on('GET', `${api}/v2/user`, denied({}))
      .on('GET', `${api}/v2/user`, denied({ invalidToken: true }));
    expect(summary(await permissionGaps('vercel', { token: 'fake' }, signal()))).toEqual([
      { name: permissionNames.vercelScope, required: true },
    ]);
    expect(await permissionGaps('vercel', { token: 'fake' }, signal())).toEqual([]);
  });
});

it('tells a Netlify user who owns none of their teams that deleting will fail', async () => {
  const api = 'https://api.netlify.com/api/v1';
  fakePlatform()
    .on('GET', `${api}/user`, { id: 'user-1' })
    .on('GET', `${api}/accounts`, [{ owner_ids: ['someone-else'] }])
    .on('GET', `${api}/user`, { id: 'user-1' })
    .on('GET', `${api}/accounts`, new Response('busy', { status: 503 }));
  expect(summary(await permissionGaps('netlify', { token: 'fake' }, signal()))).toEqual([
    { name: permissionNames.netlifyOwner, required: false },
  ]);
  expect(await permissionGaps('netlify', { token: 'fake' }, signal())).toEqual([]);
});

it('blocks an EdgeOne token whose sub-account cannot read Makers projects', async () => {
  const gateway = 'https://pages-api.cloud.tencent.com/v1';
  fakePlatform()
    .on('POST', gateway, { Code: 0, Data: { Response: {} } })
    .on('POST', gateway, {
      Code: 0,
      Data: { Response: { Error: { Code: 'UnauthorizedOperation', Message: 'denied' } } },
    });
  expect(
    summary(await permissionGaps('edgeone-china', { token: 'fake', area: 'mainland' }, signal())),
  ).toEqual([{ name: permissionNames.edgeoneSubAccount, required: true }]);
});
