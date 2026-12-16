import { createHash } from 'node:crypto';
import type { AccessHint } from '../access';
import type { Credential } from '../credentials';
import { DeployError } from '../errors';
import { json, send, wait, type Endpoint, type ErrorReader } from '../http';
import { fileContent } from '../site-files';
import { pool, type Adapter } from './types';

type Vercel = Credential<'vercel'>;

const base = 'https://api.vercel.com';

export const readVercelError: ErrorReader = (body, text) => {
  const error = (body as { error?: { code?: string; message?: string } } | null)?.error;
  return { code: error?.code ?? null, message: error?.message ?? text };
};

const endpoint = (stage: string, signal?: AbortSignal): Endpoint => ({
  provider: 'vercel',
  stage,
  signal,
});

const url = (credential: Vercel, path: string) =>
  `${base}${path}${credential.teamId ? `${path.includes('?') ? '&' : '?'}teamId=${encodeURIComponent(credential.teamId)}` : ''}`;

const auth = (credential: Vercel, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${credential.token}`,
  ...extra,
});

interface Deployment {
  id: string;
  url: string;
  readyState: string;
  projectId?: string;
  alias?: string[];
  aliasAssigned?: boolean | number | null;
  errorCode?: string;
  errorMessage?: string;
}

interface ProjectDomain {
  name: string;
  verified?: boolean;
  redirect?: string | null;
  gitBranch?: string | null;
  customEnvironmentId?: string | null;
}

interface Protection {
  deploymentType?: string;
}

interface ProjectSettings {
  ssoProtection?: Protection | null;
  passwordProtection?: Protection | null;
  trustedIps?: Protection | null;
}

const ownDomain = (name: string) => name.endsWith('.vercel.app');

/** The domains visitors use for production, as Vercel lists them for the project. */
async function productionDomains(
  credential: Vercel,
  projectRef: string,
  signal: AbortSignal,
  pollMs: number,
) {
  for (let attempt = 0; ; attempt++) {
    const result = await json<{ domains?: ProjectDomain[] }>(
      endpoint('domains', signal),
      url(
        credential,
        `/v9/projects/${encodeURIComponent(projectRef)}/domains?production=true&redirects=false`,
      ),
      { headers: auth(credential) },
      readVercelError,
    );
    const domains = (result?.domains ?? []).filter(
      (domain) =>
        domain.verified !== false &&
        !domain.redirect &&
        !domain.gitBranch &&
        !domain.customEnvironmentId,
    );
    if (domains.length || attempt >= 2) return domains;
    await wait(pollMs, signal);
  }
}

/**
 * Standard Protection leaves production domains public. Only protection that covers all
 * deployments (or Trusted IPs on production) keeps visitors out of the production domain.
 * https://vercel.com/docs/deployment-protection
 */
function accessHint(project: ProjectSettings | null): AccessHint | undefined {
  if (!project) return undefined;
  const covers = (protection?: Protection | null, also: string[] = []) =>
    !!protection && ['all', ...also].includes(protection.deploymentType ?? '');
  if (covers(project.ssoProtection) || covers(project.passwordProtection))
    return {
      kind: 'restricted',
      checked: false,
      note: 'Vercel 项目的部署保护覆盖了全部部署（All Deployments），正式地址也要登录 Vercel 或输入密码才能打开。要公开，在项目的 Settings › Deployment Protection 改成 Standard Protection。',
    };
  if (covers(project.trustedIps, ['production']))
    return {
      kind: 'restricted',
      checked: false,
      note: 'Vercel 项目开了 Trusted IPs，只有指定 IP 能打开正式地址。',
    };
  return { kind: 'public', checked: false, note: '按 Vercel 项目设置，正式地址不需要登录。' };
}

export const vercelSpaConfig = JSON.stringify({
  rewrites: [{ source: '/(.*)', destination: '/index.html' }],
});

export const vercel: Adapter<Vercel> = {
  async verify(credential, signal) {
    await json(
      endpoint('verify', signal),
      url(credential, '/v2/user'),
      { headers: auth(credential) },
      readVercelError,
    );
  },

  async exists(credential, name, signal) {
    try {
      await json(
        endpoint('lookup', signal),
        url(credential, `/v9/projects/${encodeURIComponent(name)}`),
        { headers: auth(credential) },
        readVercelError,
      );
      return true;
    } catch (error) {
      if (error instanceof DeployError && error.failure.status === 404) return false;
      throw error;
    }
  },

  async deploy(credential, request, context) {
    const { signal } = context;
    const pollMs = context.pollMs ?? 3_000;
    const entries = await Promise.all(
      request.files.map(async (file) => {
        const content = await fileContent(file);
        return { file, content, sha: createHash('sha1').update(content).digest('hex') };
      }),
    );
    const unique = [...new Map(entries.map((entry) => [entry.sha, entry])).values()];
    let done = 0;
    await pool(unique, 6, async ({ content, sha }) => {
      await send(
        { ...endpoint('upload', signal), timeoutMs: 300_000 },
        url(credential, '/v2/files'),
        {
          method: 'POST',
          headers: auth(credential, {
            'Content-Type': 'application/octet-stream',
            'x-vercel-digest': sha,
          }),
          body: new Uint8Array(content),
        },
        readVercelError,
      );
      context.progress(`上传文件 ${++done}/${unique.length}`);
    });
    let deployment = await json<Deployment>(
      endpoint('deploy', signal),
      url(credential, '/v13/deployments'),
      {
        method: 'POST',
        headers: auth(credential, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          name: request.name,
          ...(request.projectRef && { project: request.projectRef }),
          target: 'production',
          files: entries.map(({ file, sha }) => ({ file: file.path, sha, size: file.size })),
          projectSettings: {
            framework: null,
            buildCommand: null,
            outputDirectory: null,
            installCommand: null,
            devCommand: null,
          },
        }),
      },
      readVercelError,
    );
    context.progress('等待平台发布');
    while (!['READY', 'ERROR', 'CANCELED'].includes(deployment.readyState)) {
      await wait(pollMs, signal);
      deployment = await json<Deployment>(
        endpoint('poll', signal),
        url(credential, `/v13/deployments/${encodeURIComponent(deployment.id)}`),
        { headers: auth(credential) },
        readVercelError,
      );
    }
    if (deployment.readyState !== 'READY')
      throw new DeployError({
        provider: 'vercel',
        stage: 'deploy',
        status: null,
        code: deployment.errorCode ?? deployment.readyState,
        message: deployment.errorMessage ?? `Vercel readyState: ${deployment.readyState}`,
        retryable: false,
      });
    for (let tries = 0; deployment.aliasAssigned === false && tries < 10; tries++) {
      await wait(pollMs, signal);
      deployment = await json<Deployment>(
        endpoint('poll', signal),
        url(credential, `/v13/deployments/${encodeURIComponent(deployment.id)}`),
        { headers: auth(credential) },
        readVercelError,
      );
    }
    const projectRef = deployment.projectId ?? request.projectRef ?? request.name;
    // The per-deployment address (<project>-<hash|scope>.vercel.app) is behind Standard
    // Protection by default, so the saved address is the project's production domain.
    const [domains, project] = await Promise.all([
      productionDomains(credential, projectRef, signal, pollMs).catch(() => []),
      json<ProjectSettings>(
        endpoint('lookup', signal),
        url(credential, `/v9/projects/${encodeURIComponent(projectRef)}`),
        { headers: auth(credential) },
        readVercelError,
      ).catch(() => null),
    ]);
    const names = domains.map((domain) => domain.name);
    const aliases = deployment.alias ?? [];
    const pick = (list: string[]) =>
      list.find((name) => name === `${request.name}.vercel.app`) ??
      list.filter(ownDomain).toSorted((a, b) => a.length - b.length)[0];
    const own = pick(names) ?? pick(aliases);
    const custom =
      names.find((name) => !ownDomain(name)) ?? aliases.find((alias) => !ownDomain(alias));
    const access = accessHint(project);
    return {
      projectRef,
      name: request.name,
      url: `https://${own ?? deployment.url}`,
      customDomain: custom ?? null,
      deployId: deployment.id,
      deploymentUrl: `https://${deployment.url}`,
      ...(access && { access }),
    };
  },

  async remove(credential, projectRef, signal) {
    try {
      await send(
        endpoint('remove', signal),
        url(credential, `/v9/projects/${encodeURIComponent(projectRef)}`),
        { method: 'DELETE', headers: auth(credential) },
        readVercelError,
      );
      return 'removed';
    } catch (error) {
      if (error instanceof DeployError && error.failure.status === 404) return 'missing';
      throw error;
    }
  },
};
