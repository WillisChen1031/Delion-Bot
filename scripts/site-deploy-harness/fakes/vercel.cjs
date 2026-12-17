'use strict';
const {
  bearer,
  hang,
  hex,
  injection,
  isBadToken,
  json,
  nowSeconds,
  readJson,
  sha1,
  wrap,
  omit,
} = require('./common.cjs');
const dns = require('./dns.cjs');
const hosts = ['api.vercel.com'];
const scope = 'fake-team';
let projects;
let deployments;
let files;
const accountDomains = [
  { name: 'vc.harness.test', serviceType: 'zeit.world' },
  { name: 'outside.harness.test', serviceType: 'external' },
  { name: 'elsewhere.harness.test', serviceType: 'external' },
  { name: 'beian.harness.test', serviceType: 'external' },
  { name: 'plain.harness.test', serviceType: 'external' },
  { name: 'claimed.harness.test', serviceType: 'external' },
];
const under = (host, apex) => host === apex || host.endsWith(`.${apex}`);
const apexOf = (host) => host.split('.').slice(-3).join('.');
const hostedHere = (host) =>
  accountDomains.some((entry) => entry.serviceType === 'zeit.world' && under(host, entry.name));
function projectDomains(project) {
  const own = { name: `${project.name}.vercel.app`, apexName: 'vercel.app', verified: true };
  const seeded = project.name.endsWith('-test')
    ? [{ name: `${project.name}.example.com`, apexName: 'example.com', verified: true }]
    : [];
  return [own, ...seeded, ...(project.domains ?? [])].map((domain) => ({
    projectId: project.id,
    redirect: null,
    gitBranch: null,
    customEnvironmentId: null,
    createdAt: project.createdAt,
    ...domain,
  }));
}
function addDomain(project, name) {
  const claimed = under(name, 'claimed.harness.test');
  const domain = {
    name,
    apexName: apexOf(name),
    verified: !claimed,
    ...(claimed && {
      verification: [
        {
          type: 'TXT',
          domain: `_vercel.${apexOf(name)}`,
          value: `vc-domain-verify=${name},${hex(10)}`,
          reason: 'pending_domain_verification',
        },
      ],
    }),
  };
  project.domains = [...(project.domains ?? []), domain];
  dns.point(name, 'vercel', { automatic: hostedHere(name) });
  return domain;
}
async function domainRoutes(request, url, method, path) {
  if (method === 'GET' && path === '/v5/domains')
    return json(200, {
      domains: accountDomains.map((entry) => ({
        ...entry,
        verified: true,
        id: `dom_${entry.name}`,
      })),
      pagination: { count: accountDomains.length, next: null, prev: null },
    });
  let match = /^\/v1\/domains\/([^/]+)\/project-domains$/.exec(path);
  if (method === 'GET' && match) {
    const apex = decodeURIComponent(match[1]);
    if (!accountDomains.some((entry) => entry.name === apex))
      return error(403, 'forbidden', `You don't have access to "${apex}"`);
    return json(200, {
      projectDomains: [...projects.values()]
        .flatMap(projectDomains)
        .filter((domain) => under(domain.name, apex)),
      pagination: { count: 0, next: null, prev: null },
    });
  }
  match = /^\/v5\/domains\/([^/]+)$/.exec(path);
  if (match && method === 'GET') {
    const entry = accountDomains.find((item) => item.name === decodeURIComponent(match[1]));
    return entry
      ? json(200, { domain: { ...entry, verified: true } })
      : error(403, 'forbidden', `You don't have access to "${decodeURIComponent(match[1])}"`);
  }
  match = /^\/v6\/domains\/([^/]+)\/config$/.exec(path);
  if (match && method === 'GET') {
    const name = decodeURIComponent(match[1]);
    return json(200, {
      configuredBy: dns.live(name) ? 'CNAME' : null,
      misconfigured: !dns.live(name),
      recommendedIPv4: [{ rank: 1, value: ['76.76.21.21'] }],
      recommendedCNAME: [
        { rank: 2, value: 'cname.vercel-dns.com.' },
        { rank: 1, value: 'fake1d4fc829fe7.vercel-dns-017.com.' },
      ],
    });
  }
  match = /^\/v(9|10)\/projects\/([^/]+)\/domains(?:\/([^/]+)(\/verify)?)?$/.exec(path);
  if (!match) return null;
  const project = findProject(decodeURIComponent(match[2]));
  if (!project) return error(404, 'not_found', 'Project not found.');
  const name = match[3] ? decodeURIComponent(match[3]) : null;
  const domains = projectDomains(project);
  if (match[1] === '10' && !name && method === 'POST') {
    const body = await readJson(request);
    if (typeof body?.name !== 'string' || !body.name)
      return error(400, 'bad_request', 'Invalid request: `name` is required.');
    if (domains.some((domain) => domain.name === body.name))
      return error(
        409,
        'domain_already_in_use',
        `The domain "${body.name}" is already in use by this project.`,
      );
    if (
      [...projects.values()].some((other) =>
        projectDomains(other).some((domain) => domain.name === body.name),
      )
    )
      return error(
        409,
        'domain_already_in_use',
        `The domain "${body.name}" is already in use by another project.`,
      );
    addDomain(project, body.name);
    return json(
      200,
      projectDomains(project).find((domain) => domain.name === body.name),
    );
  }
  if (match[1] !== '9') return null;
  if (!name && method === 'GET')
    return json(200, { domains, pagination: { count: domains.length, next: null, prev: null } });
  const found = domains.find((domain) => domain.name === name);
  if (!found) return error(404, 'not_found', `The domain ${name} was not found on this project.`);
  if (!match[4] && method === 'GET') return json(200, found);
  if (match[4] && method === 'POST') {
    if (!dns.live(found.name))
      return error(400, 'missing_txt_record', `Domain ${found.name} is missing the TXT record.`);
    const stored = project.domains.find((domain) => domain.name === found.name);
    if (stored) {
      stored.verified = true;
      delete stored.verification;
    }
    return json(200, { ...found, verified: true, verification: undefined });
  }
  return null;
}
function makeProject(name) {
  const now = Date.now();
  return {
    id: `prj_${hex(14)}`,
    name,
    accountId: `team_${scope}`,
    createdAt: now,
    updatedAt: now,
    framework: null,
    buildCommand: null,
    devCommand: null,
    installCommand: null,
    outputDirectory: null,
    nodeVersion: '22.x',
    live: false,
    alias: [],
    targets: {},
    latestDeployments: [],
    ssoProtection: {
      deploymentType: name.startsWith('locked-') ? 'all' : 'all_except_custom_domains',
    },
    passwordProtection: null,
    trustedIps: null,
  };
}
function reset() {
  projects = new Map();
  deployments = new Map();
  files = new Map();
  const seed = makeProject('already-there');
  seed.alias = [{ domain: 'already-there.vercel.app', target: 'PRODUCTION' }];
  projects.set(seed.id, seed);
}
reset();
const error = (status, code, message, extra = {}, headers) =>
  json(status, { error: { code, message, ...extra } }, headers);
const forbidden = () => error(403, 'forbidden', 'Not authorized', { invalidToken: true });
const findProject = (ref) =>
  projects.get(ref) ?? [...projects.values()].find((project) => project.name === ref) ?? null;
async function injected(kind, request) {
  if (kind === 'quota') {
    const reset2 = nowSeconds() + 3600;
    return error(
      429,
      'rate_limited',
      'Too many requests - try again in 1 hour (more than 100, code: "api-deployments-free-per-day").',
      { limit: { remaining: 0, reset: reset2, resetMs: reset2 * 1e3, total: 100 } },
      {
        'Retry-After': '3600',
        'X-RateLimit-Limit': '100',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(reset2),
      },
    );
  }
  if (kind === 'server')
    return error(500, 'internal_server_error', 'An unexpected internal error occurred.');
  if (kind === 'badtoken') return forbidden();
  if (kind === 'timeout') {
    await hang(request.signal);
    return error(504, 'gateway_timeout', 'Gateway timeout (fake: waited 10 minutes)');
  }
  return null;
}
function advance(deployment) {
  if (deployment.readyState === 'QUEUED') deployment.readyState = 'BUILDING';
  else if (deployment.readyState === 'BUILDING') {
    deployment.readyState = 'READY';
    deployment.ready = Date.now();
    const project = projects.get(deployment.projectId);
    const name = project?.name ?? deployment.name;
    deployment.alias = [
      `${name}-${scope}.vercel.app`,
      `${name}.vercel.app`,
      ...(name.endsWith('-test') ? [`${name}.example.com`] : []),
    ];
    deployment.aliasAssigned = true;
    if (project) {
      project.alias = deployment.alias.map((domain) => ({ domain, target: 'PRODUCTION' }));
      project.targets = {
        production: {
          id: deployment.id,
          url: deployment.url,
          readyState: 'READY',
          alias: deployment.alias,
        },
      };
      project.latestDeployments = [
        { id: deployment.id, readyState: 'READY', createdAt: deployment.createdAt },
      ];
      project.live = true;
      project.updatedAt = Date.now();
      project.deployments = (project.deployments ?? 0) + 1;
      project.files = deployment.files;
    }
  }
  deployment.status = deployment.readyState;
}
function deploymentView(deployment) {
  return omit(deployment, ['files']);
}
function projectView(project) {
  return omit(project, ['deployments', 'files']);
}
async function dispatch(request, url) {
  const method = request.method;
  const path = url.pathname;
  if (isBadToken(bearer(request))) return forbidden();
  if (method === 'GET' && path === '/v2/user')
    return json(200, {
      user: {
        id: 'fake-user',
        email: 'fake-user@example.com',
        name: 'Fake User',
        username: 'fake-user',
        defaultTeamId: `team_${scope}`,
      },
    });
  if (method === 'GET' && path === '/v5/user/tokens/current')
    return json(200, {
      token: {
        id: 'fake-token-id',
        name: 'harness',
        type: 'oauth2-token',
        scopes: [{ type: 'user', origin: 'manual' }],
      },
    });
  if (method === 'GET' && path === `/v2/teams/team_${scope}`)
    return json(200, {
      id: `team_${scope}`,
      slug: scope,
      name: 'Fake team',
      membership: {
        role: bearer(request).includes('developer') ? 'DEVELOPER' : 'OWNER',
        teamPermissions: [],
      },
    });
  if (method === 'POST' && path === '/v2/files') {
    const digest = request.headers.get('x-vercel-digest');
    if (!digest) return error(400, 'missing_digest', 'Missing `x-vercel-digest` header');
    const body = Buffer.from(await request.arrayBuffer());
    if (sha1(body) !== digest.toLowerCase())
      return error(
        400,
        'incorrect_file_digest',
        "The file's SHA1 does not match the provided x-vercel-digest",
      );
    const length = request.headers.get('content-length');
    if (length !== null && Number(length) !== body.length)
      return error(400, 'incorrect_file_size', 'The body size does not match Content-Length');
    files.set(digest.toLowerCase(), body.length);
    return json(200, { urls: [] });
  }
  if (method === 'POST' && path === '/v13/deployments') {
    const body = await readJson(request);
    if (!body || typeof body.name !== 'string' || !body.name)
      return error(400, 'bad_request', 'Invalid request: `name` is required.');
    const failure = await injected(injection(body.name), request);
    if (failure) return failure;
    if (!Array.isArray(body.files) || !body.files.length)
      return error(400, 'bad_request', 'Invalid request: `files` should contain at least 1 item.');
    const missing = body.files
      .filter((entry) => files.get(String(entry?.sha).toLowerCase()) !== entry?.size)
      .map((entry) => entry?.sha);
    if (missing.length) return error(400, 'missing_files', 'Missing files', { missing });
    let project = body.project ? findProject(String(body.project)) : findProject(body.name);
    if (body.project && !project) return error(404, 'not_found', 'Project not found.');
    if (!project) {
      if (!body.projectSettings)
        return error(
          400,
          'missing_project_settings',
          'The `projectSettings` object is required for new projects, but is missing in the deployment payload',
        );
      project = makeProject(body.name);
      projects.set(project.id, project);
    }
    const id = `dpl_${hex(14)}`;
    const deployment = {
      id,
      uid: id,
      name: project.name,
      url: `${project.name}-${hex(5).slice(0, 9)}-${scope}.vercel.app`,
      projectId: project.id,
      target: body.target ?? null,
      readyState: 'QUEUED',
      status: 'QUEUED',
      alias: [],
      aliasAssigned: false,
      createdAt: Date.now(),
      creator: { uid: 'fake-user', username: 'fake-user' },
      inspectorUrl: `https://vercel.com/${scope}/${project.name}/${id.slice(4)}`,
      files: body.files.map((entry) => entry.file),
    };
    deployments.set(id, deployment);
    return json(200, deploymentView(deployment));
  }
  const domainAnswer = await domainRoutes(request, url, method, path);
  if (domainAnswer) return domainAnswer;
  let match = /^\/v13\/deployments\/([^/]+)$/.exec(path);
  if (match && method === 'GET') {
    const ref = decodeURIComponent(match[1]);
    const deployment =
      deployments.get(ref) ??
      [...deployments.values()].find((item) => item.url === ref.replace(/^https?:\/\//, ''));
    if (!deployment) return error(404, 'not_found', 'Deployment not found');
    advance(deployment);
    return json(200, deploymentView(deployment));
  }
  match = /^\/v9\/projects\/([^/]+)\/domains$/.exec(path);
  if (match && method === 'GET') {
    const project = findProject(decodeURIComponent(match[1]));
    if (!project) return error(404, 'not_found', 'Project not found.');
    const domains = project.alias
      .map((entry) => entry.domain)
      .filter((domain) => domain !== `${project.name}-${scope}.vercel.app`)
      .map((domain) => ({
        name: domain,
        apexName: domain.split('.').slice(-2).join('.'),
        projectId: project.id,
        verified: true,
        redirect: null,
        gitBranch: null,
        customEnvironmentId: null,
        createdAt: project.createdAt,
      }));
    return json(200, {
      domains,
      pagination: { count: domains.length, next: null, prev: null },
    });
  }
  match = /^\/v9\/projects\/([^/]+)$/.exec(path);
  if (match) {
    const project = findProject(decodeURIComponent(match[1]));
    if (!project) return error(404, 'not_found', 'Project not found.');
    if (method === 'GET') return json(200, projectView(project));
    if (method === 'DELETE') {
      for (const domain of project.domains ?? []) dns.drop(domain.name);
      projects.delete(project.id);
      for (const [id, deployment] of deployments)
        if (deployment.projectId === project.id) deployments.delete(id);
      return json(204);
    }
  }
  return error(404, 'not_found', `The requested path ${method} ${path} does not exist.`);
}
function inspect() {
  return [...projects.values()].map((project) => ({
    id: project.id,
    name: project.name,
    deployments: project.deployments ?? 0,
    files: project.files ?? [],
    alias: project.alias.map((entry) => entry.domain),
    domains: (project.domains ?? []).map((domain) => domain.name),
  }));
}
module.exports = { hosts, handle: wrap('vercel', dispatch), reset, inspect };
