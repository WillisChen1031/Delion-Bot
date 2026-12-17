import type { Credential } from '../credentials';
import { json, send } from '../http';
import {
  netlifyBase,
  netlifyEndpoint,
  netlifyHeaders,
  readNetlifyError,
} from '../adapters/netlify';
import { apexOf, coveredBy, type DomainAdapter, type PlatformBinding } from './types';

type Netlify = Credential<'netlify'>;

interface NetlifySite {
  id?: string;
  name: string;
  custom_domain?: string | null;
  domain_aliases?: string[] | null;
}

interface DnsZone {
  name: string;
}

const site = (credential: Netlify, ref: string, signal: AbortSignal) =>
  json<NetlifySite>(
    netlifyEndpoint('domains', signal),
    `${netlifyBase}/sites/${encodeURIComponent(ref)}`,
    { headers: netlifyHeaders(credential) },
    readNetlifyError,
  );

const dnsZones = (credential: Netlify, signal: AbortSignal) =>
  json<DnsZone[]>(
    netlifyEndpoint('zones', signal),
    `${netlifyBase}/dns_zones`,
    { headers: netlifyHeaders(credential) },
    readNetlifyError,
  ).then((zones) => zones ?? []);

function binding(domain: string, name: string, zones: DnsZone[]): PlatformBinding {
  if (zones.some((zone) => coveredBy(domain, zone.name)))
    return {
      domain,
      ready: true,
      records: [],
      note: '域名在 Netlify DNS 里，Netlify 自动添加解析记录并申请证书。',
    };
  const apex = apexOf(domain) === domain;
  return {
    domain,
    ready: true,
    records: [
      apex
        ? { type: 'A', name: domain, value: '75.2.60.5' }
        : { type: 'CNAME', name: domain, value: `${name}.netlify.app` },
    ],
    note: `请在域名的 DNS 服务商添加这条记录${apex ? '（支持 ALIAS 或 ANAME 时，也可以指向 apex-loadbalancer.netlify.com）' : ''}。解析生效后 Netlify 会自动申请证书；DNS 托管在 Cloudflare 时要关掉代理，只用 DNS。`,
  };
}

async function allSites(credential: Netlify, signal: AbortSignal) {
  const found: NetlifySite[] = [];
  for (let page = 1; page <= 10; page++) {
    const batch = await json<NetlifySite[]>(
      netlifyEndpoint('check', signal),
      `${netlifyBase}/sites?filter=all&per_page=100&page=${page}`,
      { headers: netlifyHeaders(credential) },
      readNetlifyError,
    );
    found.push(...(batch ?? []));
    if ((batch?.length ?? 0) < 100) break;
  }
  return found;
}

export const netlifyDomains: DomainAdapter<Netlify> = {
  async zones(credential, signal) {
    return (await dnsZones(credential, signal)).map((zone) => ({
      name: zone.name,
      dnsHere: true,
      active: true,
    }));
  },

  async bind(credential, deployed, domain, signal) {
    const current = await site(credential, deployed.projectRef, signal);
    const aliases = current.domain_aliases ?? [];
    if (current.custom_domain !== domain && !aliases.includes(domain))
      await send(
        netlifyEndpoint('bind', signal),
        `${netlifyBase}/sites/${encodeURIComponent(deployed.projectRef)}`,
        {
          method: 'PATCH',
          headers: netlifyHeaders(credential, { 'Content-Type': 'application/json' }),
          body: JSON.stringify(
            current.custom_domain
              ? { domain_aliases: [...aliases, domain] }
              : { custom_domain: domain },
          ),
        },
        readNetlifyError,
      );
    const zones = await dnsZones(credential, signal);
    if (zones.some((zone) => coveredBy(domain, zone.name)))
      await send(
        netlifyEndpoint('dns', signal),
        `${netlifyBase}/sites/${encodeURIComponent(deployed.projectRef)}/dns`,
        { method: 'PUT', headers: netlifyHeaders(credential) },
        readNetlifyError,
      );
    return binding(domain, current.name, zones);
  },

  async owner(credential, deployed, domain, signal) {
    const matching = (await allSites(credential, signal)).filter(
      (candidate) =>
        candidate.custom_domain === domain || (candidate.domain_aliases ?? []).includes(domain),
    );
    const other = matching.find((candidate) => candidate.id !== deployed.projectRef);
    return {
      here: matching.some((candidate) => candidate.id === deployed.projectRef),
      elsewhere: other ? `Netlify 网站「${other.name}」` : null,
    };
  },

  pointsHere: (answer) =>
    answer.type === 'CNAME'
      ? /\.netlify\.(app|com)$/.test(answer.value)
      : answer.value === '75.2.60.5',

  async bindings(credential, deployed, signal) {
    const [current, zones] = await Promise.all([
      site(credential, deployed.projectRef, signal),
      dnsZones(credential, signal),
    ]);
    return [current.custom_domain, ...(current.domain_aliases ?? [])]
      .filter((domain): domain is string => Boolean(domain))
      .map((domain) => binding(domain, current.name, zones));
  },
};
