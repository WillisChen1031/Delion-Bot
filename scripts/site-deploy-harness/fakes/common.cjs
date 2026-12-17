'use strict';
const { createHash, randomBytes, randomUUID } = require('node:crypto');
const hex = (bytes) => randomBytes(bytes).toString('hex');
const sha1 = (data) => createHash('sha1').update(data).digest('hex');
const sha256 = (data) => createHash('sha256').update(data).digest('hex');
const md5 = (data) => createHash('md5').update(data).digest('hex');
const nowSeconds = () => Math.floor(Date.now() / 1e3);
const iso = () => new Date().toISOString();
function json(status, body, headers = {}) {
  const empty = body === void 0 || status === 204;
  return new Response(empty ? null : JSON.stringify(body), {
    status,
    headers: empty ? headers : { 'Content-Type': 'application/json; charset=utf-8', ...headers },
  });
}
function text(status, body, contentType = 'text/plain; charset=utf-8', headers = {}) {
  return new Response(body, { status, headers: { 'Content-Type': contentType, ...headers } });
}
function bearer(request) {
  const value = request.headers.get('authorization') ?? '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : null;
}
const isBadToken = (token) => !token || token.endsWith('bad-token');
function injection(name) {
  const match = /^err-(quota|server|timeout|badtoken)(?:-|$)/.exec(String(name ?? ''));
  return match ? match[1] : null;
}
function hang(signal, capMs = 10 * 6e4) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new DOMException('This operation was aborted', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve('cap');
    }, capMs);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
async function readJson(request) {
  const body = await request.text();
  if (!body) return {};
  try {
    return JSON.parse(body);
  } catch {
    return void 0;
  }
}
function wrap(platform, dispatch) {
  return async function handle(request, url, log) {
    const action =
      platform === 'teo'
        ? (request.headers.get('x-tc-action') ?? void 0)
        : platform === 'edgeone' && request.method === 'POST'
          ? await request
              .clone()
              .json()
              .then((body) => body?.Action)
              .catch(() => void 0)
          : void 0;
    const entry = {
      platform,
      method: request.method,
      path: url.pathname,
      ...(action ? { action } : {}),
    };
    let response;
    try {
      response = await dispatch(request, url);
    } catch (error) {
      if (request.signal?.aborted) {
        log?.({ ...entry, status: 'aborted' });
        throw error;
      }
      response = json(500, { fake_bug: `fake ${platform} failed: ${error?.message ?? error}` });
    }
    log?.({ ...entry, status: response.status });
    return response;
  };
}
const omit = (value, keys) =>
  Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));

module.exports = {
  omit,
  bearer,
  hang,
  hex,
  injection,
  iso,
  isBadToken,
  json,
  md5,
  nowSeconds,
  randomUUID,
  readJson,
  sha1,
  sha256,
  text,
  wrap,
};
