import { z } from 'zod';
import type { CommandDomain } from '../../../../core/capabilities/commands';
import { ToolError, tool } from '../../../../core/capabilities/domain-tools';
import { domainName, providerNames } from '../../contract';
import { bindDomain, domainOptions, domainStatus } from '../domains';
import { credentialFor, credentialStatus } from '../credentials';
import { failureOutcome } from '../errors';
import { getSite, listSites } from '../registry';
import { removeSite } from '../remove';
import skill from './skill/SKILL.md?raw';

async function onPlatform<T extends object>(
  siteId: string,
  stage: string,
  work: (signal: AbortSignal) => Promise<T>,
) {
  const site = getSite(siteId);
  credentialFor(site.provider);
  try {
    return { ok: true as const, ...(await work(AbortSignal.timeout(90_000))) };
  } catch (error) {
    if (error instanceof ToolError) throw error;
    return failureOutcome(error, site.provider, stage);
  }
}

const dnsField = (provider: keyof typeof providerNames) =>
  provider === 'cloudflare'
    ? '域名要在这个 Cloudflare 账号里且已生效，Cloudflare 会自动添加解析记录并签发证书。'
    : provider === 'edgeone' || provider === 'edgeone-china'
      ? '绑定后需要你到域名的 DNS 服务商添加 EdgeOne 给出的记录。'
      : `域名的 DNS 在这个 ${providerNames[provider]} 账号里时，平台会自动添加解析记录；在别处时，需要你到 DNS 服务商添加绑定后给出的记录。`;

export const deployDomain = {
  name: 'site',
  description:
    'List websites this app has published to the user’s own Cloudflare, Netlify, Vercel or EdgeOne account, bind custom domains to them, and delete them.',
  skill: { name: 'deploy-site', files: [{ path: 'SKILL.md', content: skill }] },
  commands: {
    site_list: tool(
      'read',
      'List registered websites and which publishing platforms have credentials. Run before site_deploy so the user can choose between a new site and updating one of these.',
      z.object({}),
      () => {
        const status = credentialStatus();
        return {
          sites: listSites().map((site) => ({
            siteId: site.id,
            name: site.name,
            provider: site.provider,
            url: site.url,
            customDomain: site.customDomain ? `https://${site.customDomain}` : null,
            directory: site.workspaceDir,
            lastDeployedAt: site.lastState.deployedAt,
            fileCount: site.lastState.fileCount,
          })),
          platforms: Object.entries(status.configured).map(([provider, configured]) => ({
            provider,
            name: providerNames[provider as keyof typeof providerNames],
            configured,
            default: status.defaultProvider === provider,
          })),
        };
      },
    ),
    site_domain_options: tool(
      'read',
      'Look up custom domains for a registered website: domains already bound and their state, domains found in the user’s configured platform accounts with how each would be bound, and the platform’s rules. Run this before site_domain_bind whenever the user has not named the exact domain, then let the user choose.',
      z.object({ siteId: z.uuid() }),
      ({ siteId }) => onPlatform(siteId, 'domains', (signal) => domainOptions(siteId, signal)),
    ),
    site_domain_bind: tool(
      'restrictedWrite',
      'Bind a custom domain the user chose to a registered website on its platform. Returns the state and any DNS records the user still has to add at their DNS provider; repeat them to the user exactly.',
      z.object({ siteId: z.uuid(), domain: domainName }),
      ({ siteId, domain }) =>
        onPlatform(siteId, 'bind', (signal) => bindDomain(siteId, domain, signal)),
      ({ siteId, domain }) => {
        const site = getSite(siteId);
        const platform = providerNames[site.provider];
        return {
          title: '绑定自定义域名',
          fields: [
            { label: '平台', value: platform },
            { label: '网站', value: site.name },
            { label: '域名', value: domain },
            { label: '解析', value: dnsField(site.provider) },
            ...(site.provider === 'edgeone' || site.provider === 'edgeone-china'
              ? [
                  {
                    label: '备案',
                    value: '加速区域含中国大陆时，这个域名必须已完成工信部备案，否则平台会拒绝。',
                  },
                ]
              : []),
            {
              label: '影响',
              value: `会在 ${platform} 上把这个域名指向该网站，生效后任何人都能通过它打开网站。原来的网址继续可用。`,
            },
          ],
        };
      },
    ),
    site_domain_status: tool(
      'read',
      'Check again whether the custom domains bound to a registered website work: run after the user says they added the DNS records.',
      z.object({ siteId: z.uuid() }),
      ({ siteId }) =>
        onPlatform(siteId, 'domains', async (signal) => ({
          domains: await domainStatus(siteId, signal),
        })),
    ),
    site_delete: tool(
      'restrictedWrite',
      'Delete a registered website from its platform and remove it from the registry. Ask the user to confirm first; this takes the site offline and cannot be undone.',
      z.object({ siteId: z.uuid() }),
      ({ siteId }) => removeSite(siteId),
      ({ siteId }) => {
        const site = getSite(siteId);
        return {
          title: '删除网站',
          fields: [
            { label: '平台', value: providerNames[site.provider] },
            { label: '网站', value: site.name },
            {
              label: '网址',
              value: site.customDomain ? `https://${site.customDomain}` : site.url,
            },
            {
              label: '影响',
              value: `会删除 ${providerNames[site.provider]} 上的这个项目，网站随即下线，删除后无法恢复，并移除本机登记。`,
            },
          ],
        };
      },
    ),
  },
} satisfies CommandDomain;
