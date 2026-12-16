import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  netlify,
  reserveNetlifyDeploy,
  resetNetlifyRateLimit,
} from '../../../../../src/modules/deploy/main/adapters/netlify';
import { provideTestHostPorts } from '../../../../core/host-mock';
import { context, fakePlatform, file, jsonBody, memoryDatabase } from '../fake-platform';

const credential = { token: 'fake-netlify-token' };
const api = 'https://api.netlify.com/api/v1';
const sha1 = (text: string) => createHash('sha1').update(text).digest('hex');
const index = file('index.html', '<h1>hi</h1>');
const copy = file('copy/index.html', '<h1>hi</h1>');
const spaced = file('docs/read me.txt', 'notes');

beforeEach(() => {
  const db = memoryDatabase();
  provideTestHostPorts({ database: () => db });
});

describe('deploy', () => {
  it('creates the site, uploads only the required digests and waits until ready', async () => {
    const platform = fakePlatform()
      .on('POST', `${api}/sites`, { id: 'site-1', name: 'my-site', ssl_url: 'https://first.test' })
      .on('POST', `${api}/sites/site-1/deploys`, { id: 'dep-1', state: 'preparing' })
      .on('GET', `${api}/deploys/dep-1`, {
        id: 'dep-1',
        state: 'prepared',
        required: [sha1('notes')],
      })
      .on('PUT', `${api}/deploys/dep-1/files/docs/read%20me.txt`, {})
      .on('GET', `${api}/deploys/dep-1`, { id: 'dep-1', state: 'processing' })
      .on('GET', `${api}/deploys/dep-1`, { id: 'dep-1', state: 'ready' })
      .on('GET', `${api}/sites/site-1`, {
        id: 'site-1',
        name: 'my-site',
        ssl_url: 'https://www.example.test',
        custom_domain: 'www.example.test',
      })
      .on('GET', 'https://www.example.test/', new Response('<h1>hi</h1>'));
    const run = context();

    const result = await netlify.deploy(
      credential,
      { name: 'my-site', files: [index, copy, spaced], spa: false, projectRef: null },
      run,
    );

    expect(result).toEqual({
      projectRef: 'site-1',
      name: 'my-site',
      url: 'https://my-site.netlify.app',
      customDomain: 'www.example.test',
      deployId: 'dep-1',
    });
    expect(platform.pending()).toEqual([]);
    expect(jsonBody(platform.calls[0]!)).toEqual({ name: 'my-site' });
    expect(jsonBody(platform.calls[1]!)).toEqual({
      files: {
        '/index.html': sha1('<h1>hi</h1>'),
        '/copy/index.html': sha1('<h1>hi</h1>'),
        '/docs/read me.txt': sha1('notes'),
      },
      async: true,
    });
    const upload = platform.calls[3]!;
    expect(upload.headers['content-type']).toBe('application/octet-stream');
    expect(upload.headers.authorization).toBe('Bearer fake-netlify-token');
    expect(Buffer.from(upload.body as Uint8Array).toString()).toBe('notes');
    expect(run.stages).toEqual(['上传文件 1/1', '等待平台发布']);
  });

  it('keeps the netlify.app address until the custom domain opens', async () => {
    const platform = fakePlatform()
      .on('GET', `${api}/sites/site-1`, { id: 'site-1', name: 'my-site' })
      .on('POST', `${api}/sites/site-1/deploys`, { id: 'dep-3', state: 'ready', required: [] })
      .on('GET', `${api}/deploys/dep-3`, { id: 'dep-3', state: 'ready', required: [] })
      .on('GET', `${api}/sites/site-1`, {
        id: 'site-1',
        name: 'my-site',
        custom_domain: 'www.example.test',
      })
      .on('GET', 'https://www.example.test/', () => {
        throw new TypeError('getaddrinfo ENOTFOUND www.example.test');
      });

    const result = await netlify.deploy(
      credential,
      { name: 'my-site', files: [index], spa: false, projectRef: 'site-1' },
      context(),
    );

    expect(result.url).toBe('https://my-site.netlify.app');
    expect(result.customDomain).toBeNull();
    expect(platform.pending()).toEqual([]);
  });

  it('updates an existing site in place and reports a failed deploy verbatim', async () => {
    fakePlatform()
      .on('GET', `${api}/sites/site-1`, { id: 'site-1', name: 'my-site' })
      .on('POST', `${api}/sites/site-1/deploys`, { id: 'dep-2', state: 'prepared', required: [] })
      .on('GET', `${api}/deploys/dep-2`, {
        id: 'dep-2',
        state: 'error',
        error_message: 'Build exceeded quota',
      });

    await expect(
      netlify.deploy(
        credential,
        { name: 'my-site', files: [index], spa: false, projectRef: 'site-1' },
        context(),
      ),
    ).rejects.toMatchObject({
      failure: { provider: 'netlify', code: 'error', message: 'Build exceeded quota' },
    });
  });

  it('surfaces a name conflict from site creation as a platform error', async () => {
    fakePlatform().on(
      'POST',
      `${api}/sites`,
      () =>
        new Response(JSON.stringify({ code: 422, message: 'subdomain must be unique' }), {
          status: 422,
        }),
    );
    await expect(
      netlify.deploy(
        credential,
        { name: 'taken', files: [index], spa: false, projectRef: null },
        context(),
      ),
    ).rejects.toMatchObject({
      failure: { status: 422, code: '422', message: 'subdomain must be unique', retryable: false },
    });
  });
});

describe('local deploy throttle', () => {
  it('allows three deploys per minute and a hundred per day', () => {
    const start = Date.UTC(2026, 11, 16);
    for (let index = 0; index < 3; index++) reserveNetlifyDeploy(start);
    expect(() => reserveNetlifyDeploy(start)).toThrow('每分钟');
    try {
      reserveNetlifyDeploy(start);
    } catch (error) {
      expect(error).toMatchObject({
        failure: { code: 'LOCAL_RATE_LIMIT', retryable: true },
      });
    }
    resetNetlifyRateLimit();
    for (let index = 0; index < 100; index++) reserveNetlifyDeploy(start + index * 60_001);
    expect(() => reserveNetlifyDeploy(start + 101 * 60_001)).toThrow('每天');
    expect(() => reserveNetlifyDeploy(start + 24 * 60 * 60_000 + 1)).not.toThrow();
  });

  it('stops before creating a site once the minute is used up', async () => {
    const now = Date.now();
    for (let index = 0; index < 3; index++) reserveNetlifyDeploy(now);
    const platform = fakePlatform();
    await expect(
      netlify.deploy(
        credential,
        { name: 'my-site', files: [index], spa: false, projectRef: null },
        context(),
      ),
    ).rejects.toMatchObject({ failure: { code: 'LOCAL_RATE_LIMIT' } });
    expect(platform.calls).toEqual([]);
  });
});

it('verifies the token, finds a same-named site and treats a missing site as removed', async () => {
  const signal = new AbortController().signal;
  fakePlatform()
    .on('GET', `${api}/user`, { id: 'user-1' })
    .on('GET', `${api}/sites?name=my-site&filter=all&per_page=100`, [
      { id: 'site-0', name: 'my-site-old' },
      { id: 'site-1', name: 'my-site' },
    ])
    .on('GET', `${api}/sites?name=free&filter=all&per_page=100`, [{ id: 'site-2', name: 'free-2' }])
    .on('DELETE', `${api}/sites/gone`, () => new Response('Not Found', { status: 404 }))
    .on('DELETE', `${api}/sites/live`, () => new Response(null, { status: 204 }));
  await netlify.verify(credential, signal);
  expect(await netlify.exists(credential, 'my-site', signal)).toBe(true);
  expect(await netlify.exists(credential, 'free', signal)).toBe(false);
  expect(await netlify.remove(credential, 'gone', signal)).toBe('missing');
  expect(await netlify.remove(credential, 'live', signal)).toBe('removed');
});
