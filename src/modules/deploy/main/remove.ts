import { providerNames, type DeployedSite } from '../contract';
import { adapterFor } from './adapters';
import { credentialFor } from './credentials';
import { failureOutcome } from './errors';
import { forgetSite, getSite } from './registry';

export async function removeSite(
  id: string,
  options: { localOnly?: boolean; signal?: AbortSignal } = {},
) {
  const site: DeployedSite = getSite(id);
  if (options.localOnly) {
    forgetSite(site.id);
    return {
      ok: true as const,
      id: site.id,
      remote: 'kept' as const,
      message: `已移除本机登记，${providerNames[site.provider]} 上的项目保留。`,
    };
  }
  const signal = options.signal ?? AbortSignal.timeout(120_000);
  try {
    const remote = await adapterFor(site.provider).remove(
      credentialFor(site.provider) as never,
      site.projectRef,
      signal,
    );
    forgetSite(site.id);
    return {
      ok: true as const,
      id: site.id,
      remote,
      message:
        remote === 'missing'
          ? `${providerNames[site.provider]} 上已经没有这个项目，已移除本机登记。`
          : `已从 ${providerNames[site.provider]} 删除 ${site.name}，并移除本机登记。${site.customDomain ? `如果为 ${site.customDomain} 手动添加过解析记录，记得到 DNS 服务商那里删掉。` : ''}`,
    };
  } catch (error) {
    return failureOutcome(error, site.provider, 'remove');
  }
}
