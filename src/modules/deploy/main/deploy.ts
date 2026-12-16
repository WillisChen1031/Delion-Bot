import { z } from 'zod';
import type {
  SiteDeployContext,
  SiteDeployer,
  SiteDeployInput,
  SiteDeployOutcome,
  SiteDeployPlan,
} from '../../../core/capabilities/site-deploy';
import { ToolError } from '../../../core/capabilities/domain-tools';
import {
  providerNames,
  type DeployedSite,
  type SensitiveFinding,
  type SiteProvider,
} from '../contract';
import { adapterFor } from './adapters';
import { vercelSpaConfig } from './adapters/vercel';
import { credentialFor, resolveProvider, type Credential } from './credentials';
import { DeployError, failureOutcome, localFailure } from './errors';
import { getSite, recordDeployment } from './registry';
import { scanFiles } from './sensitive-scan';
import {
  collectSite,
  MiB,
  preflight,
  withGenerated,
  type SiteBundle,
  type SiteFile,
} from './site-files';

export const siteName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    'projectName 只能用小写字母、数字和连字符，长度 1 到 63，首尾不能是连字符。',
  );

const inputSchema = z.object({
  path: z.string().trim().min(1),
  projectName: siteName,
  provider: z.string().optional(),
  siteId: z.uuid().optional(),
  spa: z.boolean().optional(),
});

const RUN_TIMEOUT_MS = 15 * 60_000;

export function formatBytes(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < MiB) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / MiB).toFixed(1)} MiB`;
}

export interface PreparedDeploy {
  provider: SiteProvider;
  name: string;
  existing: DeployedSite | null;
  bundle: SiteBundle;
  files: SiteFile[];
  findings: SensitiveFinding[];
  notices: string[];
  spa: boolean;
  credential: Credential;
}

function spaFiles(provider: SiteProvider, files: SiteFile[], spa: boolean) {
  if (!spa) return files;
  if (provider === 'netlify') return withGenerated(files, '_redirects', '/* /index.html 200\n');
  if (provider === 'vercel') return withGenerated(files, 'vercel.json', vercelSpaConfig);
  return files;
}

function toolFailure(error: unknown) {
  return error instanceof ToolError
    ? new DeployError({
        provider: null,
        stage: 'prepare',
        status: null,
        code: error.code,
        message: error.message,
        retryable: false,
      })
    : error;
}

export async function prepareDeploy(
  input: { path: string; projectName: string; provider?: string; siteId?: string; spa?: boolean },
  roots: string[],
  signal: AbortSignal,
  progress: (stage: string) => void,
): Promise<PreparedDeploy> {
  const parsed = inputSchema.safeParse(input);
  if (!parsed.success)
    throw localFailure('validate', parsed.error.issues.map((issue) => issue.message).join('；'));
  const existing = parsed.data.siteId ? getSite(parsed.data.siteId) : null;
  if (existing && parsed.data.provider && parsed.data.provider !== existing.provider)
    throw localFailure(
      'validate',
      `站点 ${existing.name} 登记在 ${providerNames[existing.provider]}，更新时不能换平台。要发布到其他平台请新建站点。`,
    );
  const provider = existing?.provider ?? resolveProvider(parsed.data.provider);
  const credential = credentialFor(provider);
  const name = existing?.name ?? parsed.data.projectName;
  progress('校验目录');
  const bundle = await collectSite(parsed.data.path, roots);
  const spa = parsed.data.spa ?? false;
  const files = spaFiles(provider, bundle.files, spa);
  const notices = preflight(provider, { files, totalBytes: bundle.totalBytes });
  if (provider === 'vercel')
    notices.push('Vercel Hobby 方案仅限个人或非商业用途（服务条款第 4 节）。');
  if (provider !== 'edgeone' && provider !== 'edgeone-china')
    notices.push(
      `${providerNames[provider]} 的默认域名在中国大陆可能无法直连，可在平台绑定自定义域名。`,
    );
  progress('扫描敏感内容');
  const findings = await scanFiles(bundle.files);
  if (!existing && (await adapterFor(provider).exists(credential as never, name, signal)))
    throw localFailure(
      'validate',
      `${providerNames[provider]} 账号里已有名为 ${name} 的项目，它没有登记为本机发布的网站。为避免覆盖，请换一个 projectName；如果要更新本机登记的网站，请传 siteId。`,
      provider,
    );
  return { provider, name, existing, bundle, files, findings, notices, spa, credential };
}

export function confirmationFields(prepared: PreparedDeploy) {
  const { provider, name, existing, bundle, files, findings, notices } = prepared;
  return [
    { label: '平台', value: providerNames[provider] },
    {
      label: '操作',
      value: existing
        ? `覆盖已登记的站点 ${name}（${existing.customDomain ? `https://${existing.customDomain}` : existing.url}）`
        : `新建站点 ${name}`,
    },
    { label: '目录', value: bundle.root },
    { label: '文件数', value: String(files.length) },
    { label: '总大小', value: formatBytes(files.reduce((sum, file) => sum + file.size, 0)) },
    ...(prepared.spa ? [{ label: '单页应用', value: '未知路径返回 index.html' }] : []),
    ...(bundle.ignored.length
      ? [{ label: '已忽略', value: bundle.ignored.slice(0, 20).join('、') }]
      : []),
    ...(bundle.skippedLinks.length
      ? [{ label: '跳过的符号链接', value: bundle.skippedLinks.slice(0, 20).join('、') }]
      : []),
    ...(findings.length
      ? [
          {
            label: '疑似敏感内容',
            value: findings
              .slice(0, 20)
              .map((finding) => `${finding.path}（${finding.rule}）`)
              .join('、'),
          },
        ]
      : []),
    { label: '公开范围', value: '发布后任何人都能通过网址访问这些文件。' },
    ...notices.map((notice) => ({ label: '提示', value: notice })),
  ];
}

export async function runDeploy(
  prepared: PreparedDeploy,
  context: {
    sessionId: string | null;
    projectId: string | null;
    signal: AbortSignal;
    progress(stage: string): void;
  },
) {
  const signal = AbortSignal.any([context.signal, AbortSignal.timeout(RUN_TIMEOUT_MS)]);
  const { provider, existing } = prepared;
  context.progress(`发布到 ${providerNames[provider]}`);
  const result = await adapterFor(provider).deploy(
    prepared.credential as never,
    {
      name: prepared.name,
      files: prepared.files,
      spa: prepared.spa,
      projectRef: existing?.projectRef ?? null,
    },
    { signal, progress: context.progress },
  );
  const site = recordDeployment({
    ...(existing && { siteId: existing.id }),
    provider,
    name: result.name,
    projectRef: result.projectRef,
    url: result.url,
    customDomain: result.customDomain,
    workspaceDir: prepared.bundle.root,
    projectId: existing && !context.sessionId ? existing.projectId : context.projectId,
    sessionId: existing && !context.sessionId ? existing.sessionId : context.sessionId,
    state: {
      status: 'ready',
      deployId: result.deployId,
      fileCount: prepared.files.length,
      totalBytes: prepared.files.reduce((sum, file) => sum + file.size, 0),
      ignored: prepared.bundle.ignored,
      findings: prepared.findings,
      spa: prepared.spa,
      deployedAt: new Date().toISOString(),
    },
  });
  context.progress('已发布');
  return { site, previewUrl: result.previewUrl };
}

export const siteDeployer: SiteDeployer = {
  async prepare(
    input: SiteDeployInput,
    context: SiteDeployContext,
  ): Promise<{ plan: SiteDeployPlan } | { outcome: SiteDeployOutcome }> {
    let prepared: PreparedDeploy;
    try {
      prepared = await prepareDeploy(input, context.roots, context.signal, context.progress);
    } catch (error) {
      return { outcome: failureOutcome(toolFailure(error), null, 'prepare') };
    }
    const plan: SiteDeployPlan = {
      fields: confirmationFields(prepared),
      findings: prepared.findings,
      async run(runContext) {
        try {
          const { site, previewUrl } = await runDeploy(prepared, runContext);
          return {
            ok: true,
            siteId: site.id,
            provider: site.provider,
            name: site.name,
            url: site.url,
            customDomain: site.customDomain ? `https://${site.customDomain}` : null,
            ...(previewUrl && { previewUrl }),
            mode: prepared.existing ? 'updated' : 'created',
            fileCount: site.lastState.fileCount,
            totalBytes: site.lastState.totalBytes,
            ignored: prepared.bundle.ignored,
            skippedSymlinks: prepared.bundle.skippedLinks,
            sensitiveFindings: prepared.findings,
          };
        } catch (error) {
          runContext.signal.throwIfAborted();
          return failureOutcome(
            error instanceof DeployError ? error : toolFailure(error),
            prepared.provider,
            'deploy',
          );
        }
      },
    };
    return { plan };
  },
};
