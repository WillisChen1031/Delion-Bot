import type { Credential } from '../credentials';
import { edgeoneCall, edgeoneProviders, type EdgeOneSite } from '../adapters/edgeone';
import { certify } from './edgeone-certificate';
import type { DomainAdapter, PlatformBinding } from './types';

type EdgeOne = Credential<'edgeone'>;

interface PagesDomain {
  Type?: string;
  Domain?: string;
  Status?: string;
  Cname?: string;
  ZoneId?: string;
  OwnershipVerification?: {
    DnsVerification?: { RecordType?: string; Subdomain?: string; RecordValue?: string } | null;
  } | null;
}

const manualCertificate =
  'EdgeOne 不会自动给自定义域名配 HTTPS 证书：解析生效后，到控制台这个 Pages 项目的「域名管理」里给它申请免费证书，不然 https 打不开。也可以在 设置 › 网站发布 › EdgeOne 填腾讯云 API 密钥，让 Delion Bot 自动申请。';

const keyedCertificate =
  '你在设置里填了腾讯云 API 密钥：解析生效后，Delion Bot 会自动给它申请 EdgeOne 免费证书。';

const certificateText = (credential: EdgeOne) =>
  credential.certificateKey ? keyedCertificate : manualCertificate;

const recordsLater =
  'EdgeOne 要过几分钟才给出要添加的 CNAME，有时超过五分钟：过几分钟再查一次状态，或者到控制台这个 Pages 项目的「域名管理」里看（域名的 DNS 也在 EdgeOne 时，可能已经自动添加）。';

function binding(
  site: EdgeOneSite,
  credential: EdgeOne,
  row: PagesDomain & { Domain: string },
): PlatformBinding {
  const certificate = certificateText(credential);
  const key = credential.certificateKey;
  const proof = row.OwnershipVerification?.DnsVerification;
  const ready = row.Status?.toLowerCase() === 'online';
  const cname = row.Cname ? [{ type: 'CNAME', name: row.Domain, value: row.Cname }] : [];
  const records =
    ready || !proof?.RecordValue
      ? cname
      : [
          {
            type: proof.RecordType ?? 'TXT',
            name: proof.Subdomain ?? row.Domain,
            value: proof.RecordValue,
          },
          ...cname,
        ];
  return {
    domain: row.Domain,
    ready,
    records,
    certificate,
    ...(row.ZoneId && { zone: row.ZoneId }),
    ...(key && {
      certify: (signal: AbortSignal) =>
        certify(edgeoneProviders[site], key, row.ZoneId, row.Domain, signal),
    }),
    note: ready
      ? `EdgeOne 那边已经接入这个域名，还要等域名的 DNS 解析生效。${cname.length ? '请确认域名的 DNS 服务商里有下面这条 CNAME 记录。' : ''}`
      : records.length
        ? `请在域名的 DNS 服务商添加下面的记录，主机记录按平台给出的填写。生效后 EdgeOne 会自动验证；长时间没有通过时，到控制台项目的「域名管理」里点验证。${certificate}`
        : `EdgeOne 已接受绑定，还没给出要添加的记录。${recordsLater}${certificate}`,
  };
}

async function rows(
  site: EdgeOneSite,
  credential: EdgeOne,
  projectId: string,
  signal: AbortSignal,
  domain?: string,
) {
  const result = await edgeoneCall<{ PagesDomains?: PagesDomain[] }>(
    site,
    credential,
    'domains',
    'DescribePagesZoneCustomDomains',
    { ProjectId: projectId, ...(domain && { CustomDomains: [{ Domain: domain }] }) },
    signal,
  );
  return (result.PagesDomains ?? []).filter(
    (row): row is PagesDomain & { Domain: string } =>
      Boolean(row.Domain) && row.Type !== 'Preset' && (!domain || row.Domain === domain),
  );
}

interface PagesProject {
  ProjectId?: string;
  Name?: string;
  Area?: string;
  CustomDomains?: { Domain?: string }[] | null;
}

async function projects(site: EdgeOneSite, credential: EdgeOne, signal: AbortSignal) {
  const found: PagesProject[] = [];
  for (let offset = 0; offset < 500; offset += 100) {
    const result = await edgeoneCall<{ Projects?: PagesProject[]; TotalCount?: number }>(
      site,
      credential,
      'check',
      'DescribePagesProjects',
      { Offset: offset, Limit: 100, OrderBy: 'CreatedOn' },
      signal,
    );
    const batch = result.Projects ?? [];
    found.push(...batch);
    if (batch.length < 100 || found.length >= (result.TotalCount ?? 0)) break;
  }
  return found;
}

const edgeoneDomainAdapter = (site: EdgeOneSite): DomainAdapter<EdgeOne> => ({
  async bind(credential, deployed, domain, signal) {
    await edgeoneCall(
      site,
      credential,
      'bind',
      'CreatePagesZoneCustomDomain',
      { ProjectId: deployed.projectRef, Domain: domain },
      signal,
    );
    const [row] = await rows(site, credential, deployed.projectRef, signal, domain);
    return row
      ? binding(site, credential, row)
      : {
          domain,
          ready: false,
          records: [],
          note: `EdgeOne 已接受绑定，还没给出要添加的记录。${recordsLater}${certificateText(credential)}`,
        };
  },

  async bindings(credential, deployed, signal) {
    return (await rows(site, credential, deployed.projectRef, signal)).map((row) =>
      binding(site, credential, row),
    );
  },

  async owner(credential, deployed, domain, signal) {
    const all = await projects(site, credential, signal);
    const matching = all.filter((project) =>
      (project.CustomDomains ?? []).some((entry) => entry.Domain === domain),
    );
    const other = matching.find((project) => project.ProjectId !== deployed.projectRef);
    const self = all.find((project) => project.ProjectId === deployed.projectRef);
    return {
      here: matching.some((project) => project.ProjectId === deployed.projectRef),
      elsewhere: other ? `EdgeOne 项目「${other.Name ?? other.ProjectId ?? '未知'}」` : null,
      mainland: (self?.Area ?? credential.area) !== 'overseas',
    };
  },

  pointsHere: (answer) =>
    answer.type === 'CNAME' && /edgeone|(^|\.)dnso?e\d*\.com$/.test(answer.value),
});

export const edgeoneDomains = edgeoneDomainAdapter('global');
export const edgeoneChinaDomains = edgeoneDomainAdapter('china');
