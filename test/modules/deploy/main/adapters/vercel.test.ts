import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { vercel } from '../../../../../src/modules/deploy/main/adapters/vercel';
import { context, fakePlatform, file, jsonBody } from '../fake-platform';

const credential = { token: 'fake-vercel-token', teamId: 'team_test' };
const api = 'https://api.vercel.com';
const domains = `${api}/v9/projects/prj_1/domains?production=true&redirects=false`;
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const index = file('index.html', '<h1>hi</h1>');
const copy = file('copy/index.html', '<h1>hi</h1>');

describe('deploy', () => {
  it('uploads each digest once, creates a production deployment and saves the production domain', async () => {
    const platform = fakePlatform()
      .on('POST', `${api}/v2/files?teamId=team_test`, {})
      .on('POST', `${api}/v13/deployments?teamId=team_test`, {
        id: 'dpl_1',
        url: 'my-site-abc123.vercel.app',
        readyState: 'QUEUED',
      })
      .on('GET', `${api}/v13/deployments/dpl_1?teamId=team_test`, {
        id: 'dpl_1',
        url: 'my-site-abc123.vercel.app',
        readyState: 'BUILDING',
      })
      .on('GET', `${api}/v13/deployments/dpl_1?teamId=team_test`, {
        id: 'dpl_1',
        url: 'my-site-abc123.vercel.app',
        readyState: 'READY',
        projectId: 'prj_1',
        aliasAssigned: true,
        alias: ['my-site-team-test.vercel.app', 'www.example.test', 'my-site.vercel.app'],
      })
      .on('GET', `${domains}&teamId=team_test`, {
        domains: [
          { name: 'my-site.vercel.app', verified: true },
          { name: 'old.example.test', verified: true, redirect: 'www.example.test' },
          { name: 'www.example.test', verified: true },
        ],
      })
      .on('GET', `${api}/v9/projects/prj_1?teamId=team_test`, {
        id: 'prj_1',
        ssoProtection: { deploymentType: 'all_except_custom_domains' },
      });

    const result = await vercel.deploy(
      credential,
      { name: 'my-site', files: [index, copy], spa: false, projectRef: null },
      context(),
    );

    expect(result).toEqual({
      projectRef: 'prj_1',
      name: 'my-site',
      url: 'https://my-site.vercel.app',
      customDomain: 'www.example.test',
      deployId: 'dpl_1',
      deploymentUrl: 'https://my-site-abc123.vercel.app',
      access: { kind: 'public', checked: false, note: '按 Vercel 项目设置，正式地址不需要登录。' },
    });
    expect(platform.pending()).toEqual([]);
    expect(platform.calls[0]!.headers['x-vercel-digest']).toBe(sha1('<h1>hi</h1>'));
    const body = jsonBody(platform.calls[1]!);
    expect(body).toEqual({
      name: 'my-site',
      target: 'production',
      files: [
        { file: 'index.html', sha: sha1('<h1>hi</h1>'), size: 11 },
        { file: 'copy/index.html', sha: sha1('<h1>hi</h1>'), size: 11 },
      ],
      projectSettings: {
        framework: null,
        buildCommand: null,
        outputDirectory: null,
        installCommand: null,
        devCommand: null,
      },
    });
  });

  it('uses the production domain Vercel assigned when the project name was taken', async () => {
    fakePlatform()
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, {
        id: 'dpl_5',
        url: 'my-site-k2j3.vercel.app',
        readyState: 'READY',
        projectId: 'prj_5',
        alias: ['my-site-ayaka-projects.vercel.app', 'my-site-three.vercel.app'],
      })
      .on('GET', `${api}/v9/projects/prj_5/domains?production=true&redirects=false`, {
        domains: [{ name: 'my-site-three.vercel.app', verified: true }],
      })
      .on('GET', `${api}/v9/projects/prj_5`, { id: 'prj_5', ssoProtection: null });
    const result = await vercel.deploy(
      { token: 'fake-vercel-token' },
      { name: 'my-site', files: [index], spa: false, projectRef: null },
      context(),
    );
    expect(result).toMatchObject({
      url: 'https://my-site-three.vercel.app',
      customDomain: null,
      deploymentUrl: 'https://my-site-k2j3.vercel.app',
    });
  });

  it('waits for the aliases and prefers the project-name alias when the domain list fails', async () => {
    const deployment = {
      id: 'dpl_6',
      url: 'my-site-k2j3.vercel.app',
      readyState: 'READY',
      projectId: 'prj_6',
    };
    const platform = fakePlatform()
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, { ...deployment, aliasAssigned: false, alias: [] })
      .on('GET', `${api}/v13/deployments/dpl_6`, {
        ...deployment,
        aliasAssigned: true,
        alias: ['my-site-ayaka-projects.vercel.app', 'my-site.vercel.app'],
      })
      .on(
        'GET',
        `${api}/v9/projects/prj_6/domains?production=true&redirects=false`,
        () => new Response('Service Unavailable', { status: 503 }),
      )
      .on(
        'GET',
        `${api}/v9/projects/prj_6`,
        () => new Response('Service Unavailable', { status: 503 }),
      );
    const result = await vercel.deploy(
      { token: 'fake-vercel-token' },
      { name: 'my-site', files: [index], spa: false, projectRef: null },
      context(),
    );
    expect(platform.pending()).toEqual([]);
    expect(result.url).toBe('https://my-site.vercel.app');
    expect(result.access).toBeUndefined();
  });

  it('says the production domain is closed when protection covers all deployments', async () => {
    fakePlatform()
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, {
        id: 'dpl_7',
        url: 'my-site-k2j3.vercel.app',
        readyState: 'READY',
        projectId: 'prj_7',
      })
      .on('GET', `${api}/v9/projects/prj_7/domains?production=true&redirects=false`, {
        domains: [{ name: 'my-site.vercel.app' }],
      })
      .on('GET', `${api}/v9/projects/prj_7`, {
        id: 'prj_7',
        ssoProtection: { deploymentType: 'all' },
      });
    const result = await vercel.deploy(
      { token: 'fake-vercel-token' },
      { name: 'my-site', files: [index], spa: false, projectRef: null },
      context(),
    );
    expect(result.access).toMatchObject({
      kind: 'restricted',
      note: expect.stringContaining('Deployment Protection'),
    });
  });

  it('passes the registered project on update and falls back to the deployment URL', async () => {
    const platform = fakePlatform()
      .on('POST', `${api}/v2/files`, {})
      .on('POST', `${api}/v13/deployments`, {
        id: 'dpl_2',
        url: 'my-site-xyz.vercel.app',
        readyState: 'READY',
      });

    const result = await vercel.deploy(
      { token: 'fake-vercel-token' },
      { name: 'my-site', files: [index], spa: false, projectRef: 'prj_1' },
      context(),
    );

    expect(jsonBody(platform.calls[1]!).project).toBe('prj_1');
    expect(result).toMatchObject({
      projectRef: 'prj_1',
      url: 'https://my-site-xyz.vercel.app',
      customDomain: null,
    });
  });

  it('reports an errored deployment with its own code and message', async () => {
    fakePlatform().on('POST', `${api}/v2/files`, {}).on('POST', `${api}/v13/deployments`, {
      id: 'dpl_3',
      url: 'x.vercel.app',
      readyState: 'ERROR',
      errorCode: 'TOO_MANY_FILES',
      errorMessage: 'Too many files',
    });
    await expect(
      vercel.deploy(
        { token: 'fake-vercel-token' },
        { name: 'my-site', files: [index], spa: false, projectRef: null },
        context(),
      ),
    ).rejects.toMatchObject({ failure: { code: 'TOO_MANY_FILES', message: 'Too many files' } });
  });
});

it('checks project names with a 404 meaning free and passes other errors on', async () => {
  const signal = new AbortController().signal;
  fakePlatform()
    .on(
      'GET',
      `${api}/v9/projects/free?teamId=team_test`,
      () =>
        new Response(
          JSON.stringify({ error: { code: 'not_found', message: 'Project not found' } }),
          {
            status: 404,
          },
        ),
    )
    .on('GET', `${api}/v9/projects/taken?teamId=team_test`, { id: 'prj_9', name: 'taken' })
    .on(
      'GET',
      `${api}/v9/projects/locked?teamId=team_test`,
      () =>
        new Response(JSON.stringify({ error: { code: 'forbidden', message: 'Invalid token' } }), {
          status: 403,
        }),
    );
  expect(await vercel.exists(credential, 'free', signal)).toBe(false);
  expect(await vercel.exists(credential, 'taken', signal)).toBe(true);
  await expect(vercel.exists(credential, 'locked', signal)).rejects.toMatchObject({
    failure: { status: 403, code: 'forbidden', message: 'Invalid token' },
  });
});

it('treats a missing project as already removed', async () => {
  const signal = new AbortController().signal;
  fakePlatform()
    .on('DELETE', `${api}/v9/projects/prj_gone`, () => new Response('{}', { status: 404 }))
    .on('DELETE', `${api}/v9/projects/prj_live`, () => new Response(null, { status: 204 }));
  expect(await vercel.remove({ token: 'fake-vercel-token' }, 'prj_gone', signal)).toBe('missing');
  expect(await vercel.remove({ token: 'fake-vercel-token' }, 'prj_live', signal)).toBe('removed');
});
