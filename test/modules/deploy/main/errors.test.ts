import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostPorts } from '../../../../src/core/ports';
import {
  plainCredentialRefusal,
  DeployError,
  failureOutcome,
  localFailure,
  networkFailure,
  plainNetwork,
  platformFailure,
} from '../../../../src/modules/deploy/main/errors';
import { json, send, type ErrorReader } from '../../../../src/modules/deploy/main/http';

const withCode = (code: string, message = 'fetch failed') =>
  Object.assign(new TypeError(message), { cause: Object.assign(new Error(code), { code }) });

describe('networkFailure', () => {
  it('marks timeouts, resets and DNS hiccups as retryable', () => {
    const timeout = new DOMException('The operation timed out.', 'TimeoutError');
    expect(networkFailure('vercel', 'upload', timeout).failure.retryable).toBe(true);
    for (const code of ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'])
      expect(networkFailure('netlify', 'deploy', withCode(code, 'boom')).failure).toMatchObject({
        code,
        retryable: true,
        status: null,
      });
    expect(networkFailure(null, 'x', new TypeError('fetch failed')).failure.retryable).toBe(true);
    expect(
      networkFailure(null, 'x', new Error('net::ERR_CONNECTION_RESET')).failure.retryable,
    ).toBe(true);
  });

  it('keeps certificate problems and unknown errors non-retryable and passes messages through', () => {
    const cert = networkFailure('edgeone', 'upload', new Error('net::ERR_CERT_DATE_INVALID'));
    expect(cert.failure).toMatchObject({ retryable: false, message: 'net::ERR_CERT_DATE_INVALID' });
    expect(
      networkFailure(null, 'x', new Error('net::ERR_SSL_PROTOCOL_ERROR')).failure.retryable,
    ).toBe(false);
    expect(networkFailure(null, 'x', withCode('EACCES', 'denied')).failure.retryable).toBe(false);
    const original = localFailure('validate', 'already mapped');
    expect(networkFailure('vercel', 'deploy', original)).toBe(original);
  });
});

it('maps platform statuses: 408, 429 and 5xx gateways retry, the rest do not', () => {
  for (const status of [408, 429, 500, 502, 503, 504])
    expect(platformFailure('cloudflare', 'upload', status, null, 'x').failure.retryable).toBe(true);
  for (const status of [400, 401, 403, 404, 409, 422])
    expect(platformFailure('cloudflare', 'upload', status, null, 'x').failure.retryable).toBe(
      false,
    );
});

it('turns any thrown value into a structured outcome', () => {
  expect(failureOutcome(new Error('weird'), 'netlify', 'deploy')).toEqual({
    ok: false,
    error: {
      provider: 'netlify',
      stage: 'deploy',
      status: null,
      code: null,
      message: 'weird',
      retryable: false,
    },
  });
});

describe('send', () => {
  const fetch = vi.mocked(hostPorts().network.fetch);
  const reader: ErrorReader = (body) => {
    const value = body as { error?: { code: string; message: string } } | null;
    return { code: value?.error?.code ?? null, message: value?.error?.message ?? '' };
  };
  const endpoint = { provider: 'vercel' as const, stage: 'deploy' };

  afterEach(() => fetch.mockReset());

  it('passes the platform error code and message through verbatim', async () => {
    fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ error: { code: 'forbidden', message: 'Not authorized' } }), {
        status: 403,
      }),
    );
    const error = await send(endpoint, 'https://api.example.test', {}, reader).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(DeployError);
    expect((error as DeployError).failure).toEqual({
      provider: 'vercel',
      stage: 'deploy',
      status: 403,
      code: 'forbidden',
      message: 'Not authorized',
      retryable: false,
    });
  });

  it('falls back to the response text, then to the status line', async () => {
    fetch.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(send(endpoint, 'https://a.test', {}, reader)).rejects.toMatchObject({
      failure: { status: 502, message: '<html>Bad gateway</html>', retryable: true },
    });
    fetch.mockResolvedValueOnce(new Response(null, { status: 429 }));
    await expect(send(endpoint, 'https://a.test', {}, reader)).rejects.toMatchObject({
      failure: { status: 429, message: 'HTTP 429', retryable: true },
    });
  });

  it('wraps network errors and stops at a user abort', async () => {
    fetch.mockRejectedValueOnce(withCode('ECONNRESET'));
    await expect(send(endpoint, 'https://a.test', {}, reader)).rejects.toMatchObject({
      failure: { code: 'ECONNRESET', retryable: true },
    });
    const controller = new AbortController();
    controller.abort(new Error('stopped by user'));
    fetch.mockRejectedValueOnce(new DOMException('aborted', 'AbortError'));
    await expect(
      send({ ...endpoint, signal: controller.signal }, 'https://a.test', {}, reader),
    ).rejects.toThrow('stopped by user');
  });

  it('parses JSON bodies and empty responses', async () => {
    fetch.mockResolvedValueOnce(new Response('{"id":"d1"}'));
    expect(await json(endpoint, 'https://a.test', {}, reader)).toEqual({ id: 'd1' });
    fetch.mockResolvedValueOnce(new Response(''));
    expect(await json(endpoint, 'https://a.test', {}, reader)).toBeNull();
  });
});

describe('plainCredentialRefusal', () => {
  it('says in plain words why Cloudflare refused the token or the Account ID', () => {
    const headers = platformFailure('cloudflare', 'verify', 400, '6003', 'Invalid request headers');
    expect(plainCredentialRefusal(headers.failure, 'cloudflare')).toBe(
      'Cloudflare 不接受这个 Token：可能没复制完整、已过期、已删除，或缺少上面列出的权限。（Cloudflare 原文：Invalid request headers）',
    );
    const route = platformFailure('cloudflare', 'verify', 400, '7003', 'Could not route to /x');
    expect(plainCredentialRefusal(route.failure, 'cloudflare')).toMatch(
      /^Cloudflare 找不到这个 Account ID.*（Cloudflare 原文：Could not route to \/x）$/,
    );
    const lookup = platformFailure('cloudflare', 'accounts', 403, '10000', 'Authentication error');
    expect(plainCredentialRefusal(lookup.failure, 'cloudflare', true)).toBe(
      'Token 无效，或没有「帐户设置 · 读取」权限',
    );
  });

  it('covers the other platforms and leaves network, local and server errors alone', () => {
    const denied = platformFailure('netlify', 'verify', 401, null, 'Access Denied');
    expect(plainCredentialRefusal(denied.failure, 'netlify')).toMatch(/^Netlify 不接受这个 Token/);
    expect(
      plainCredentialRefusal(
        networkFailure('vercel', 'verify', withCode('ECONNRESET')).failure,
        'vercel',
      ),
    ).toBeNull();
    expect(
      plainCredentialRefusal(localFailure('verify', 'no subdomain').failure, 'cloudflare'),
    ).toBeNull();
    expect(
      plainCredentialRefusal(
        platformFailure('vercel', 'verify', 500, null, 'boom').failure,
        'vercel',
      ),
    ).toBeNull();
  });
});

describe('plainNetwork', () => {
  it('says what a network error means and keeps the code', () => {
    expect(plainNetwork('net::ERR_NAME_NOT_RESOLVED')).toBe(
      '域名还解析不到地址，net::ERR_NAME_NOT_RESOLVED',
    );
    expect(plainNetwork('net::ERR_CERT_COMMON_NAME_INVALID')).toBe(
      'https 证书上的域名对不上，多半还在用平台的共享证书，net::ERR_CERT_COMMON_NAME_INVALID',
    );
    expect(plainNetwork('net::ERR_INVALID_ARGUMENT')).toBe(
      '请求没能从这台电脑发出去，net::ERR_INVALID_ARGUMENT',
    );
    expect(plainNetwork('getaddrinfo ENOTFOUND example.test')).toBe(
      '域名还解析不到地址，ENOTFOUND',
    );
    expect(plainNetwork('something odd')).toBe('something odd');
  });

  it('does not retry a request Electron refused to send', () => {
    expect(
      networkFailure(null, 'x', new Error('net::ERR_INVALID_ARGUMENT')).failure.retryable,
    ).toBe(false);
  });
});
