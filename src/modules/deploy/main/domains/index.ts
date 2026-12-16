import {
  providerNames,
  type DeployedSite,
  type DomainBinding,
  type DomainChoice,
  type DomainOptions,
  type SiteProvider,
} from '../../contract';
import { probe } from '../access';
import { credentialFor, credentialStatus, type Credential } from '../credentials';
import { DeployError } from '../errors';
import { getSite, setCustomDomain } from '../registry';
import { cloudflareDomains } from './cloudflare';
import { edgeoneChinaDomains, edgeoneDomains } from './edgeone';
import { netlifyDomains } from './netlify';
import type { DomainAdapter, PlatformBinding, Zone } from './types';
import { vercelDomains } from './vercel';

const adapters: { [P in SiteProvider]: DomainAdapter<Credential<P>> } = {
  cloudflare: cloudflareDomains,
  netlify: netlifyDomains,
  vercel: vercelDomains,
  edgeone: edgeoneDomains,
  'edgeone-china': edgeoneChinaDomains,
};

const listers = ['cloudflare', 'netlify', 'vercel'] as const;

const adapterFor = (provider: SiteProvider) => adapters[provider] as DomainAdapter<Credential>;

const filingRule =
  'EdgeOne 项目的加速区域包含中国大陆（「中国大陆可用区」或「全球可用区（含中国大陆）」）时，域名必须先完成工信部 ICP 备案；只用「全球可用区（不含中国大陆）」不需要备案。';

const rules: Record<SiteProvider, string[]> = {
  cloudflare: [
    'Cloudflare Workers 只能绑定这个 Cloudflare 账号里已生效的域名，解析记录和证书由 Cloudflare 自动添加。',
    '要绑定的主机名上不能已经有 CNAME 记录。',
  ],
  netlify: [
    '域名的 DNS 在 Netlify 时自动添加解析记录；在别处时，绑定后要在那里添加 Netlify 给出的记录。',
    '原来的 netlify.app 地址会一直可用。',
  ],
  vercel: [
    '域名的 DNS 在 Vercel 时自动配置；在别处时，绑定后要在那里添加 Vercel 给出的记录，域名在别的 Vercel 账号用过时还要加一条 TXT 验证记录。',
    '删除这个 Vercel 项目时，绑定的域名会一起移除。',
  ],
  edgeone: [
    'EdgeOne Pages 的 Token 查不到账号里有哪些域名，请用户直接说要用哪个域名。',
    '绑定后要在域名的 DNS 服务商添加 EdgeOne 给出的记录（CNAME，有时还有一条 TXT 验证）。',
    filingRule,
  ],
  'edgeone-china': [
    'EdgeOne Pages 的 Token 查不到账号里有哪些域名，请用户直接说要用哪个域名。',
    '绑定后要在域名的 DNS 服务商添加 EdgeOne 给出的记录（CNAME，有时还有一条 TXT 验证）。',
    filingRule,
  ],
};

async function settle(binding: PlatformBinding, signal: AbortSignal): Promise<DomainBinding> {
  const { domain, records, note } = binding;
  if (binding.failed) return { domain, state: 'failed', records, note };
  if (!binding.ready) return { domain, state: 'pending', records, note };
  const seen = await probe(`https://${domain}/`, signal, { attempts: 1 });
  if (seen.kind === 'public')
    return {
      domain,
      state: 'active',
      records: [],
      note: `已用未登录的方式打开过 https://${domain}，访客能访问。`,
    };
  if (seen.kind === 'restricted')
    return {
      domain,
      state: 'active',
      records: [],
      note: `域名已经指向这个网站，但未登录打开时${seen.detail}，访客可能打不开。`,
    };
  return {
    domain,
    state: 'pending',
    records,
    note: `${note} 现在还打不开（${seen.detail}）。解析和证书生效通常要几分钟，最长可能要 48 小时，稍后再查一次。`,
  };
}

async function checked(site: DeployedSite, bindings: PlatformBinding[], signal: AbortSignal) {
  const settled = await Promise.all(bindings.map((binding) => settle(binding, signal)));
  const active = settled.find((binding) => binding.state === 'active')?.domain;
  if (active) setCustomDomain(site.id, active);
  else if (!settled.some((binding) => binding.domain === site.customDomain))
    setCustomDomain(site.id, null);
  return settled;
}

export async function domainStatus(siteId: string, signal: AbortSignal) {
  const site = getSite(siteId);
  const bindings = await adapterFor(site.provider).bindings(
    credentialFor(site.provider),
    site,
    signal,
  );
  return checked(site, bindings, signal);
}

export async function bindDomain(siteId: string, domain: string, signal: AbortSignal) {
  const site = getSite(siteId);
  const binding = await adapterFor(site.provider).bind(
    credentialFor(site.provider),
    site,
    domain,
    signal,
  );
  const settled = await settle(binding, signal);
  if (settled.state === 'active') setCustomDomain(site.id, domain);
  return settled;
}

function choice(target: SiteProvider, listedBy: SiteProvider, zone: Zone): DomainChoice {
  const base = { domain: zone.name, listedBy, dnsHere: zone.dnsHere };
  const where = providerNames[listedBy];
  if (target === 'cloudflare') {
    if (listedBy !== 'cloudflare')
      return {
        ...base,
        binding: 'unsupported',
        note: `这个域名在 ${where}，Cloudflare Workers 只能绑定本 Cloudflare 账号里已生效的域名。`,
      };
    return zone.active
      ? { ...base, binding: 'auto', note: '在这个 Cloudflare 账号里，可以直接绑定它或它的子域名。' }
      : {
          ...base,
          binding: 'unsupported',
          note: '在 Cloudflare 上还没生效，要等域名服务器（NS）改好后才能绑定。',
        };
  }
  if (listedBy === target && zone.dnsHere)
    return { ...base, binding: 'auto', note: `DNS 在 ${where}，绑定后自动添加解析记录。` };
  return {
    ...base,
    binding: 'manual',
    note: zone.dnsHere
      ? `DNS 在 ${where}${zone.active ? '' : '（还没生效）'}，绑定后要在那里添加平台给出的记录。`
      : `域名在 ${where} 账号里，但 DNS 不在 ${where}，绑定后要在 DNS 服务商添加平台给出的记录。`,
  };
}

const rank = { auto: 0, manual: 1, unsupported: 2 } as const;

const message = (error: unknown) =>
  error instanceof DeployError
    ? error.failure.message
    : error instanceof Error
      ? error.message
      : String(error);

export async function domainOptions(siteId: string, signal: AbortSignal): Promise<DomainOptions> {
  const site = getSite(siteId);
  const configured = credentialStatus().configured;
  const sources = listers.filter((provider) => configured[provider]);
  const [bound, listed] = await Promise.all([
    domainStatus(siteId, signal),
    Promise.allSettled(
      sources.map((provider) => adapterFor(provider).zones!(credentialFor(provider), signal)),
    ),
  ]);
  const choices: DomainChoice[] = [];
  const lookupErrors: DomainOptions['lookupErrors'] = [];
  listed.forEach((result, index) => {
    const provider = sources[index]!;
    if (result.status === 'rejected') {
      lookupErrors.push({ provider, message: message(result.reason) });
      return;
    }
    if (provider === 'cloudflare' && result.value.length === 0)
      lookupErrors.push({
        provider,
        message:
          'Cloudflare 账号里没查到域名。如果你在 Cloudflare 上有域名，Token 可能缺少「区域 › 区域 › 读取」权限。',
      });
    choices.push(...result.value.map((zone) => choice(site.provider, provider, zone)));
  });
  const unique = choices
    .toSorted((a, b) => rank[a.binding] - rank[b.binding])
    .filter(
      (item, index, list) => list.findIndex((other) => other.domain === item.domain) === index,
    );
  return { bound, choices: unique, rules: rules[site.provider], lookupErrors };
}
