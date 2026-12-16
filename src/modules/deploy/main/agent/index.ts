import { z } from 'zod';
import type { CommandDomain } from '../../../../core/capabilities/commands';
import { tool } from '../../../../core/capabilities/domain-tools';
import { providerNames } from '../../contract';
import { credentialStatus } from '../credentials';
import { getSite, listSites } from '../registry';
import { removeSite } from '../remove';
import skill from './skill/SKILL.md?raw';

export const deployDomain = {
  name: 'site',
  description:
    'List websites this app has published to the user’s own Cloudflare, Netlify, Vercel or EdgeOne account, and delete them.',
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
