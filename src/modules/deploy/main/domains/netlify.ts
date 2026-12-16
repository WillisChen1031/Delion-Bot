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
