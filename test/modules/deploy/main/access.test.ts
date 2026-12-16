import { beforeEach, describe, expect, it } from 'vitest';
import { probe, siteAccessAfterDeploy } from '../../../../src/modules/deploy/main/access';
import { provideTestHostPorts } from '../../../core/host-mock';
import { fakePlatform, memoryDatabase } from './fake-platform';

const signal = () => new AbortController().signal;
const status =
  (code: number, headers: Record<string, string> = {}) =>
  () =>
    new Response(code >= 300 && code < 400 ? null : 'page', { status: code, headers });

beforeEach(() => {
  const db = memoryDatabase();
  provideTestHostPorts({ database: () => db });
});

describe('probe', () => {
  it('opens the address without cookies and follows redirects on the same site', async () => {
    const platform = fakePlatform()
      .on('GET', 'https://site.netlify.app/', status(301, { location: '/en/' }))
      .on('GET', 'https://site.netlify.app/en/', status(200));
    expect(await probe('https://site.netlify.app', signal())).toEqual({
      kind: 'public',
      status: 200,
      detail: '返回 200',
    });
    expect(platform.pending()).toEqual([]);
  });

  it('counts a redirect to a platform login page as closed to visitors', async () => {
    fakePlatform().on(
      'GET',
      'https://site-team.vercel.app/',
      status(307, {
        location: 'https://vercel.com/sso-api?url=https%3A%2F%2Fsite-team.vercel.app',
      }),
    );
    expect(await probe('https://site-team.vercel.app', signal())).toMatchObject({
      kind: 'restricted',
      detail: '跳转到 vercel.com 登录',
    });
  });

  it('counts 401 as closed and retries a fresh deployment that still answers 404', async () => {
    fakePlatform().on('GET', 'https://a.netlify.app/', status(401));
    expect(await probe('https://a.netlify.app', signal(), { waitMs: 0 })).toMatchObject({
      kind: 'restricted',
      status: 401,
    });
    const platform = fakePlatform()
      .on('GET', 'https://b.netlify.app/', status(404))
      .on('GET', 'https://b.netlify.app/', status(200));
    expect(await probe('https://b.netlify.app', signal(), { waitMs: 0 })).toMatchObject({
      kind: 'public',
    });
    expect(platform.pending()).toEqual([]);
  });

  it('reports what it could not check without retrying network failures', async () => {
    const platform = fakePlatform();
    expect(await probe('https://c.workers.dev', signal(), { waitMs: 0 })).toMatchObject({
      kind: 'unchecked',
      status: null,
    });
    expect(platform.calls).toHaveLength(1);
    expect(await probe('not a url', signal())).toMatchObject({ kind: 'unchecked' });
  });

  it('says a redirect it could not follow is unchecked rather than closed', async () => {
    fakePlatform().on('GET', 'https://c.workers.dev/', () => {
      throw new Error('net::ERR_FAILED: Redirect was cancelled');
    });
    expect(await probe('https://c.workers.dev', signal(), { waitMs: 0 })).toEqual({
      kind: 'unchecked',
      status: null,
      detail: '网址会跳转到别处，没法确认跳到哪里',
    });
  });
});

describe('siteAccessAfterDeploy', () => {
  it('explains a private Netlify project with where to make it public', async () => {
    fakePlatform().on('GET', 'https://site.netlify.app/', status(401));
    const access = await siteAccessAfterDeploy(
      'netlify',
      'https://site.netlify.app',
      undefined,
      signal(),
      0,
    );
    expect(access).toMatchObject({ kind: 'restricted', checked: true });
    expect(access.note).toContain('返回 401');
    expect(access.note).toContain('Project visibility');
  });

  it('keeps what the platform settings already decide and does not open the address', async () => {
    const platform = fakePlatform();
    const access = await siteAccessAfterDeploy(
      'edgeone',
      'https://site.edgeone.app',
      { kind: 'regional', checked: false, note: '中国大陆网络下打开会返回 401' },
      signal(),
    );
    expect(access).toMatchObject({ kind: 'regional', checked: false });
    expect(platform.calls).toEqual([]);
  });

  it('confirms a preview-only site when the plain address answers 401', async () => {
    fakePlatform().on('GET', 'https://site.edgeone.run/', status(401));
    const access = await siteAccessAfterDeploy(
      'edgeone-china',
      'https://site.edgeone.run',
      { kind: 'preview', checked: false, note: '只能用预览链接' },
      signal(),
    );
    expect(access).toMatchObject({ kind: 'preview', checked: true, note: '只能用预览链接' });
  });

  it('calls a preview-only site public when the plain address opens without a link', async () => {
    fakePlatform().on('GET', 'https://site.edgeone.app/', status(200));
    const access = await siteAccessAfterDeploy(
      'edgeone',
      'https://site.edgeone.app',
      { kind: 'preview', checked: false, note: '只能用预览链接' },
      signal(),
    );
    expect(access).toMatchObject({ kind: 'public', checked: true });
  });

  it('keeps the preview rule unconfirmed when this computer cannot reach the address', async () => {
    fakePlatform();
    const access = await siteAccessAfterDeploy(
      'edgeone',
      'https://site.edgeone.app',
      { kind: 'preview', checked: false, note: '只能用预览链接' },
      signal(),
    );
    expect(access).toMatchObject({ kind: 'preview', checked: false, note: '只能用预览链接' });
  });

  it('falls back to the platform settings when this computer cannot reach the address', async () => {
    fakePlatform();
    const access = await siteAccessAfterDeploy(
      'vercel',
      'https://site.vercel.app',
      { kind: 'public', checked: false, note: '按 Vercel 项目设置，正式地址不需要登录。' },
      signal(),
    );
    expect(access).toMatchObject({ kind: 'public', checked: false });
    expect(access.note).toMatch(/^按 Vercel 项目设置，正式地址不需要登录。这台电脑没能打开它确认/);
  });

  it('says so plainly when nothing could be checked', async () => {
    fakePlatform();
    const access = await siteAccessAfterDeploy(
      'cloudflare',
      'https://site.workers.dev',
      undefined,
      signal(),
    );
    expect(access).toMatchObject({ kind: 'unchecked', checked: false });
    expect(access.note).toContain('无法确认访客能否打开');
  });
});
