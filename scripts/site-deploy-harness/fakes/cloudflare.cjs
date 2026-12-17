'use strict';
const {
  bearer,
  hang,
  hex,
  injection,
  iso,
  isBadToken,
  json,
  randomUUID,
  readJson,
  sha256,
  wrap,
  omit,
} = require('./common.cjs');
const dns = require('./dns.cjs');
const hosts = ['api.cloudflare.com'];
const subdomainName = 'fake-subdomain';
let scripts;
let assets;
let sessions;
let completions;
let bound;
const zones = [
  { id: 'fake-zone-cf-harness', name: 'cf.harness.test', status: 'active' },
  { id: 'fake-zone-waiting-harness', name: 'waiting.harness.test', status: 'pending' },
];
function reset() {
  bound = new Map();
  scripts = new Map();
  assets = new Map();
  sessions = new Map();
  completions = new Map();
  const at = iso();
  scripts.set('already-there', {
    id: 'already-there',
    etag: hex(32),
    created_on: at,
    modified_on: at,
    compatibility_date: '2025-01-01',
    has_assets: true,
    has_modules: false,
    handlers: [],
    usage_model: 'standard',
    subdomain: { enabled: true, previews_enabled: true },
    manifest: { '/index.html': { hash: hex(16), size: 12 } },
    deployments: 1,
  });
}
reset();
const ok = (result, status = 200, extra = {}) =>
  json(status, { success: true, errors: [], messages: [], result, ...extra });
const fail = (status, code, message, headers) =>
  json(
    status,
    { success: false, errors: [{ code, message }], messages: [], result: null },
    headers,
  );
const authError = () => fail(403, 1e4, 'Authentication error');
const notFound = () => fail(404, 10007, 'This Worker does not exist on your account.');
const scriptView = (script) => omit(script, ['manifest', 'subdomain', 'deployments']);
function domainsFor(name) {
  const added = [...bound.values()].filter((domain) => domain.service === name);
  if (!name.endsWith('-test') || !scripts.has(name)) return added;
  return [
    {
      id: `fake-domain-${name}`,
      zone_id: 'fake-zone-example-com',
      zone_name: 'example.com',
      hostname: `${name}.example.com`,
      service: name,
      environment: 'production',
      cert_id: 'fake-cert',
    },
    ...added,
  ];
}
const covers = (host, zone) => host === zone || host.endsWith(`.${zone}`);
async function attachDomain(request) {
  const body = await readJson(request);
  const zone = zones.find((candidate) => candidate.id === body?.zone_id);
  if (!body?.hostname || !body.service || !zone)
    return fail(400, 100117, 'hostname, service and zone_id are required');
  if (!scripts.has(body.service))
    return fail(404, 10007, 'This Worker does not exist on your account.');
  if (!covers(body.hostname, zone.name))
    return fail(400, 100118, `${body.hostname} is not in zone ${zone.name}`);
  if (zone.status !== 'active') return fail(400, 1001, 'The zone is not active.');
  const taken = bound.get(body.hostname);
  if (taken && taken.service !== body.service)
    return fail(409, 100116, 'Hostname already has an associated custom domain.');
  const domain = {
    id: `fake-domain-${hex(6)}`,
    zone_id: zone.id,
    zone_name: zone.name,
    hostname: body.hostname,
    service: body.service,
    environment: 'production',
    cert_id: `fake-cert-${hex(4)}`,
  };
  bound.set(domain.hostname, domain);
  dns.point(domain.hostname, 'cloudflare', { automatic: true });
  return ok(domain);
}
async function injected(kind, request) {
  if (kind === 'quota')
    return fail(429, 971, 'Please wait and consider throttling your request speed', {
      'Retry-After': '300',
    });
  if (kind === 'server') return fail(500, 10013, 'An unknown error has occurred');
  if (kind === 'badtoken') return authError();
  if (kind === 'timeout') {
    await hang(request.signal);
    return fail(504, 10013, 'Gateway timeout (fake: waited 10 minutes)');
  }
  return null;
}
function extension(path) {
  const base = path.split('/').pop() ?? '';
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1) : '';
}
async function uploadAssets(request, url) {
  if (url.searchParams.get('base64') !== 'true')
    return fail(400, 10021, 'Assets must be uploaded base64 encoded: set ?base64=true');
  const jwt = bearer(request);
  const session = jwt ? sessions.get(jwt) : null;
  if (!session) return fail(401, 1e4, 'Authentication error');
  let form;
  try {
    form = await request.formData();
  } catch {
    return fail(400, 10021, 'Request body must be multipart/form-data');
  }
  const held = assets.get(session.script) ?? new Set();
  assets.set(session.script, held);
  for (const [hash, value] of form.entries()) {
    if (typeof value === 'string') return fail(400, 10021, `Part ${hash} must be a file`);
    const entry = session.byHash.get(hash);
    if (!entry) return fail(400, 10021, `Hash ${hash} is not part of this upload session`);
    const base64 = await value.text();
    const content = Buffer.from(base64, 'base64');
    if (content.length !== entry.size)
      return fail(400, 10021, `Size of ${entry.path} does not match the manifest`);
    if (sha256(base64 + extension(entry.path)).slice(0, 32) !== hash)
      return fail(400, 10021, `Hash of ${entry.path} does not match its content`);
    session.pending.delete(hash);
    held.add(hash);
  }
  if (session.pending.size > 0) return ok({}, 202);
  sessions.delete(jwt);
  completions.set(session.completion, { script: session.script, manifest: session.manifest });
  return ok({ jwt: session.completion }, 201);
}
const harnessAccounts = [{ id: 'harness-account-9K', name: 'Harness test account' }];
const lacksWorkers = (token) => String(token).includes('no-workers');
const activeToken = (request) =>
  isBadToken(bearer(request))
    ? fail(401, 1e3, 'Invalid API Token')
    : ok({ id: 'fake-token-id', status: 'active' });
async function dispatch(request, url) {
  if (request.method === 'GET' && url.pathname === '/client/v4/user/tokens/verify')
    return activeToken(request);
  if (request.method === 'GET' && url.pathname === '/client/v4/zones') {
    const token = bearer(request);
    if (isBadToken(token) || lacksWorkers(token) || token.includes('no-zones')) return authError();
    const list = zones.map((zone) => ({
      ...zone,
      account: { id: url.searchParams.get('account.id') },
    }));
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: list,
      result_info: { page: 1, per_page: 50, count: list.length, total_count: list.length },
    });
  }
  if (
    request.method === 'GET' &&
    /^\/client\/v4\/zones\/[^/]+\/workers\/routes$/.test(url.pathname)
  ) {
    const token = bearer(request);
    if (isBadToken(token) || lacksWorkers(token)) return authError();
    return ok([]);
  }
  if (request.method === 'GET' && url.pathname === '/client/v4/accounts') {
    if (isBadToken(bearer(request))) return authError();
    return json(200, {
      success: true,
      errors: [],
      messages: [],
      result: harnessAccounts,
      result_info: {
        page: 1,
        per_page: 50,
        count: harnessAccounts.length,
        total_count: harnessAccounts.length,
      },
    });
  }
  const route = /^\/client\/v4\/accounts\/([^/]+)(\/.*)$/.exec(url.pathname);
  if (!route) return fail(404, 7e3, 'No route for that URI');
  const path = route[2];
  const method = request.method;
  if (method === 'POST' && path === '/workers/assets/upload') return uploadAssets(request, url);
  if (method === 'GET' && path === '/tokens/verify') return activeToken(request);
  if (isBadToken(bearer(request)) || lacksWorkers(bearer(request))) return authError();
  if (method === 'GET' && path === '/workers/subdomain') return ok({ subdomain: subdomainName });
  if (method === 'GET' && path === '/workers/scripts')
    return ok([...scripts.values()].map(scriptView));
  if (method === 'PUT' && path === '/workers/domains') return attachDomain(request);
  if (method === 'GET' && path === '/workers/domains') {
    const service = url.searchParams.get('service');
    const hostname = url.searchParams.get('hostname');
    const names = service ? [service] : [...scripts.keys()];
    const found = names.flatMap(domainsFor);
    return ok(hostname ? found.filter((domain) => domain.hostname === hostname) : found);
  }
  const scriptRoute = /^\/workers\/scripts\/([^/]+)(\/[a-z-]+)?$/.exec(path);
  if (!scriptRoute) return fail(404, 7e3, 'No route for that URI');
  const name = decodeURIComponent(scriptRoute[1]);
  const sub = scriptRoute[2] ?? '';
  if (method === 'POST' && sub === '/assets-upload-session') {
    const failure = await injected(injection(name), request);
    if (failure) return failure;
    const body = await readJson(request);
    const manifest = body?.manifest;
    if (!manifest || typeof manifest !== 'object' || !Object.keys(manifest).length)
      return fail(400, 10021, 'manifest must list at least one asset');
    const byHash = new Map();
    for (const [path2, entry] of Object.entries(manifest)) {
      if (!path2.startsWith('/') || !/^[0-9a-f]{32}$/.test(entry?.hash ?? '') || !(entry.size >= 0))
        return fail(400, 10021, `Invalid manifest entry for ${path2}`);
      if (entry.size > 25 * 1024 * 1024) return fail(413, 10021, `${path2} is larger than 25 MiB`);
      byHash.set(entry.hash, { path: path2, size: entry.size });
    }
    const held = assets.get(name) ?? new Set();
    const missing = [...byHash.keys()].filter((hash) => !held.has(hash));
    const completion = `fake-completion-${hex(16)}`;
    if (!missing.length) {
      completions.set(completion, { script: name, manifest });
      return ok({ jwt: completion, buckets: [] });
    }
    const jwt = `fake-upload-${hex(16)}`;
    sessions.set(jwt, { script: name, manifest, byHash, pending: new Set(missing), completion });
    const buckets = [];
    for (let index = 0; index < missing.length; index += 2)
      buckets.push(missing.slice(index, index + 2));
    return ok({ jwt, buckets });
  }
  if (method === 'PUT' && sub === '') {
    let form;
    try {
      form = await request.formData();
    } catch {
      return fail(400, 10021, 'Request body must be multipart/form-data');
    }
    const part = form.get('metadata');
    let metadata;
    try {
      metadata = JSON.parse(typeof part === 'string' ? part : await part.text());
    } catch {
      return fail(400, 10021, 'metadata part is missing or not JSON');
    }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(metadata.compatibility_date ?? ''))
      return fail(400, 10021, 'compatibility_date is required (YYYY-MM-DD)');
    const completion = completions.get(metadata.assets?.jwt);
    if (!completion || completion.script !== name)
      return fail(400, 10021, 'assets.jwt is not a valid completion token for this script');
    completions.delete(metadata.assets.jwt);
    const at = iso();
    const previous = scripts.get(name);
    const script = {
      id: name,
      etag: hex(32),
      created_on: previous?.created_on ?? at,
      modified_on: at,
      compatibility_date: metadata.compatibility_date,
      has_assets: true,
      has_modules: Boolean(metadata.main_module),
      handlers: metadata.main_module ? ['fetch'] : [],
      usage_model: 'standard',
      subdomain: previous?.subdomain ?? { enabled: false, previews_enabled: false },
      manifest: completion.manifest,
      assets_config: metadata.assets.config ?? {},
      deployments: (previous?.deployments ?? 0) + 1,
    };
    scripts.set(name, script);
    return ok({
      ...scriptView(script),
      deployment_id: randomUUID().replaceAll('-', ''),
      startup_time_ms: 0,
    });
  }
  if (method === 'POST' && sub === '/subdomain') {
    const script = scripts.get(name);
    if (!script) return notFound();
    const body = await readJson(request);
    if (typeof body?.enabled !== 'boolean') return fail(400, 10021, 'enabled must be a boolean');
    script.subdomain = {
      enabled: body.enabled,
      previews_enabled: body.previews_enabled ?? body.enabled,
    };
    return ok(script.subdomain);
  }
  if (method === 'DELETE' && sub === '') {
    if (!scripts.delete(name)) return notFound();
    assets.delete(name);
    for (const [host, domain] of bound)
      if (domain.service === name) {
        bound.delete(host);
        dns.drop(host);
      }
    return ok(null);
  }
  return fail(405, 7001, 'Method not allowed for this route');
}
function inspect() {
  return [...scripts.values()].map((script) => ({
    name: script.id,
    deployments: script.deployments,
    files: Object.keys(script.manifest ?? {}),
    subdomainEnabled: script.subdomain?.enabled ?? false,
    notFoundHandling: script.assets_config?.not_found_handling ?? null,
    domains: domainsFor(script.id).map((domain) => domain.hostname),
  }));
}
module.exports = { hosts, handle: wrap('cloudflare', dispatch), reset, inspect };
