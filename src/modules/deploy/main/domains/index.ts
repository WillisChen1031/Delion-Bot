import { randomBytes } from 'node:crypto';
import {
  composeDomain,
  domainName,
  isEdgeOne,
  providerNames,
  takesOtherApex,
  type DeployedSite,
  type DomainBinding,
  type DomainCheck,
  type DomainChoice,
  type DomainOptions,
  type DomainTarget,
  type EdgeOneProvider,
  type SiteProvider,
  type TakenDomain,
} from '../../contract';
import { probe } from '../access';
import { credentialFor, credentialStatus, type Credential } from '../credentials';
import { DeployError, localFailure } from '../errors';
import {
  clearPendingDomain,
  findSite,
  getSite,
  listSites,
  setCustomDomain,
  setPendingDomain,
  setPendingDomains,
} from '../registry';
import { cloudflareDomains } from './cloudflare';
import { lookupAddresses, lookupName, type Answer } from './dns';
import { edgeoneChinaDomains, edgeoneDomains } from './edgeone';
import { likelyFilable, tldOf } from './filing';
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

const same = (a: Answer[], b: Answer[]) =>
  a.length === b.length && a.every((answer) => b.some((other) => other.value === answer.value));

const shown = (answers: Answer[]) =>
  answers.map((answer) => `${answer.type} ${answer.value}`).join('、');

async function publicDns(binding: PlatformBinding, signal: AbortSignal) {
  const { domain } = binding;
  const wanted = binding.records.find(
    (record) =>
      record.type.toUpperCase() === 'CNAME' &&
      (record.name === domain || domain.startsWith(`${record.name}.`)),
  );
  if (!wanted) return '';
  const target = wanted.value.replace(/\.$/, '').toLowerCase();
  const [answers, expected] = await Promise.all([
    lookupName(domain, signal).catch(() => null),
    lookupAddresses(target, signal).catch(() => []),
  ]);
  if (!answers) return '';
  if (!answers.length) return ` 公共 DNS 里还查不到 ${domain} 的解析。`;
  if (answers.some((answer) => answer.type === 'CNAME' && answer.value === target))
    return ` 公共 DNS 里 ${domain} 已经指向 ${target}。`;
  if (answers.some((answer) => answer.type === 'CNAME'))
    return ` 公共 DNS 里 ${domain} 现在指向 ${shown(answers)}，还不是 ${target}。`;
  if (answers.some((answer) => expected.some((address) => address.value === answer.value)))
    return ` 公共 DNS 里 ${domain} 已经解析到 ${target} 的地址（${shown(answers)}）：DNS 服务商把 CNAME 展开成了 A 记录，这样也算指对了。`;
  return ` 公共 DNS 里 ${domain} 现在解析到 ${shown(answers)}，跟 ${target} 现在的地址对不上。`;
}

async function settle(binding: PlatformBinding, signal: AbortSignal): Promise<DomainBinding> {
  const { domain, records } = binding;
  if (binding.failed) return { domain, state: 'failed', records, note: binding.note };
  const note = `${binding.note}${await publicDns(binding, signal)}`;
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
  const plain = await probe(`http://${domain}/`, signal, { attempts: 1 });
  if (plain.kind === 'public' || plain.kind === 'restricted') {
    const certified = binding.certify ? await binding.certify(signal) : null;
    return {
      domain,
      state: 'certificate',
      records: [],
      note: `解析已经生效：未登录打开 http://${domain} ${plain.detail}，但 https 还打不开（${seen.detail}），只差 HTTPS 证书。${certified ?? binding.certificate ?? '证书一般由平台自动签发，过几分钟再查一次。'}`,
    };
  }
  return {
    domain,
    state: 'pending',
    records,
    note: `${note} 现在还打不开（${seen.detail}）。解析和证书生效通常要几分钟，最长可能要 48 小时，稍后再查一次。${binding.certificate ?? ''}`,
  };
}

const accepted = new Map<string, { at: number; seen: boolean; binding: DomainBinding }[]>();

function acceptedFor(siteId: string) {
  return (accepted.get(siteId) ?? []).filter((entry) => Date.now() - entry.at < 60 * 60_000);
}

export function pendingDomains(siteId: string) {
  const saved = (findSite(siteId)?.pendingDomains ?? []).map((entry) => entry.domain);
  const accepted = acceptedFor(siteId).map((entry) => entry.binding.domain);
  return [...new Set([...saved, ...accepted])];
}

export function takenDomains(siteId?: string): TakenDomain[] {
  return listSites()
    .filter((entry) => entry.id !== siteId)
    .flatMap((entry) => [
      ...(entry.customDomain
        ? [
            {
              domain: entry.customDomain,
              site: entry.name,
              provider: entry.provider,
              state: 'active' as const,
            },
          ]
        : []),
      ...pendingDomains(entry.id)
        .filter((domain) => domain !== entry.customDomain)
        .map((domain) => ({
          domain,
          site: entry.name,
          provider: entry.provider,
          state:
            entry.pendingDomains.find((item) => item.domain === domain)?.state ??
            ('pending' as const),
        })),
    ]);
}

function stillProcessing(site: DeployedSite, listed: DomainBinding[]) {
  const waiting = acceptedFor(site.id).flatMap((entry) => {
    const found = listed.find((binding) => binding.domain === entry.binding.domain);
    if (found) return found.state === 'pending' ? [{ ...entry, seen: true }] : [];
    return entry.seen ? [] : [entry];
  });
  accepted.set(site.id, waiting);
  return waiting
    .filter((entry) => !entry.seen)
    .map(({ binding }) => ({
      ...binding,
      state: 'pending' as const,
      note: `${providerNames[site.provider]} 已经接受了这个绑定，还在处理，列表里暂时查不到。稍后再查一次。`,
    }));
}

async function checked(site: DeployedSite, bindings: PlatformBinding[], signal: AbortSignal) {
  const listed = await Promise.all(bindings.map((binding) => settle(binding, signal)));
  const settled = [...listed, ...stillProcessing(site, listed)];
  const opens = settled.filter((binding) => binding.state === 'active').map(({ domain }) => domain);
  const active = opens.find((domain) => domain === site.customDomain) ?? opens[0];
  if (active) setCustomDomain(site.id, active);
  else if (!settled.some((binding) => binding.domain === site.customDomain))
    setCustomDomain(site.id, null);
  const waiting = settled.filter(
    (binding) =>
      (binding.state === 'pending' || binding.state === 'certificate') && binding.domain !== active,
  );
  setPendingDomains(
    site.id,
    waiting.map(({ domain, state }) => ({
      domain,
      state: state === 'certificate' ? 'certificate' : 'pending',
    })),
  );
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

async function listChoices(site: DeployedSite, signal: AbortSignal) {
  const configured = credentialStatus().configured;
  const sources = listers.filter((provider) => configured[provider]);
  const listed = await Promise.allSettled(
    sources.map((provider) => adapterFor(provider).zones!(credentialFor(provider), signal)),
  );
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
  if (!lookupErrors.length) listings.set(site.id, { at: Date.now(), choices: unique });
  return { choices: unique, lookupErrors };
}

const listings = new Map<string, { at: number; choices: DomainChoice[] }>();

const edgeoneSite = (site: DeployedSite) => isEdgeOne(site.provider);

export function dnsPlan(site: DeployedSite, apex: string) {
  const entry = listings.get(site.id);
  if (!entry || Date.now() - entry.at > 30 * 60_000 || site.provider === 'cloudflare') return null;
  const platform = providerNames[site.provider];
  const picked = entry.choices.find((item) => item.domain === apex);
  if (!picked && edgeoneSite(site))
    return `${apex} 是手动填的主域名。EdgeOne 的令牌不能列出账号里的域名：绑定后按 EdgeOne 给出的记录添加解析；它的 DNS 也在 EdgeOne 时，到 EdgeOne 控制台的 DNS 记录里添加。`;
  if (!picked)
    return `${apex} 是手动填的主域名，没在你已配置的平台账号里查到：绑定后需要你到它的 DNS 服务商添加 ${platform} 给出的记录。`;
  if (picked.binding === 'auto')
    return `${apex} 的 DNS 在这个 ${platform} 账号里，${platform} 会自动添加解析记录。`;
  const where = providerNames[picked.listedBy];
  if (picked.listedBy === site.provider)
    return `${apex} 在这个 ${platform} 账号里，但 DNS 不在 ${platform}：绑定后需要你到 DNS 服务商添加 ${platform} 给出的记录。`;
  return picked.dnsHere
    ? `${apex} 的 DNS 在 ${where}，不在 ${platform}：绑定后需要你到 ${where} 添加 ${platform} 给出的记录。`
    : `${apex} 在 ${where} 账号里，但 DNS 不在那里：绑定后需要你到 DNS 服务商添加 ${platform} 给出的记录。`;
}

export async function domainOptions(siteId: string, signal: AbortSignal): Promise<DomainOptions> {
  const site = getSite(siteId);
  const [bound, { choices, lookupErrors }] = await Promise.all([
    domainStatus(siteId, signal),
    listChoices(site, signal),
  ]);
  return { bound, choices, taken: takenDomains(siteId), rules: rules[site.provider], lookupErrors };
}

async function resolveTarget(siteId: string, target: DomainTarget, signal: AbortSignal) {
  const site = getSite(siteId);
  const parsed = domainName.safeParse(composeDomain(target));
  if (!parsed.success)
    throw localFailure('check', parsed.error.issues[0]?.message ?? '域名格式不对。', site.provider);
  const { choices } = await listChoices(site, signal);
  const usable = choices.filter((item) => item.binding !== 'unsupported');
  const picked = choices.find((item) => item.domain === target.apex);
  if (picked?.binding === 'unsupported') throw localFailure('check', picked.note, site.provider);
  if (usable.length && !picked && !takesOtherApex(site.provider))
    throw localFailure(
      'check',
      `主域名要从账号里查到的域名里选：${usable.map((item) => item.domain).join('、')}。`,
      site.provider,
    );
  return { site, domain: parsed.data, listed: Boolean(picked) };
}

const checks = new Map<string, { at: number; check: DomainCheck }>();

export function recentCheck(siteId: string, domain: string) {
  const entry = checks.get(`${siteId}:${domain}`);
  return entry && Date.now() - entry.at < 10 * 60_000 ? entry.check : null;
}

function dnsConflict(
  site: DeployedSite,
  domain: string,
  apex: string,
  answers: Answer[],
  wildcard: Answer[],
) {
  const platform = providerNames[site.provider];
  if (!answers.length) return null;
  if (domain !== apex && same(answers, wildcard))
    return {
      blocking: false,
      message: `${apex} 有通配记录（*.${apex}），${domain} 现在跟着它解析（${shown(answers)}）。绑定后为 ${domain} 加的记录会优先生效。`,
    };
  if (answers.some((answer) => adapterFor(site.provider).pointsHere(answer, site)))
    return {
      blocking: false,
      message: `${domain} 已经解析到 ${platform}（${shown(answers)}）。`,
    };
  return {
    blocking: true,
    message:
      site.provider === 'cloudflare'
        ? `${domain} 在 DNS 里已经有记录（${shown(answers)}）。Cloudflare 不能把已有记录的名字绑给 Worker：先在 Cloudflare 的 DNS 记录里删掉它，或者换一个子域名。`
        : `${domain} 在 DNS 里已经有记录（${shown(answers)}），指向别处。绑定后要把它改成平台给出的值，原来用这个名字的服务会打不开。确定不要了就先删掉旧记录再检查，或者换一个子域名。`,
  };
}

export async function checkDomain(
  siteId: string,
  target: DomainTarget,
  signal: AbortSignal,
): Promise<DomainCheck> {
  const { site, domain, listed } = await resolveTarget(siteId, target, signal);
  const platform = providerNames[site.provider];
  const conflicts: DomainCheck['conflicts'] = [];
  const checked = ['Delion Bot 里登记的网站'];
  const other = takenDomains(site.id).find((entry) => entry.domain === domain);
  if (other)
    conflicts.push({
      blocking: true,
      message:
        other.state === 'active'
          ? `${domain} 已经是 Delion Bot 里网站「${other.site}」（${providerNames[other.provider]}）的自定义域名。`
          : `${domain} 已经绑在 Delion Bot 里的网站「${other.site}」（${providerNames[other.provider]}）上，还在等生效。先在那个网站上解绑或删除它，或者换一个子域名。`,
    });
  const [owner, answers, wildcard] = await Promise.allSettled([
    adapterFor(site.provider).owner(credentialFor(site.provider), site, domain, signal),
    lookupName(domain, signal),
    domain === target.apex
      ? Promise.resolve([])
      : lookupName(`delion-${randomBytes(6).toString('hex')}.${target.apex}`, signal),
  ]);
  const here = owner.status === 'fulfilled' && owner.value.here;
  if (owner.status === 'fulfilled') {
    checked.push(`${platform} 上已绑定的域名`);
    if (owner.value.here)
      conflicts.push({
        blocking: true,
        message: `${domain} 已经绑在这个网站上了，不用再绑。状态在「已绑定」里看。`,
      });
    if (owner.value.elsewhere)
      conflicts.push({
        blocking: true,
        message: `${domain} 已经绑在 ${owner.value.elsewhere} 上。先在那里解绑，或者换一个子域名。`,
      });
  } else
    conflicts.push({
      blocking: false,
      message: `没能查 ${platform} 上有没有别的网站用了 ${domain}（${message(owner.reason)}）。`,
    });
  if (answers.status === 'fulfilled') {
    checked.push('公共 DNS 解析');
    const found = here
      ? null
      : dnsConflict(
          site,
          domain,
          target.apex,
          answers.value,
          wildcard.status === 'fulfilled' ? wildcard.value : [],
        );
    if (found) conflicts.push(found);
  } else
    conflicts.push({
      blocking: false,
      message: `没能查 ${domain} 的 DNS 解析（${message(answers.reason)}）。`,
    });
  if (owner.status === 'fulfilled' && owner.value.mainland && !likelyFilable(domain))
    conflicts.unshift({
      blocking: false,
      ask: true,
      message: `${domain} 的后缀 .${tldOf(domain)} 不在常见的可备案后缀里（以工信部公布的名单为准），多半做不了工信部备案。这个 EdgeOne 项目的加速区域含中国大陆，没备案的域名会被平台拒绝或打不开。建议换一个已备案或能备案的域名；确定已经备案的话可以继续绑定。`,
    });
  if (!listed)
    conflicts.push({
      blocking: false,
      message: edgeoneSite(site)
        ? `${target.apex} 是手动填的主域名：EdgeOne 的令牌不能列出账号里的域名，所以这里查不到它的 DNS 在不在 EdgeOne。`
        : `${target.apex} 没在你已配置的平台账号里查到，是手动填的主域名。`,
    });
  const check = { domain, conflicts, checked };
  checks.set(`${site.id}:${domain}`, { at: Date.now(), check });
  return check;
}

export async function bindDomain(siteId: string, target: DomainTarget, signal: AbortSignal) {
  const check = await checkDomain(siteId, target, signal);
  const site = getSite(siteId);
  const blocking = check.conflicts.filter((conflict) => conflict.blocking);
  if (blocking.length)
    throw localFailure(
      'check',
      `没有绑定：${blocking.map((conflict) => conflict.message).join(' ')}`,
      site.provider,
    );
  const binding = await adapterFor(site.provider).bind(
    credentialFor(site.provider),
    site,
    check.domain,
    signal,
  );
  const settled = await settle(binding, signal);
  if (settled.state === 'active') {
    setCustomDomain(site.id, check.domain);
    clearPendingDomain(site.id, check.domain);
  }
  if (settled.state === 'pending' || settled.state === 'certificate')
    setPendingDomain(site.id, check.domain, settled.state);
  if (settled.state === 'pending')
    accepted.set(site.id, [
      ...acceptedFor(site.id).filter((entry) => entry.binding.domain !== settled.domain),
      { at: Date.now(), seen: false, binding: settled },
    ]);
  return { ...settled, check };
}

export async function certificateZones(provider: EdgeOneProvider, signal: AbortSignal) {
  const sites = listSites().filter((entry) => entry.provider === provider);
  const found = await Promise.allSettled(
    sites.map((entry) => adapterFor(provider).bindings(credentialFor(provider), entry, signal)),
  );
  return [
    ...new Set(
      found.flatMap((result) =>
        result.status === 'fulfilled'
          ? result.value.flatMap((binding) => (binding.zone ? [binding.zone] : []))
          : [],
      ),
    ),
  ];
}
