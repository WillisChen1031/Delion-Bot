'use strict';
const {
  bearer,
  hang,
  hex,
  injection,
  iso,
  isBadToken,
  json,
  nowSeconds,
  randomUUID,
  readJson,
  sha1,
  text,
  wrap,
  omit,
} = require('./common.cjs');
const dns = require('./dns.cjs');
const hosts = ['api.netlify.com'];
const API = '/api/v1';
let sites;
let deploys;
let stored;
function makeSite(name) {
  const id = randomUUID();
  const at = iso();
  const custom = name.endsWith('-test') ? `${name}.example.com` : null;
  const primary = custom ?? `${name}.netlify.app`;
  return {
    id,
    site_id: id,
    name,
    state: 'current',
    plan: 'nf_team_dev',
    custom_domain: custom,
    domain_aliases: [],
    default_domain: `${name}.netlify.app`,
    url: `http://${primary}`,
    ssl_url: `https://${primary}`,
    admin_url: `https://app.netlify.com/projects/${name}`,
    deploy_url: `http://main--${name}.netlify.app`,
    ssl: Boolean(custom),
    force_ssl: null,
    managed_dns: false,
    account_slug: 'fake-team',
    account_name: 'Fake team',
    published_deploy: null,
    created_at: at,
    updated_at: at,
  };
}
function reset() {
  sites = new Map();
  deploys = new Map();
  stored = new Map();
  const seed = makeSite('already-there');
  sites.set(seed.id, seed);
}
reset();
const zones = [
  { id: 'fake-dns-zone-nf', name: 'nf.harness.test', dns_servers: ['dns1.p01.nsone.net'] },
];
const covered = (host) =>
  zones.some((zone) => host === zone.name || host.endsWith(`.${zone.name}`));
const hostnames = (site) => [site.custom_domain, ...(site.domain_aliases ?? [])].filter(Boolean);
function claim(site) {
  for (const host of hostnames(site))
    if (dns.ours(host)) dns.point(host, 'netlify', { automatic: covered(host) });
}
async function patchSite(site, request) {
  const body = await readJson(request);
  if (!body) return error(400, 'Body is not valid JSON');
  const wanted = [
    ...(typeof body.custom_domain === 'string' ? [body.custom_domain] : []),
    ...(Array.isArray(body.domain_aliases) ? body.domain_aliases : []),
  ];
  const clash = wanted.find((host) =>
    [...sites.values()].some((other) => other.id !== site.id && hostnames(other).includes(host)),
  );
  if (clash)
    return json(422, {
      code: 422,
      message: `Validation failed: custom_domain ${clash} has already been taken`,
      errors: { custom_domain: ['has already been taken'] },
    });
  if (typeof body.custom_domain === 'string') {
    site.custom_domain = body.custom_domain;
    site.url = `http://${body.custom_domain}`;
    site.ssl_url = `https://${body.custom_domain}`;
  }
  if (Array.isArray(body.domain_aliases)) site.domain_aliases = body.domain_aliases;
  site.updated_at = iso();
  claim(site);
  return json(200, siteView(site));
}
const error = (status, message, headers) => json(status, { code: status, message }, headers);
const notFound = () => error(404, 'Not Found');
function findSite(ref) {
  const key = decodeURIComponent(ref);
  if (sites.has(key)) return sites.get(key);
  const name = key.endsWith('.netlify.app') ? key.slice(0, -'.netlify.app'.length) : key;
  return (
    [...sites.values()].find((site) => site.name === name || site.custom_domain === key) ?? null
  );
}
function siteView(site) {
  return omit(site, ['files', 'deploys']);
}
function deployView(deploy) {
  return omit(deploy, ['files', 'pending', 'siteId']);
}
async function injected(kind, request) {
  if (kind === 'quota')
    return error(429, 'API rate limit exceeded', {
      'X-RateLimit-Limit': '3',
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(nowSeconds() + 60),
    });
  if (kind === 'server')
    return text(
      502,
      '<html><head><title>502 Bad Gateway</title></head><body>502 Bad Gateway</body></html>',
      'text/html',
    );
  if (kind === 'badtoken') return error(401, 'Access Denied');
  if (kind === 'timeout') {
    await hang(request.signal);
    return text(504, 'Gateway Timeout (fake: waited 10 minutes)');
  }
  return null;
}
function publish(deploy) {
  deploy.state = 'ready';
  deploy.published_at = iso();
  deploy.updated_at = deploy.published_at;
  const site = sites.get(deploy.siteId);
  if (site) {
    site.published_deploy = { id: deploy.id, state: 'ready', published_at: deploy.published_at };
    site.updated_at = deploy.published_at;
    site.files = Object.keys(deploy.files);
    site.deploys = (site.deploys ?? 0) + 1;
  }
}
async function dispatch(request, url) {
  if (!url.pathname.startsWith(`${API}/`)) return notFound();
  const path = url.pathname.slice(API.length);
  const method = request.method;
  if (isBadToken(bearer(request))) return error(401, 'Access Denied');
  if (method === 'GET' && path === '/user')
    return json(200, {
      id: 'fake-user',
      uid: 'fake-user',
      full_name: 'Fake User',
      email: 'fake-user@example.com',
      site_count: sites.size,
    });
  if (method === 'GET' && path === '/accounts')
    return json(200, [
      {
        id: 'fake-team-id',
        name: 'Fake team',
        slug: 'fake-team',
        owner_ids: [bearer(request).includes('not-owner') ? 'someone-else' : 'fake-user'],
      },
    ]);
  if (method === 'GET' && path === '/dns_zones') return json(200, zones);
  if (path === '/sites') {
    if (method === 'GET') {
      const name = url.searchParams.get('name') ?? '';
      const perPage = Number(url.searchParams.get('per_page') ?? 100);
      return json(
        200,
        [...sites.values()]
          .filter((site) => site.name.includes(name))
          .slice(0, perPage)
          .map(siteView),
      );
    }
    if (method === 'POST') {
      const body = await readJson(request);
      if (body === void 0) return error(400, 'Body is not valid JSON');
      const name = body.name ?? `fake-${hex(4)}`;
      const failure = await injected(injection(name), request);
      if (failure) return failure;
      if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name))
        return json(422, {
          code: 422,
          message: 'Validation failed: subdomain is invalid',
          errors: { subdomain: ['is invalid'] },
        });
      if ([...sites.values()].some((site2) => site2.name === name))
        return json(422, {
          code: 422,
          message: 'Validation failed: subdomain must be unique',
          errors: { subdomain: ['must be unique'] },
        });
      const site = makeSite(name);
      sites.set(site.id, site);
      return json(201, siteView(site));
    }
  }
  let match = /^\/sites\/([^/]+)$/.exec(path);
  if (match) {
    const site = findSite(match[1]);
    if (!site) return notFound();
    if (method === 'GET') return json(200, siteView(site));
    if (method === 'PATCH') return patchSite(site, request);
    if (method === 'DELETE') {
      for (const host of hostnames(site)) dns.drop(host);
      sites.delete(site.id);
      stored.delete(site.id);
      for (const [id, deploy] of deploys) if (deploy.siteId === site.id) deploys.delete(id);
      return json(204);
    }
  }
  match = /^\/sites\/([^/]+)\/dns$/.exec(path);
  if (match && method === 'PUT') {
    const site = findSite(match[1]);
    if (!site) return notFound();
    const mine = zones.filter((zone) =>
      hostnames(site).some((host) => host === zone.name || host.endsWith(`.${zone.name}`)),
    );
    if (!mine.length) return error(422, 'No DNS zone in this account covers the site domains');
    site.managed_dns = true;
    return json(200, mine);
  }
  match = /^\/sites\/([^/]+)\/deploys$/.exec(path);
  if (match && method === 'POST') {
    const site = findSite(match[1]);
    if (!site) return notFound();
    const body = await readJson(request);
    const files = body?.files;
    if (!files || typeof files !== 'object' || !Object.keys(files).length)
      return error(422, 'files must map at least one path to its SHA1');
    for (const [path2, sha] of Object.entries(files)) {
      if (!path2.startsWith('/') || /[#?]/.test(path2) || !/^[0-9a-f]{40}$/.test(String(sha)))
        return error(422, `Invalid file entry ${path2}`);
    }
    const id = hex(12);
    const at = iso();
    const deploy = {
      id,
      site_id: site.id,
      siteId: site.id,
      name: site.name,
      state: 'preparing',
      url: site.url,
      ssl_url: site.ssl_url,
      admin_url: site.admin_url,
      deploy_url: `http://${id}--${site.name}.netlify.app`,
      deploy_ssl_url: `https://${id}--${site.name}.netlify.app`,
      required: [],
      error_message: null,
      context: 'production',
      created_at: at,
      updated_at: at,
      files,
      pending: new Set(),
    };
    deploys.set(id, deploy);
    if (body.async !== true) prepare(deploy);
    return json(200, deployView(deploy));
  }
  match = /^\/deploys\/([^/]+)$/.exec(path);
  if (match && method === 'GET') {
    const deploy = deploys.get(decodeURIComponent(match[1]));
    if (!deploy) return notFound();
    if (deploy.state === 'preparing') prepare(deploy);
    else if (
      deploy.state === 'uploaded' ||
      (deploy.state === 'prepared' && deploy.pending.size === 0)
    )
      deploy.state = 'processing';
    else if (deploy.state === 'processing') publish(deploy);
    return json(200, deployView(deploy));
  }
  match = /^\/deploys\/([^/]+)\/files\/(.+)$/.exec(path);
  if (match && method === 'PUT') {
    const deploy = deploys.get(decodeURIComponent(match[1]));
    if (!deploy) return notFound();
    const filePath = `/${match[2].split('/').map(decodeURIComponent).join('/')}`;
    const expected = deploy.files[filePath];
    if (!expected) return error(422, `${filePath} is not part of this deploy`);
    if (!['prepared', 'uploading', 'uploaded'].includes(deploy.state))
      return error(422, `Deploy is ${deploy.state}, files can no longer be uploaded`);
    const body = Buffer.from(await request.arrayBuffer());
    const sha = sha1(body);
    if (sha !== expected)
      return error(422, `SHA1 of ${filePath} does not match the deploy manifest`);
    const held = stored.get(deploy.siteId) ?? new Set();
    stored.set(deploy.siteId, held);
    held.add(sha);
    deploy.pending.delete(sha);
    deploy.state = deploy.pending.size ? 'uploading' : 'uploaded';
    deploy.updated_at = iso();
    return json(200, {
      id: filePath,
      path: filePath,
      sha,
      mime_type: request.headers.get('content-type'),
      size: body.length,
    });
  }
  return notFound();
}
function prepare(deploy) {
  const held = stored.get(deploy.siteId) ?? new Set();
  const required = [...new Set(Object.values(deploy.files))].filter((sha) => !held.has(sha));
  deploy.required = required;
  deploy.pending = new Set(required);
  deploy.state = 'prepared';
}
function inspect() {
  return [...sites.values()].map((site) => ({
    id: site.id,
    name: site.name,
    deploys: site.deploys ?? 0,
    files: site.files ?? [],
    customDomain: site.custom_domain,
    aliases: site.domain_aliases ?? [],
  }));
}
module.exports = { hosts, handle: wrap('netlify', dispatch), reset, inspect };
