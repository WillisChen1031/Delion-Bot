import type { Credential } from '../credentials';
import { edgeoneCall, type EdgeOneSite } from '../adapters/edgeone';
import type { DomainAdapter, PlatformBinding } from './types';

type EdgeOne = Credential<'edgeone'>;

interface PagesDomain {
  Type?: string;
  Domain?: string;
  Status?: string;
  Cname?: string;
  OwnershipVerification?: {
    DnsVerification?: { RecordType?: string; Subdomain?: string; RecordValue?: string } | null;
  } | null;
}

function binding(row: PagesDomain & { Domain: string }): PlatformBinding {
  const proof = row.OwnershipVerification?.DnsVerification;
  const ready = row.Status?.toLowerCase() === 'online';
  const records = ready
    ? []
    : [
        ...(proof?.RecordValue
          ? [
              {
                type: proof.RecordType ?? 'TXT',
                name: proof.Subdomain ?? row.Domain,
                value: proof.RecordValue,
              },
            ]
          : []),
        ...(row.Cname ? [{ type: 'CNAME', name: row.Domain, value: row.Cname }] : []),
      ];
  return {
    domain: row.Domain,
    ready,
    records,
    note: ready
      ? 'EdgeOne 显示这个域名已生效。'
      : records.length
        ? '请在域名的 DNS 服务商添加下面的记录，主机记录按平台给出的填写。生效后 EdgeOne 会自动验证；长时间没有通过时，到控制台项目的「域名管理」里点验证。'
        : 'EdgeOne 还没返回要添加的记录。到 EdgeOne 控制台这个 Pages 项目的「域名管理」里看它要的 CNAME（域名的 DNS 也在 EdgeOne 时，可能已经自动添加），或者过一两分钟再查一次状态。',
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
      ? binding(row)
      : {
          domain,
          ready: false,
          records: [],
          note: 'EdgeOne 已接受绑定，但还没返回要添加的记录。稍后再检查一次。',
        };
  },

  async bindings(credential, deployed, signal) {
    return (await rows(site, credential, deployed.projectRef, signal)).map(binding);
  },

  async owner(credential, deployed, domain, signal) {
    const matching = (await projects(site, credential, signal)).filter((project) =>
      (project.CustomDomains ?? []).some((entry) => entry.Domain === domain),
    );
    const other = matching.find((project) => project.ProjectId !== deployed.projectRef);
    return {
      here: matching.some((project) => project.ProjectId === deployed.projectRef),
      elsewhere: other ? `EdgeOne 项目「${other.Name ?? other.ProjectId ?? '未知'}」` : null,
    };
  },

  pointsHere: (answer) =>
    answer.type === 'CNAME' && /edgeone|(^|\.)dnse\d*\.com$/.test(answer.value),
});

export const edgeoneDomains = edgeoneDomainAdapter('global');
export const edgeoneChinaDomains = edgeoneDomainAdapter('china');
