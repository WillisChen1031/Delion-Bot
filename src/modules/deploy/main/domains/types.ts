import type { DeployedSite, DnsRecord } from '../../contract';
import type { Answer } from './dns';

export interface PlatformBinding {
  domain: string;
  ready: boolean;
  failed?: boolean;
  records: DnsRecord[];
  note: string;
  certificate?: string;
  zone?: string;
  certify?(signal: AbortSignal): Promise<string>;
}

export interface Owner {
  here: boolean;
  elsewhere: string | null;
  mainland?: boolean;
}

export interface Zone {
  name: string;
  dnsHere: boolean;
  active: boolean;
}

export interface DomainAdapter<Credential> {
  zones?(credential: Credential, signal: AbortSignal): Promise<Zone[]>;
  bind(
    credential: Credential,
    site: DeployedSite,
    domain: string,
    signal: AbortSignal,
  ): Promise<PlatformBinding>;
  bindings(
    credential: Credential,
    site: DeployedSite,
    signal: AbortSignal,
  ): Promise<PlatformBinding[]>;
  owner(
    credential: Credential,
    site: DeployedSite,
    domain: string,
    signal: AbortSignal,
  ): Promise<Owner>;
  pointsHere(answer: Answer, site: DeployedSite): boolean;
}

const secondLevel = new Set([
  'com.cn',
  'net.cn',
  'org.cn',
  'gov.cn',
  'edu.cn',
  'ac.cn',
  'com.hk',
  'com.tw',
  'com.sg',
  'com.my',
  'com.au',
  'co.uk',
  'org.uk',
  'co.jp',
  'co.kr',
  'co.nz',
]);

export function apexOf(domain: string) {
  const labels = domain.split('.');
  const size = secondLevel.has(labels.slice(-2).join('.')) ? 3 : 2;
  return labels.slice(-size).join('.');
}

export const coveredBy = (domain: string, zone: string) =>
  domain === zone || domain.endsWith(`.${zone}`);
