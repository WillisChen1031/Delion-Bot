import { clipboard, shell } from 'electron';
import { defineModule } from '../../app/module';
import { registerCommandDomain } from '../../core/capabilities/commands';
import { registerSiteDeployer } from '../../core/capabilities/site-deploy';
import { registerSecretLabel } from '../../core/ports';
import { ToolError } from '../../core/capabilities/domain-tools';
import { implement } from '../../core/protocol/contract';
import { deployContract, providerNames, type DeployedSite, type SiteProvider } from './contract';
import { deploySchema } from './data/schema';
import { adapterFor } from './main/adapters';
import { cloudflareAccounts } from './main/adapters/cloudflare';
import { deployDomain } from './main/agent';
import {
  CREDENTIALS_NAMESPACE,
  DEFAULT_NAMESPACE,
  credentialStatus,
  removeCertificateKey,
  removeCredential,
  saveCertificateKey,
  saveCredential,
  setDefaultProvider,
} from './main/credentials';
import {
  confirmationFields,
  expectedAccess,
  prepareDeploy,
  runDeploy,
  siteDeployer,
} from './main/deploy';
import {
  bindDomain,
  certificateZones,
  checkDomain,
  domainOptions,
  domainStatus,
} from './main/domains';
import { checkCertificateKey } from './main/domains/edgeone-certificate';
import { DeployError, plainCredentialRefusal } from './main/errors';
import { visitorLink } from './main/links';
import { permissionGaps } from './main/permissions';
import { getSite, listSites } from './main/registry';
import { removeSite } from './main/remove';
import { openCertificateKeyPage, openTokenPage } from './main/token-pages';

export type { DeployedSite };

function described(error: unknown, provider: SiteProvider): Error {
  const code =
    error instanceof DeployError
      ? error.failure.code
      : error instanceof ToolError
        ? error.code
        : null;
  if (code === 'NOT_CONFIGURED')
    return new Error(
      `这台电脑上还没有 ${providerNames[provider]} 的凭据。请先在「设置 › 网站发布」添加，再回来操作。`,
    );
  if (error instanceof DeployError) {
    const { failure } = error;
    const where = failure.provider ? `${providerNames[failure.provider]}：` : '';
    return new Error(`${where}${failure.message}${failure.retryable ? '（可稍后重试）' : ''}`);
  }
  return error instanceof Error ? error : new Error(String(error));
}

function credentialFailure(error: unknown, provider: SiteProvider, lookup = false): Error {
  const message =
    error instanceof DeployError ? plainCredentialRefusal(error.failure, provider, lookup) : null;
  return message ? new Error(message) : described(error, provider);
}

async function preparedFor(id: string, signal: AbortSignal) {
  const site = getSite(id);
  return prepareDeploy(
    { path: site.workspaceDir, projectName: site.name, siteId: site.id, spa: site.lastState.spa },
    [site.workspaceDir],
    signal,
    () => {},
  );
}

export const deployModule = defineModule({
  id: 'deploy',
  schema: deploySchema,
  register() {
    registerSecretLabel(CREDENTIALS_NAMESPACE, '网站发布平台凭据');
    registerSecretLabel(DEFAULT_NAMESPACE, '默认网站发布平台');
    registerCommandDomain(deployDomain);
    registerSiteDeployer(siteDeployer);
  },
  ipc: implement(deployContract, {
    sites: listSites,
    async remove({ id, localOnly }) {
      const result = await removeSite(id, { localOnly });
      if (!result.ok) throw described(new DeployError(result.error), getSite(id).provider);
      return {
        message: 'message' in result ? result.message : '已移除本机登记，平台上的项目保留。',
      };
    },
    async preview(id) {
      try {
        const prepared = await preparedFor(id, AbortSignal.timeout(60_000));
        return {
          siteId: id,
          provider: prepared.provider,
          name: prepared.name,
          fileCount: prepared.files.length,
          totalBytes: prepared.files.reduce((sum, file) => sum + file.size, 0),
          ignored: prepared.bundle.ignored,
          findings: prepared.findings,
          access: expectedAccess(prepared),
          notices: confirmationFields(prepared)
            .filter((field) => field.label === '提示')
            .map((field) => field.value),
        };
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    async redeploy(id) {
      try {
        const prepared = await preparedFor(id, AbortSignal.timeout(60_000));
        const { site } = await runDeploy(prepared, {
          sessionId: null,
          projectId: null,
          signal: new AbortController().signal,
          progress: () => {},
        });
        return site;
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    async copyLink(id) {
      const site = getSite(id);
      try {
        const link = await visitorLink(site, AbortSignal.timeout(20_000));
        await clipboard.writeText(link.url);
        return link;
      } catch (error) {
        throw described(error, site.provider);
      }
    },
    async openPreview(id) {
      const site = getSite(id);
      try {
        const link = await visitorLink(site, AbortSignal.timeout(20_000));
        await shell.openExternal(link.url);
        return link;
      } catch (error) {
        throw described(error, site.provider);
      }
    },
    async domainOptions(id) {
      try {
        return await domainOptions(id, AbortSignal.timeout(60_000));
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    async checkDomain({ id, ...target }) {
      try {
        return await checkDomain(id, target, AbortSignal.timeout(60_000));
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    async bindDomain({ id, ...target }) {
      try {
        return await bindDomain(id, target, AbortSignal.timeout(90_000));
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    async domainStatus(id) {
      try {
        return await domainStatus(id, AbortSignal.timeout(60_000));
      } catch (error) {
        throw described(error, getSite(id).provider);
      }
    },
    credentials: credentialStatus,
    async saveCredential(input) {
      try {
        return await saveCredential(
          input,
          (provider, credential) =>
            adapterFor(provider).verify(credential as never, AbortSignal.timeout(20_000)),
          (provider, credential) =>
            permissionGaps(provider, credential as never, AbortSignal.timeout(20_000)),
        );
      } catch (error) {
        throw credentialFailure(error, input.provider);
      }
    },
    removeCredential,
    setDefault: setDefaultProvider,
    async cloudflareAccounts(apiToken) {
      try {
        return await cloudflareAccounts(apiToken, AbortSignal.timeout(20_000));
      } catch (error) {
        throw credentialFailure(error, 'cloudflare', true);
      }
    },
    openTokenPage,
    async saveCertificateKey(input) {
      const signal = AbortSignal.timeout(30_000);
      try {
        return await saveCertificateKey(input, async (provider, credential) =>
          checkCertificateKey(
            provider,
            credential.certificateKey!,
            await certificateZones(provider, signal),
            signal,
          ),
        );
      } catch (error) {
        throw described(error, input.provider);
      }
    },
    removeCertificateKey,
    openCertificateKeyPage,
  }),
});
