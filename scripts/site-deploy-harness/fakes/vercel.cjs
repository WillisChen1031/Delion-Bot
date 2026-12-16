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
const hosts = ['api.vercel.com'];
const scope = 'fake-team';
let projects;
let deployments;
let files;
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
  }));
}
module.exports = { hosts, handle: wrap('vercel', dispatch), reset, inspect };
