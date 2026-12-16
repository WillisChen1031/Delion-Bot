import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hostPorts } from '../../../../src/core/ports';
import {
  CREDENTIALS_NAMESPACE,
  credentialFor,
  credentialStatus,
  DEFAULT_NAMESPACE,
  removeCredential,
  resolveProvider,
  saveCredential,
  setDefaultProvider,
} from '../../../../src/modules/deploy/main/credentials';

const accept = vi.fn(async () => {});

beforeEach(() => {
  hostPorts().secrets.remove(CREDENTIALS_NAMESPACE);
  hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  accept.mockClear();
});

describe('saveCredential', () => {
  it('verifies before saving, drops empty optional fields and sets the first platform as default', async () => {
    const { status } = await saveCredential(
      { provider: 'vercel', token: 'fake-vercel-token', teamId: '' },
      accept,
    );
    expect(accept).toHaveBeenCalledWith('vercel', { token: 'fake-vercel-token' });
    expect(status).toEqual({
      configured: {
        cloudflare: false,
        netlify: false,
        vercel: true,
        edgeone: false,
        'edgeone-china': false,
      },
      defaultProvider: 'vercel',
    });
    expect(credentialFor('vercel')).toEqual({ token: 'fake-vercel-token' });
  });

  it('saves nothing when the read-only check fails', async () => {
    const reject = vi.fn(async () => {
      throw new Error('Invalid token');
    });
    await expect(
      saveCredential({ provider: 'netlify', token: 'fake-bad' }, reject),
    ).rejects.toThrow('Invalid token');
    expect(hostPorts().secrets.read(CREDENTIALS_NAMESPACE)).toBeNull();
    expect(credentialStatus().configured.netlify).toBe(false);
  });

  it('saves a token that lacks a required permission and returns what is missing', async () => {
    const gap = { name: 'permission', need: 'need', why: 'why', required: true };
    const reject = vi.fn(async () => {
      throw new Error('Forbidden');
    });
    const saved = await saveCredential(
      { provider: 'netlify', token: 'fake-netlify' },
      reject,
      async () => [gap],
    );
    expect(saved).toMatchObject({ gaps: [gap] });
    expect(saved.status.configured.netlify).toBe(true);
    await expect(
      saveCredential({ provider: 'vercel', token: 'fake-vercel' }, reject, async () => [
        { ...gap, required: false },
      ]),
    ).rejects.toThrow('Forbidden');
    expect(credentialStatus().configured.vercel).toBe(false);
  });

  it('rejects incomplete input before calling the platform', async () => {
    await expect(
      saveCredential({ provider: 'cloudflare', apiToken: 'fake', accountId: '' } as never, accept),
    ).rejects.toThrow();
    expect(accept).not.toHaveBeenCalled();
  });
});

it('keeps the default on a configured platform and clears it when that credential goes', async () => {
  await saveCredential({ provider: 'netlify', token: 'fake-netlify' }, accept);
  await saveCredential(
    { provider: 'edgeone-china', token: 'fake-edgeone', area: 'mainland' },
    accept,
  );
  expect(credentialStatus().defaultProvider).toBe('netlify');
  expect(() => setDefaultProvider('vercel')).toThrow('Vercel');
  expect(setDefaultProvider('edgeone-china').defaultProvider).toBe('edgeone-china');
  expect(removeCredential('edgeone-china')).toEqual({
    configured: {
      cloudflare: false,
      netlify: true,
      vercel: false,
      edgeone: false,
      'edgeone-china': false,
    },
    defaultProvider: null,
  });
  removeCredential('netlify');
  expect(hostPorts().secrets.read(CREDENTIALS_NAMESPACE)).toBeNull();
});

it('reads an EdgeOne credential saved before the split as the international site', () => {
  hostPorts().secrets.write(
    CREDENTIALS_NAMESPACE,
    JSON.stringify({ edgeone: { token: 'fake-edgeone', site: 'global', area: 'overseas' } }),
  );
  expect(credentialFor('edgeone')).toEqual({ token: 'fake-edgeone', area: 'overseas' });
  expect(credentialStatus().configured['edgeone-china']).toBe(false);
});

describe('resolveProvider', () => {
  it('tells the model to send the user to settings and never to ask for a token', () => {
    expect(() => resolveProvider()).toThrow('设置 › 网站发布');
    expect(() => resolveProvider()).toThrow('不要向用户索要 Token');
    expect(() => credentialFor('cloudflare')).toThrow('设置 › 网站发布');
    expect(() => resolveProvider('github-pages')).toThrow('provider 只能是');
  });

  it('uses the requested platform, then the default, then the only configured one', async () => {
    await saveCredential({ provider: 'netlify', token: 'fake-netlify' }, accept);
    expect(resolveProvider()).toBe('netlify');
    setDefaultProvider(null);
    expect(resolveProvider()).toBe('netlify');
    await saveCredential({ provider: 'vercel', token: 'fake-vercel' }, accept);
    setDefaultProvider(null);
    expect(() => resolveProvider()).toThrow('没有默认平台');
    expect(resolveProvider('vercel')).toBe('vercel');
    expect(() => resolveProvider('cloudflare')).toThrow('Cloudflare');
  });
});

it('never stores credentials anywhere but the secrets port', async () => {
  await saveCredential({ provider: 'vercel', token: 'fake-vercel-token' }, accept);
  expect(JSON.stringify(credentialStatus())).not.toContain('fake-vercel-token');
});
