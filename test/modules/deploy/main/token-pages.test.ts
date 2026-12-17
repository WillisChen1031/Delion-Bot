import { describe, expect, it, vi } from 'vitest';

const openExternal = vi.hoisted(() => vi.fn(async (_url: string) => {}));
vi.mock('electron', () => ({ shell: { openExternal } }));

const { openCertificateKeyPage, openTokenPage } =
  await import('../../../../src/modules/deploy/main/token-pages');

type Input = Parameters<typeof openTokenPage>[0];

async function opened(input: Input) {
  openExternal.mockClear();
  await openTokenPage(input);
  expect(openExternal).toHaveBeenCalledTimes(1);
  return new URL(openExternal.mock.calls[0]![0]);
}

describe('openTokenPage', () => {
  it('opens a fixed https page on each platform’s own dashboard', async () => {
    const cases: [Input, string][] = [
      ['cloudflare', 'dash.cloudflare.com'],
      ['netlify', 'app.netlify.com'],
      ['vercel', 'vercel.com'],
      ['edgeone', 'console.tencentcloud.com'],
      ['edgeone-china', 'console.cloud.tencent.com'],
    ];
    for (const [input, host] of cases) {
      const url = await opened(input);
      expect(url.protocol).toBe('https:');
      expect(url.host).toBe(host);
    }
  });

  it('prefills the Cloudflare token form with the permissions publishing needs', async () => {
    const url = await opened('cloudflare');
    expect(url.pathname).toBe('/profile/api-tokens');
    expect(JSON.parse(url.searchParams.get('permissionGroupKeys')!)).toEqual([
      { key: 'workers_scripts', type: 'edit' },
      { key: 'account_settings', type: 'read' },
      { key: 'workers_routes', type: 'edit' },
      { key: 'zone', type: 'read' },
    ]);
    expect(url.searchParams.get('accountId')).toBe('*');
    expect(url.searchParams.get('zoneId')).toBe('all');
  });

  it('opens the Netlify create form itself', async () => {
    const url = await opened('netlify');
    expect(url.pathname).toBe('/user/applications/personal');
  });
});

describe('openCertificateKeyPage', () => {
  it('opens Tencent Cloud access management on the site the EdgeOne token belongs to', async () => {
    const cases: [Parameters<typeof openCertificateKeyPage>[0], string][] = [
      ['edgeone', 'https://console.tencentcloud.com/cam'],
      ['edgeone-china', 'https://console.cloud.tencent.com/cam'],
    ];
    for (const [input, page] of cases) {
      openExternal.mockClear();
      await openCertificateKeyPage(input);
      expect(openExternal).toHaveBeenCalledWith(page);
    }
  });
});
