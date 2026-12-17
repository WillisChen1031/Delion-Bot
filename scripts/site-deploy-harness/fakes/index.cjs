'use strict';
const { json } = require('./common.cjs');
const cloudflare = require('./cloudflare.cjs');
const netlify = require('./netlify.cjs');
const vercel = require('./vercel.cjs');
const edgeone = require('./edgeone.cjs');
const teo = require('./teo.cjs');
const sites = require('./sites.cjs');
const dns = require('./dns.cjs');
const platforms = { cloudflare, netlify, vercel, edgeone, teo, sites };
const platformDomains = [
  'netlify.com',
  'netlify.app',
  'vercel.com',
  'vercel.app',
  'cloudflare.com',
  'workers.dev',
  'edgeone.ai',
  'edgeone.app',
  'edgeone.cool',
  'edgeone.run',
  'edgeone.site',
  'example.com',
  'tencent.com',
  'tencentcloudapi.com',
  'myqcloud.com',
  'qcloud.com',
];
const matches = (host, entry) => (entry.startsWith('.') ? host.endsWith(entry) : host === entry);
const underPlatform = (host) =>
  platformDomains.some((domain) => host === domain || host.endsWith(`.${domain}`));
function covers(name) {
  const host = name.toLowerCase();
  return (
    Object.values(platforms).some((fake) => fake.hosts.some((entry) => matches(host, entry))) ||
    dns.ours(host) ||
    underPlatform(host)
  );
}
async function route(request, log = () => {}) {
  const url = new URL(request.url);
  const host = url.hostname.toLowerCase();
  const platform = Object.values(platforms).find((fake) =>
    fake.hosts.some((entry) => matches(host, entry)),
  );
  if (platform) return platform.handle(request, url, log);
  if (dns.ours(host)) return dns.handle(request, url, log);
  if (!underPlatform(host)) return null;
  log({ platform: 'blocked', method: request.method, path: url.pathname, status: 503 });
  return json(503, { message: `Blocked in test: no fake answers ${host}` });
}
function reset() {
  for (const fake of Object.values(platforms)) fake.reset();
  dns.reset();
}
function inspect() {
  return {
    ...Object.fromEntries(Object.entries(platforms).map(([name, fake]) => [name, fake.inspect()])),
    dns: dns.inspect(),
  };
}
module.exports = { route, covers, reset, inspect, platforms, platformDomains };
