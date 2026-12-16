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
  const ready = row.Status === 'Pass';
  const failed = row.Status === 'Fail';
  return {
    domain: row.Domain,
    ready,
    failed,
    records: ready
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
        ],
    note: ready
      ? 'EdgeOne 显示这个域名已生效。'
      : failed
        ? 'EdgeOne 显示这个域名验证失败。请核对下面的记录，或到控制台项目的「域名管理」里查看原因。'
        : '请在域名的 DNS 服务商添加下面的记录，主机记录按平台给出的填写。生效后 EdgeOne 会自动验证；长时间没有通过时，到控制台项目的「域名管理」里点验证。',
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
});

export const edgeoneDomains = edgeoneDomainAdapter('global');
export const edgeoneChinaDomains = edgeoneDomainAdapter('china');
