import { describe, expect, it } from 'vitest';
import {
  edgeone,
  edgeoneChina,
  edgeonePreviewLink,
} from '../../../../../src/modules/deploy/main/adapters/edgeone';
import { context, fakePlatform, file, jsonBody, type Call } from '../fake-platform';

const china = 'https://pages-api.cloud.tencent.com/v1';
const global = 'https://pages-api.edgeone.ai/v1';
const credential = { token: 'fake-edgeone-token', area: 'mainland' } as const;
const action = (name: string) => (call: Call) =>
  call.method === 'POST' && jsonBody(call).Action === name;
const reply = (response: unknown) => ({ Code: 0, Data: { Response: response } });

function gateway(url: string) {
  const platform = fakePlatform();
  const steps: [string, unknown][] = [];
  return {
    platform,
    step(name: string, response: unknown) {
      steps.push([name, response]);
      platform.on('POST', url, (call: Call) => {
        const expected = steps.shift()!;
        expect(jsonBody(call).Action).toBe(expected[0]);
        return expected[1];
      });
      return this;
    },
  };
}

describe('deploy', () => {
  it('creates the project, uploads through COS, waits for success and signs a preview link', async () => {
    const edge = gateway(china)
      .step('CreatePagesProject', reply({ ProjectId: 'pages-1' }))
      .step(
        'DescribePagesCosTempToken',
        reply({
          Bucket: 'bucket-1250000000',
          Region: 'ap-guangzhou',
          TargetPath: '/upload/pages-1/abc/',
          Credentials: {
            TmpSecretId: 'FAKE-TMP-ID',
            TmpSecretKey: 'fake-tmp-key',
            Token: 'fake-session-token',
          },
        }),
      );
    const cos = 'https://bucket-1250000000.cos.ap-guangzhou.myqcloud.com';
    edge.platform
      .on('PUT', `${cos}/upload/pages-1/abc/index.html`, {})
      .on('PUT', `${cos}/upload/pages-1/abc/docs/read%20me%28v2%29.txt`, {});
    edge
      .step('CreatePagesDeployment', reply({ DeploymentId: 'dep-1' }))
      .step(
        'DescribePagesDeployments',
        reply({ Deployments: [{ DeploymentId: 'dep-1', Status: 'Process' }] }),
      )
      .step(
        'DescribePagesDeployments',
        reply({
          Deployments: [
            { DeploymentId: 'dep-0', Status: 'Failure' },
            { DeploymentId: 'dep-1', Status: 'Success' },
          ],
        }),
      )
      .step(
        'DescribePagesProjects',
        reply({
          Projects: [
            {
              ProjectId: 'pages-1',
              Name: 'my-site',
              PresetDomain: 'my-site-abc.edgeone.cool',
              CustomDomains: [{ Domain: 'pending.example.test', Status: 'Process' }],
              Area: 'mainland',
            },
          ],
        }),
      )
      .step('DescribePagesEncipherToken', reply({ Token: 'tok+/=', Timestamp: 1765890000 }));

    const result = await edgeoneChina.deploy(
      credential,
      {
        name: 'my-site',
        files: [file('index.html', '<h1>hi</h1>'), file('docs/read me(v2).txt', 'notes')],
        spa: false,
        projectRef: null,
      },
      context(),
    );

    expect(result).toEqual({
      projectRef: 'pages-1',
      name: 'my-site',
      url: 'https://my-site-abc.edgeone.cool',
      customDomain: null,
      deployId: 'dep-1',
      previewUrl: 'https://my-site-abc.edgeone.cool?eo_token=tok%2B%2F%3D&eo_time=1765890000',
      previewExpiresAt: expect.any(String),
      access: {
        kind: 'preview',
        checked: false,
        note: expect.stringContaining('预览链接约 3 小时后失效'),
      },
    });
    const expires = Date.parse(result.previewExpiresAt!) - Date.now();
    expect(expires).toBeGreaterThan(2.9 * 3600_000);
    expect(expires).toBeLessThanOrEqual(3 * 3600_000);
    expect(edge.platform.pending()).toEqual([]);
    const calls = edge.platform.calls;
    expect(calls[0]!.headers.authorization).toBe('Bearer fake-edgeone-token');
    expect(jsonBody(calls[0]!)).toEqual({
      Action: 'CreatePagesProject',
      Name: 'my-site',
      Provider: 'Upload',
      Channel: 'Custom',
      Area: 'mainland',
    });
    const upload = calls.find((call) => call.method === 'PUT')!;
    expect(upload.headers.authorization).toMatch(
      /^q-sign-algorithm=sha1&q-ak=FAKE-TMP-ID&q-sign-time=\d+;\d+&q-key-time=\d+;\d+&q-header-list=host&q-url-param-list=&q-signature=[0-9a-f]{40}$/,
    );
    expect(upload.headers['x-cos-security-token']).toBe('fake-session-token');
    expect(jsonBody(calls.find(action('CreatePagesDeployment'))!)).toMatchObject({
      ProjectId: 'pages-1',
      TempBucketPath: '/upload/pages-1/abc/',
      DistType: 'Folder',
    });
  });

  it('reuses the registered project and signs a preview link on the global site too', async () => {
    const edge = gateway(global).step(
      'DescribePagesCosTempToken',
      reply({
        Bucket: 'b',
        Region: 'eu-frankfurt',
        TargetPath: 'p',
        Credentials: { TmpSecretId: 'FAKE', TmpSecretKey: 'fake', Token: 'fake' },
      }),
    );
    edge.platform.on('PUT', 'https://b.cos.eu-frankfurt.myqcloud.com/p/index.html', {});
    edge
      .step('CreatePagesDeployment', reply({ DeploymentId: 'dep-2' }))
      .step(
        'DescribePagesDeployments',
        reply({ Deployments: [{ DeploymentId: 'dep-2', Status: 'Success' }] }),
      )
      .step(
        'DescribePagesProjects',
        reply({
          Projects: [
            {
              ProjectId: 'pages-9',
              Name: 'kept',
              PresetDomain: 'kept.edgeone.app',
              Area: 'global',
            },
          ],
        }),
      )
      .step('DescribePagesEncipherToken', reply({ Token: 'tok', Timestamp: 1765890000 }));

    const result = await edgeone.deploy(
      { token: 'fake', area: 'global' },
      { name: 'ignored', files: [file('index.html', 'x')], spa: false, projectRef: 'pages-9' },
      context(),
    );
    expect(result).toMatchObject({
      projectRef: 'pages-9',
      name: 'kept',
      url: 'https://kept.edgeone.app',
      customDomain: null,
      deployId: 'dep-2',
      previewUrl: 'https://kept.edgeone.app?eo_token=tok&eo_time=1765890000',
      access: { kind: 'preview', checked: false },
    });
    expect(edge.platform.pending()).toEqual([]);
  });

  async function chinaDeploy(project: Record<string, unknown>) {
    const edge = gateway(china).step(
      'DescribePagesCosTempToken',
      reply({
        Bucket: 'b',
        Region: 'ap-guangzhou',
        TargetPath: 'p',
        Credentials: { TmpSecretId: 'FAKE', TmpSecretKey: 'fake', Token: 'fake' },
      }),
    );
    edge.platform.on('PUT', /myqcloud\.com\/p\/index\.html$/, {});
    edge
      .step('CreatePagesDeployment', reply({ DeploymentId: 'dep-4' }))
      .step(
        'DescribePagesDeployments',
        reply({ Deployments: [{ DeploymentId: 'dep-4', Status: 'Success' }] }),
      )
      .step(
        'DescribePagesProjects',
        reply({
          Projects: [
            { ProjectId: 'pages-4', Name: 'site', PresetDomain: 'site-x.edgeone.run', ...project },
          ],
        }),
      );
    const result = await edgeoneChina.deploy(
      credential,
      { name: 'site', files: [file('index.html', 'x')], spa: false, projectRef: 'pages-4' },
      context(),
    );
    expect(edge.platform.pending()).toEqual([]);
    return result;
  }

  it('saves a bound custom domain on 中国站 instead of a preset domain that needs a preview link', async () => {
    const result = await chinaDeploy({
      Area: 'global',
      CustomDomains: [{ Domain: 'www.example.test', Status: 'Pass' }],
    });
    expect(result).toEqual({
      projectRef: 'pages-4',
      name: 'site',
      url: 'https://www.example.test',
      customDomain: 'www.example.test',
      deployId: 'dep-4',
      access: { kind: 'public', checked: false, note: '通过已绑定的自定义域名访问。' },
    });
  });

  it('says a zone without mainland China opens everywhere except from mainland networks', async () => {
    const result = await chinaDeploy({ Area: 'overseas' });
    expect(result).toMatchObject({
      url: 'https://site-x.edgeone.run',
      access: { kind: 'regional', note: expect.stringContaining('中国大陆网络下打开会返回 401') },
    });
    expect(result.previewUrl).toBeUndefined();
  });

  it('signs a fresh preview link on request for a site that only opens with one', async () => {
    gateway(china).step(
      'DescribePagesEncipherToken',
      reply({ Token: 't/1', Timestamp: 1765890100 }),
    );
    const link = await edgeonePreviewLink(
      'china',
      credential,
      'site-x.edgeone.run',
      new AbortController().signal,
    );
    expect(link).toEqual({
      url: 'https://site-x.edgeone.run?eo_token=t%2F1&eo_time=1765890100',
      expiresAt: expect.any(String),
    });
  });

  it('stops on a failed deployment with the platform message', async () => {
    const edge = gateway(china).step(
      'DescribePagesCosTempToken',
      reply({
        Bucket: 'b',
        Region: 'ap-guangzhou',
        TargetPath: 'p',
        Credentials: { TmpSecretId: 'FAKE', TmpSecretKey: 'fake', Token: 'fake' },
      }),
    );
    edge.platform.on('PUT', /myqcloud\.com\/p\/index\.html$/, {});
    edge.step('CreatePagesDeployment', reply({ DeploymentId: 'dep-3' })).step(
      'DescribePagesDeployments',
      reply({
        Deployments: [{ DeploymentId: 'dep-3', Status: 'Failure', ErrMsg: 'quota exceeded' }],
      }),
    );
    await expect(
      edgeoneChina.deploy(
        credential,
        { name: 'x', files: [file('index.html', 'x')], spa: false, projectRef: 'pages-1' },
        context(),
      ),
    ).rejects.toMatchObject({ failure: { code: 'Failure', message: 'quota exceeded' } });
  });
});

describe('gateway errors', () => {
  it('passes nested API errors through even when HTTP succeeds', async () => {
    gateway(china).step(
      'DescribePagesProjects',
      reply({ Error: { Code: 'AuthFailure.TokenFailure', Message: 'token invalid' } }),
    );
    await expect(
      edgeoneChina.exists(credential, 'my-site', new AbortController().signal),
    ).rejects.toMatchObject({
      failure: {
        provider: 'edgeone-china',
        status: 200,
        code: 'AuthFailure.TokenFailure',
        message: 'token invalid',
        retryable: false,
      },
    });
  });

  it('hints at the other site when the token belongs elsewhere', async () => {
    gateway(china).step('TokenPing', { Code: 109, Message: 'region mismatch' });
    await expect(edgeoneChina.verify(credential, new AbortController().signal)).rejects.toThrow(
      '国际站',
    );
  });
});

it('finds projects by exact name and removes only projects that still exist', async () => {
  const signal = new AbortController().signal;
  gateway(china)
    .step('DescribePagesProjects', reply({ Projects: [{ ProjectId: 'p1', Name: 'my-site-2' }] }))
    .step('DescribePagesProjects', reply({ Projects: [] }))
    .step('DescribePagesProjects', reply({ Projects: [{ ProjectId: 'p2', Name: 'x' }] }))
    .step('DeletePagesProject', reply({}));
  expect(await edgeoneChina.exists(credential, 'my-site', signal)).toBe(false);
  expect(await edgeoneChina.remove(credential, 'gone', signal)).toBe('missing');
  expect(await edgeoneChina.remove(credential, 'p2', signal)).toBe('removed');
});
