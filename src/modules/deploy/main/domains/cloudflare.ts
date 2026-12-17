import type { Credential } from '../credentials';
import { DeployError, localFailure } from '../errors';
import { json } from '../http';
import {
  cloudflareApi,
  cloudflareBase,
  readCloudflareError,
  unwrapCloudflare,
  type CloudflareEnvelope,
} from '../adapters/cloudflare';
import { coveredBy, type DomainAdapter } from './types';

type Cloudflare = Credential<'cloudflare'>;

interface CloudflareZone {
  id: string;
  name: string;
  status: string;
}

interface WorkerDomain {
  hostname: string;
  service?: string;
  enabled?: boolean;
}

const zoneRead = '「区域 › 区域 › 读取」';
const routesEdit = '「区域 › Workers 路由 › 编辑」';

async function accountZones(credential: Cloudflare, signal: AbortSignal) {
  const envelope = await json<CloudflareEnvelope<CloudflareZone[]>>(
    { provider: 'cloudflare', stage: 'zones', signal },
    `${cloudflareBase}/zones?account.id=${encodeURIComponent(credential.accountId)}&per_page=50`,
    { headers: { Authorization: `Bearer ${credential.apiToken}` } },
    readCloudflareError,
  );
  return unwrapCloudflare(envelope, 'zones');
}

function denied(error: unknown, permission: string) {
  if (
    error instanceof DeployError &&
    (error.failure.status === 403 || error.failure.code?.split(',').includes('10000'))
  )
    return localFailure(
      error.failure.stage,
      `Cloudflare 拒绝了这次操作（${error.failure.message}）。Token 需要${permission}权限，「区域资源」要包含这个域名。`,
      'cloudflare',
    );
  return error;
}

export const cloudflareDomains: DomainAdapter<Cloudflare> = {
  async zones(credential, signal) {
    const zones = await accountZones(credential, signal).catch((error: unknown) => {
      throw denied(error, zoneRead);
    });
    return zones.map((zone) => ({
      name: zone.name,
      dnsHere: true,
      active: zone.status === 'active',
    }));
  },

  async bind(credential, site, domain, signal) {
    const zones = await accountZones(credential, signal).catch((error: unknown) => {
      throw denied(error, zoneRead);
    });
    const zone = zones
      .filter((candidate) => coveredBy(domain, candidate.name))
      .toSorted((a, b) => b.name.length - a.name.length)[0];
    if (!zone)
      throw localFailure(
        'bind',
        `${domain} 不在这个 Cloudflare 账号里。Workers 只能绑定本账号里已生效的域名：先在 Cloudflare 添加这个域名并把域名服务器（NS）改到 Cloudflare。如果域名其实在账号里，Token 可能缺少${zoneRead}权限。`,
        'cloudflare',
      );
    if (zone.status !== 'active')
      throw localFailure(
        'bind',
        `Cloudflare 上的 ${zone.name} 还没有生效（状态 ${zone.status}），要等注册商那边的域名服务器（NS）改好、Cloudflare 显示为已生效后才能绑定。`,
        'cloudflare',
      );
    await cloudflareApi(
      credential,
      'bind',
      '/workers/domains',
      {
        method: 'PUT',
        body: JSON.stringify({ hostname: domain, service: site.projectRef, zone_id: zone.id }),
      },
      signal,
    ).catch((error: unknown) => {
      throw denied(error, routesEdit);
    });
    return {
      domain,
      ready: true,
      records: [],
      note: `Cloudflare 已在 ${zone.name} 里自动添加解析记录并开始签发证书，通常几分钟内生效。`,
    };
  },

  async owner(credential, site, domain, signal) {
    const domains = await cloudflareApi<WorkerDomain[]>(
      credential,
      'check',
      `/workers/domains?hostname=${encodeURIComponent(domain)}`,
      {},
      signal,
    );
    const matching = domains.filter((entry) => entry.hostname === domain);
    const other = matching.find((entry) => entry.service !== site.projectRef);
    return {
      here: matching.some((entry) => entry.service === site.projectRef),
      elsewhere: other ? `Cloudflare Worker「${other.service ?? '未知'}」` : null,
    };
  },

  pointsHere: () => false,

  async bindings(credential, site, signal) {
    const domains = await cloudflareApi<WorkerDomain[]>(
      credential,
      'domains',
      `/workers/domains?service=${encodeURIComponent(site.projectRef)}`,
      {},
      signal,
    );
    return domains.map((domain) => ({
      domain: domain.hostname,
      ready: domain.enabled !== false,
      records: [],
      note:
        domain.enabled === false
          ? 'Cloudflare 上这个域名的绑定已停用。'
          : 'Cloudflare 自动管理这个域名的解析记录和证书。',
    }));
  },
};
