'use strict';
const { createHmac } = require('node:crypto');
const {
  bearer,
  hang,
  hex,
  injection,
  iso,
  isBadToken,
  json,
  md5,
  nowSeconds,
  readJson,
  sha1,
  text,
  wrap,
  omit,
} = require('./common.cjs');
const dns = require('./dns.cjs');
const hosts = ['pages-api.edgeone.ai', 'pages-api.cloud.tencent.com', '.myqcloud.com'];
const sites = { 'pages-api.edgeone.ai': 'global', 'pages-api.cloud.tencent.com': 'china' };
const buckets = {
  global: { Bucket: 'edgeone-pages-intl-1250000000', Region: 'ap-singapore' },
  china: { Bucket: 'edgeone-pages-1250000000', Region: 'ap-guangzhou' },
};
const areas = ['global', 'overseas', 'mainland'];
let stores;
let cosKeys;
let objects;
function makeProject(site, name, area) {
  const at = iso();
  return {
    ProjectId: `pages-${hex(6)}`,
    Name: name,
    Status: 'Running',
    Provider: 'Upload',
    Channel: 'Custom',
    PresetDomain: `${name}-${hex(4)}.${site === 'global' ? 'edgeone.app' : 'edgeone.cool'}`,
    CustomDomains: name.endsWith('-test')
      ? [{ Domain: `${name}.example.com`, Status: 'online' }]
      : [],
    IsTld: 0,
    Area: area,
    CreatedOn: at,
    UpdatedOn: at,
  };
}
function reset() {
  stores = {};
  for (const site of ['global', 'china']) {
    const seed = makeProject(site, 'already-there', 'global');
    stores[site] = {
      projects: new Map([[seed.ProjectId, seed]]),
      deployments: new Map(),
    };
  }
  cosKeys = new Map();
  objects = new Map();
}
reset();
const requestId = () => `${hex(4)}-${hex(2)}-${hex(2)}-${hex(2)}-${hex(6)}`;
const success = (response) => {
  const id = requestId();
  return json(200, {
    Code: 0,
    Message: 'success',
    RequestId: id,
    Data: { Response: { ...response, RequestId: id } },
  });
};
const businessError = (code, message) => {
  const id = requestId();
  return json(200, {
    Code: 0,
    Message: 'success',
    RequestId: id,
    Data: { Response: { Error: { Code: code, Message: message }, RequestId: id } },
  });
};
const unauthorized = () =>
  json(401, {
    Code: 105,
    Message: 'Unauthorized: the API token is invalid or has expired',
    RequestId: requestId(),
  });
async function injected(kind, request) {
  if (kind === 'quota')
    return businessError(
      'LimitExceeded.Quota',
      'The number of projects has reached the quota limit.',
    );
  if (kind === 'server')
    return json(500, {
      Code: 500,
      Message: 'InternalError: internal server error, please retry later',
      RequestId: requestId(),
    });
  if (kind === 'badtoken') return unauthorized();
  if (kind === 'timeout') {
    await hang(request.signal);
    return text(504, 'Gateway Timeout (fake: waited 10 minutes)');
  }
  return null;
}
const filed = (domain) => domain.endsWith('.beian.harness.test');
const coversMainland = (site, project) => site === 'china' && project.Area !== 'overseas';
function pagesDomains(project) {
  const custom = project.CustomDomains.map((entry) => {
    const live = dns.live(entry.Domain) || !dns.ours(entry.Domain);
    return {
      Type: 'Custom',
      Domain: entry.Domain,
      Status: live ? 'online' : 'pending',
      Cname: `${entry.Domain}.eo.dnse5.com`,
      OwnershipVerification: live
        ? null
        : {
            DnsVerification: {
              Subdomain: '_edgeonereclaim',
              RecordType: 'TXT',
              RecordValue: `edgeone-verify-${entry.Token}`,
            },
          },
    };
  });
  return [{ Type: 'Preset', Domain: project.PresetDomain, Status: 'online' }, ...custom];
}
function filterProjects(store, filters) {
  let list = [...store.projects.values()];
  for (const filter of Array.isArray(filters) ? filters : []) {
    const values = (filter?.Values ?? []).map(String);
    if (filter?.Name === 'ProjectId')
      list = list.filter((project) => values.includes(project.ProjectId));
    else if (filter?.Name === 'Name')
      list = list.filter((project) => values.some((value) => project.Name.includes(value)));
  }
  return list.sort((a, b) => (a.CreatedOn < b.CreatedOn ? 1 : -1));
}
async function gateway(request, url, site) {
  if (url.pathname !== '/v1' && url.pathname !== '/v1/')
    return json(404, { Code: 404, Message: 'Not Found', RequestId: requestId() });
  if (request.method !== 'POST')
    return json(405, { Code: 405, Message: 'Method Not Allowed', RequestId: requestId() });
  if (isBadToken(bearer(request))) return unauthorized();
  const body = await readJson(request);
  if (!body || typeof body.Action !== 'string')
    return businessError('InvalidParameter', 'Action is required.');
  const store = stores[site];
  const project = (id) => store.projects.get(String(id ?? '')) ?? null;
  switch (body.Action) {
    case 'TokenPing':
      return success({});
    case 'DescribePagesProjects': {
      const list = filterProjects(store, body.Filters);
      const offset = Number(body.Offset ?? 0);
      const limit = Number(body.Limit ?? 20);
      return success({ Projects: list.slice(offset, offset + limit), TotalCount: list.length });
    }
    case 'CreatePagesProject': {
      const failure = await injected(injection(body.Name), request);
      if (failure) return failure;
      if (typeof body.Name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(body.Name))
        return businessError(
          'InvalidParameter',
          'Name must be 1-63 lowercase letters, digits or hyphens.',
        );
      if (body.Provider !== 'Upload')
        return businessError('InvalidParameter', 'Provider must be Upload for direct uploads.');
      const area = body.Area ?? 'global';
      if (!areas.includes(area))
        return businessError('InvalidParameter', `Area must be one of ${areas.join(', ')}.`);
      if ([...store.projects.values()].some((item) => item.Name === body.Name))
        return businessError('InvalidParameter', `A project named ${body.Name} already exists.`);
      const created = makeProject(site, body.Name, area);
      store.projects.set(created.ProjectId, created);
      return success({ ProjectId: created.ProjectId });
    }
    case 'DescribePagesCosTempToken': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      const { Bucket, Region } = buckets[site];
      const TmpSecretId = `AKIDfake${hex(12)}`;
      const TmpSecretKey = hex(16);
      const Token = `fake-session-${hex(24)}`;
      const ExpiredTime = nowSeconds() + 7200;
      const TargetPath = `upload/${target.ProjectId}/${Date.now()}-${hex(3)}`;
      cosKeys.set(TmpSecretId, {
        secretKey: TmpSecretKey,
        token: Token,
        bucket: Bucket,
        region: Region,
        targetPath: TargetPath,
        expires: ExpiredTime,
      });
      return success({
        Bucket,
        Region,
        TargetPath,
        ExpiredTime,
        Expiration: new Date(ExpiredTime * 1e3).toISOString(),
        Credentials: { TmpSecretId, TmpSecretKey, Token },
      });
    }
    case 'CreatePagesDeployment': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      if (body.ViaMeta !== 'Upload' || body.Provider !== 'Upload')
        return businessError('InvalidParameter', 'ViaMeta and Provider must be Upload.');
      if (!['Production', 'Preview'].includes(body.Env))
        return businessError('InvalidParameter', 'Env must be Production or Preview.');
      if (!['Folder', 'Zip'].includes(body.DistType))
        return businessError('InvalidParameter', 'DistType must be Folder or Zip.');
      const { Bucket } = buckets[site];
      const prefix = `${Bucket}/${String(body.TempBucketPath ?? '').replace(/^\/+|\/+$/g, '')}/`;
      const uploaded = [...objects.keys()].filter((key) => key.startsWith(prefix));
      if (!uploaded.length)
        return businessError('InvalidParameter', 'No files were found under TempBucketPath.');
      const at = iso();
      const record = {
        DeploymentId: hex(5),
        ProjectId: target.ProjectId,
        Status: 'Pending',
        Code: 0,
        BuildCost: '0',
        ViaMeta: 'Upload',
        Env: body.Env,
        RepoBranch: null,
        RepoCommitHash: '',
        RepoCommitMsg: null,
        PreviewUrl: `https://${target.Name}-${hex(4)}.${site === 'global' ? 'edgeone.app' : 'edgeone.cool'}`,
        CreatedOn: at,
        ModifiedOn: at,
        UsedInProd: false,
        Files: uploaded.map((key) => key.slice(prefix.length)),
      };
      const list = store.deployments.get(target.ProjectId) ?? [];
      list.unshift(record);
      store.deployments.set(target.ProjectId, list);
      return success({ DeploymentId: record.DeploymentId });
    }
    case 'DescribePagesDeployments': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      const list = store.deployments.get(target.ProjectId) ?? [];
      for (const record of list) {
        if (record.Status === 'Pending') record.Status = 'Process';
        else if (record.Status === 'Process') {
          record.Status = 'Success';
          record.UsedInProd = record.Env === 'Production';
          record.ModifiedOn = iso();
          target.UpdatedOn = record.ModifiedOn;
          target.Deployments = (target.Deployments ?? 0) + 1;
          target.Files = record.Files;
        }
      }
      const ordered = body.Order === 'Asc' ? [...list].reverse() : list;
      const offset = Number(body.Offset ?? 0);
      const limit = Number(body.Limit ?? 20);
      return success({
        Deployments: ordered
          .slice(offset, offset + limit)
          .map((deployment) => omit(deployment, ['Files'])),
        TotalCount: list.length,
      });
    }
    case 'DescribePagesEncipherToken': {
      if (typeof body.Text !== 'string' || !body.Text)
        return businessError('InvalidParameter', 'Text is required.');
      return success({ Token: hex(16), Timestamp: nowSeconds() });
    }
    case 'CreatePagesZoneCustomDomain': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      const domain = String(body.Domain ?? '').toLowerCase();
      if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain))
        return businessError('InvalidParameter', 'Domain is invalid.');
      const taken = Object.values(stores).some((other) =>
        [...other.projects.values()].some((item) =>
          item.CustomDomains.some((entry) => entry.Domain === domain),
        ),
      );
      if (taken)
        return businessError('ResourceInUse.Domain', `The domain ${domain} is already in use.`);
      if (coversMainland(site, target) && !filed(domain))
        return businessError(
          'InvalidParameterValue.DomainNotFiled',
          `The domain ${domain} has not completed ICP filing, which is required when the acceleration area includes the Chinese mainland.`,
        );
      target.CustomDomains.push({ Domain: domain, Status: 'Verify', Token: hex(8) });
      dns.point(domain, 'edgeone', { automatic: false });
      return success({});
    }
    case 'DescribePagesZoneCustomDomains': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      const wanted = Array.isArray(body.CustomDomains)
        ? body.CustomDomains.map((entry) => String(entry?.Domain ?? ''))
        : null;
      const list = pagesDomains(target).filter((entry) => !wanted || wanted.includes(entry.Domain));
      for (const entry of target.CustomDomains)
        entry.Status = list.find((row) => row.Domain === entry.Domain)?.Status ?? entry.Status;
      return success({ PagesDomains: list, TotalCount: list.length });
    }
    case 'DeletePagesProject': {
      const target = project(body.ProjectId);
      if (!target) return businessError('ResourceNotFound', 'The project does not exist.');
      for (const entry of target.CustomDomains) dns.drop(entry.Domain);
      store.projects.delete(target.ProjectId);
      store.deployments.delete(target.ProjectId);
      return success({});
    }
    default:
      return businessError(
        'InvalidAction',
        `The action ${body.Action} is not supported by this fake.`,
      );
  }
}
const cosEncode = (value) =>
  encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
const hmac = (key, value) => createHmac('sha1', key).update(value).digest('hex');
function cosError(status, code, message, resource) {
  const body = `<?xml version='1.0' encoding='utf-8' ?>
<Error>
	<Code>${code}</Code>
	<Message>${message}</Message>
	<Resource>${resource}</Resource>
	<RequestId>${hex(12)}</RequestId>
</Error>`;
  return text(status, body, 'application/xml');
}
async function cos(request, url) {
  const host = url.hostname;
  const match = /^([a-z0-9-]+)\.cos\.([a-z0-9-]+)\.myqcloud\.com$/.exec(host);
  const resource = `${host}${url.pathname}`;
  if (!match)
    return cosError(404, 'NoSuchBucket', 'The specified bucket does not exist.', resource);
  const [, bucket, region] = match;
  if (!Object.values(buckets).some((item) => item.Bucket === bucket && item.Region === region))
    return cosError(404, 'NoSuchBucket', 'The specified bucket does not exist.', resource);
  if (request.method !== 'PUT')
    return cosError(
      405,
      'MethodNotAllowed',
      'The specified method is not allowed against this resource.',
      resource,
    );
  const auth = Object.fromEntries(
    (request.headers.get('authorization') ?? '').split('&').map((pair) => {
      const index = pair.indexOf('=');
      return [pair.slice(0, index), pair.slice(index + 1)];
    }),
  );
  const key = cosKeys.get(auth['q-ak']);
  if (auth['q-sign-algorithm'] !== 'sha1' || !key)
    return cosError(
      403,
      'InvalidAccessKeyId',
      'The access key Id format you provided is invalid.',
      resource,
    );
  if (key.bucket !== bucket || key.region !== region)
    return cosError(403, 'AccessDenied', 'Access Denied.', resource);
  if (request.headers.get('x-cos-security-token') !== key.token)
    return cosError(
      403,
      'InvalidSecurityToken',
      'The provided security token is malformed or otherwise invalid.',
      resource,
    );
  const [start, end] = String(auth['q-sign-time'] ?? '')
    .split(';')
    .map(Number);
  const now = nowSeconds();
  if (!(start <= now && now <= end) || now > key.expires)
    return cosError(
      403,
      'RequestTimeTooSkewed',
      'The difference between the request time and the server time is too large.',
      resource,
    );
  const pathname = url.pathname.split('/').map(decodeURIComponent).join('/');
  const pick = (list, read) =>
    (list ? list.split(';') : [])
      .map((name) => [name, cosEncode(read(decodeURIComponent(name)) ?? '')])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
  const headerString = pick(auth['q-header-list'], (name) =>
    name === 'host' ? (request.headers.get('host') ?? url.host) : request.headers.get(name),
  );
  const paramString = pick(auth['q-url-param-list'], (name) => url.searchParams.get(name));
  const httpString = `${request.method.toLowerCase()}
${pathname}
${paramString}
${headerString}
`;
  const stringToSign = `sha1
${auth['q-sign-time']}
${sha1(httpString)}
`;
  const expected = hmac(hmac(key.secretKey, auth['q-key-time'] ?? ''), stringToSign);
  if (expected !== auth['q-signature'])
    return cosError(
      403,
      'SignatureDoesNotMatch',
      'The calculated signature does not match the actual signature.',
      resource,
    );
  if (!pathname.startsWith(`/${key.targetPath}/`))
    return cosError(
      403,
      'AccessDenied',
      'Access Denied: the temporary key only covers its TargetPath.',
      resource,
    );
  const body = Buffer.from(await request.arrayBuffer());
  const etag = md5(body);
  objects.set(`${bucket}${pathname}`, {
    size: body.length,
    md5: etag,
    contentType: request.headers.get('content-type'),
  });
  return new Response(null, {
    status: 200,
    headers: { ETag: `"${etag}"`, 'x-cos-request-id': hex(12) },
  });
}
async function dispatch(request, url) {
  const site = sites[url.hostname];
  return site ? gateway(request, url, site) : cos(request, url);
}
function inspect() {
  return Object.fromEntries(
    Object.entries(stores).map(([site, store]) => [
      site,
      [...store.projects.values()].map((project) => ({
        id: project.ProjectId,
        name: project.Name,
        area: project.Area,
        deployments: project.Deployments ?? 0,
        files: project.Files ?? [],
        customDomains: project.CustomDomains.map((domain) => domain.Domain),
      })),
    ]),
  );
}
module.exports = {
  hosts,
  handle: wrap('edgeone', dispatch),
  reset,
  inspect,
  objects: () => objects,
};
