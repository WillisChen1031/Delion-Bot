'use strict';
const { text, wrap } = require('./common.cjs');
const hosts = [
  '.netlify.app',
  '.vercel.app',
  '.workers.dev',
  '.edgeone.app',
  '.edgeone.cool',
  '.edgeone.run',
  '.edgeone.site',
  '.example.com',
];
let visits;
function reset() {
  visits = [];
}
reset();
const page = (host) =>
  text(200, `<!doctype html><title>${host}</title><h1>Delion Bot 发布测试</h1>`, 'text/html');
function answer(request, url) {
  const host = url.hostname.toLowerCase();
  if (request.method !== 'GET' && request.method !== 'HEAD') return text(405, 'Method Not Allowed');
  if (host.endsWith('.netlify.app')) {
    const name = host.slice(0, -'.netlify.app'.length).split('--').at(-1);
    return name.startsWith('private-')
      ? text(401, 'Unauthorized: this project is private to its team.')
      : page(host);
  }
  if (host.endsWith('.vercel.app')) {
    if (host.endsWith('-fake-team.vercel.app'))
      return new Response(null, {
        status: 307,
        headers: {
          Location: `https://vercel.com/sso-api?url=${encodeURIComponent(url.href)}`,
        },
      });
    return page(host);
  }
  if (host.endsWith('.edgeone.cool')) {
    const signed = url.searchParams.has('eo_token') && url.searchParams.has('eo_time');
    return signed ? page(host) : text(401, '{"code":"Unauthorized"}', 'application/json');
  }
  return page(host);
}
async function dispatch(request, url) {
  const response = answer(request, url);
  visits.push({
    host: url.hostname,
    path: url.pathname,
    signed: url.searchParams.has('eo_token'),
    status: response.status,
    cookie: request.headers.has('cookie'),
    authorization: request.headers.has('authorization'),
  });
  return response;
}
function inspect() {
  return visits;
}
module.exports = { hosts, handle: wrap('sites', dispatch), reset, inspect };
