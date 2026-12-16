import { createHash } from 'node:crypto';
import { hostPorts } from '../../../../core/ports';
import { probe } from '../access';
import type { Credential } from '../credentials';
import { DeployError, localFailure } from '../errors';
import { json, send, wait, type Endpoint, type ErrorReader } from '../http';
import { fileContent, type SiteFile } from '../site-files';
import { pool, type Adapter } from './types';

type Netlify = Credential<'netlify'>;

const base = 'https://api.netlify.com/api/v1';

export const readNetlifyError: ErrorReader = (body, text) => {
  const value = body as { code?: number | string; message?: string; error?: string } | null;
  return {
    code: value?.code !== undefined ? String(value.code) : null,
    message: value?.message ?? value?.error ?? text,
  };
};

const headers = (credential: Netlify, extra: Record<string, string> = {}) => ({
  Authorization: `Bearer ${credential.token}`,
  'User-Agent': 'Delion Bot',
  ...extra,
});

const endpoint = (stage: string, signal?: AbortSignal): Endpoint => ({
  provider: 'netlify',
  stage,
  signal,
});

interface Site {
  id: string;
  name: string;
  ssl_url?: string;
  url?: string;
  custom_domain?: string | null;
}

interface Deploy {
  id: string;
  state: string;
  required?: string[];
  error_message?: string | null;
}

const minute = 60_000;
const day = 24 * 60 * minute;
const throttleKey = 'site-deploy:netlify-deploys';

function savedDeploys(): unknown {
  const row = hostPorts()
    .database()
    .prepare('SELECT value FROM workspace_settings WHERE key=?')
    .get(throttleKey) as { value: string } | undefined;
  try {
    return row ? JSON.parse(row.value) : [];
  } catch {
    return [];
  }
}

function recentDeploys(now: number): number[] {
  const saved = savedDeploys();
  return (Array.isArray(saved) ? saved : []).filter(
    (time): time is number => typeof time === 'number' && time > now - day && time <= now + day,
  );
}

export function reserveNetlifyDeploy(now = Date.now()) {
  const recent = recentDeploys(now);
  const lastMinute = recent.filter((time) => time > now - minute).length;
  if (lastMinute >= 3 || recent.length >= 100)
    throw new DeployError({
      provider: 'netlify',
      stage: 'rate-limit',
      status: null,
      code: 'LOCAL_RATE_LIMIT',
      message:
        lastMinute >= 3
          ? 'Netlify 限制每分钟最多 3 次部署，请稍后再试。'
          : 'Netlify 限制每天最多 100 次部署，本机 24 小时内的次数已用完。',
      retryable: true,
    });
  hostPorts()
    .database()
    .prepare('INSERT OR REPLACE INTO workspace_settings VALUES (?, ?)')
    .run(throttleKey, JSON.stringify([...recent, now]));
}

export function resetNetlifyRateLimit() {
  hostPorts().database().prepare('DELETE FROM workspace_settings WHERE key=?').run(throttleKey);
}

const encodePath = (path: string) => path.split('/').map(encodeURIComponent).join('/');

async function reachable(domain: string | null | undefined, signal: AbortSignal) {
  if (!domain) return null;
  const seen = await probe(`https://${domain}/`, signal, { attempts: 1 });
  return seen.kind === 'unchecked' ? null : domain;
}

export const netlify: Adapter<Netlify> = {
  async verify(credential, signal) {
    await json(
      endpoint('verify', signal),
      `${base}/user`,
      { headers: headers(credential) },
      readNetlifyError,
    );
  },

  async exists(credential, name, signal) {
    const query = new URLSearchParams({ name, filter: 'all', per_page: '100' });
    const sites = await json<Site[]>(
      endpoint('lookup', signal),
      `${base}/sites?${query.toString()}`,
      { headers: headers(credential) },
      readNetlifyError,
    );
    return (sites ?? []).some((site) => site.name === name);
  },

  async deploy(credential, request, context) {
    const { signal } = context;
    const pollMs = context.pollMs ?? 2_000;
    reserveNetlifyDeploy();
    const site = request.projectRef
      ? await json<Site>(
          endpoint('lookup', signal),
          `${base}/sites/${encodeURIComponent(request.projectRef)}`,
          { headers: headers(credential) },
          readNetlifyError,
        )
      : await json<Site>(
          endpoint('create', signal),
          `${base}/sites`,
          {
            method: 'POST',
            headers: headers(credential, { 'Content-Type': 'application/json' }),
            body: JSON.stringify({ name: request.name }),
          },
          readNetlifyError,
        );
    const digests: Record<string, string> = {};
    const bySha = new Map<string, SiteFile>();
    for (const file of request.files) {
      const sha = createHash('sha1')
        .update(await fileContent(file))
        .digest('hex');
      digests[`/${file.path}`] = sha;
      if (!bySha.has(sha)) bySha.set(sha, file);
    }
    let deploy = await json<Deploy>(
      endpoint('deploy', signal),
      `${base}/sites/${encodeURIComponent(site.id)}/deploys`,
      {
        method: 'POST',
        headers: headers(credential, { 'Content-Type': 'application/json' }),
        body: JSON.stringify({ files: digests, async: true }),
      },
      readNetlifyError,
    );
    const poll = async () =>
      json<Deploy>(
        endpoint('poll', signal),
        `${base}/deploys/${encodeURIComponent(deploy.id)}`,
        { headers: headers(credential) },
        readNetlifyError,
      );
    const failed = (current: Deploy) =>
      new DeployError({
        provider: 'netlify',
        stage: 'deploy',
        status: null,
        code: current.state,
        message: current.error_message ?? `Netlify deploy state: ${current.state}`,
        retryable: false,
      });
    while (deploy.state === 'preparing' || deploy.state === 'new' || deploy.state === 'enqueued') {
      await wait(pollMs, signal);
      deploy = await poll();
    }
    if (deploy.state === 'error') throw failed(deploy);
    const required = deploy.required ?? [];
    let done = 0;
    await pool(required, 6, async (sha) => {
      const file = bySha.get(sha);
      if (!file)
        throw localFailure('upload', `Netlify 要求的文件摘要 ${sha} 不在清单里。`, 'netlify');
      await send(
        { ...endpoint('upload', signal), timeoutMs: 300_000 },
        `${base}/deploys/${encodeURIComponent(deploy.id)}/files/${encodePath(file.path)}`,
        {
          method: 'PUT',
          headers: headers(credential, { 'Content-Type': 'application/octet-stream' }),
          body: new Uint8Array(await fileContent(file)),
        },
        readNetlifyError,
      );
      context.progress(`上传文件 ${++done}/${required.length}`);
    });
    context.progress('等待平台发布');
    deploy = await poll();
    while (deploy.state !== 'ready') {
      if (deploy.state === 'error') throw failed(deploy);
      await wait(pollMs, signal);
      deploy = await poll();
    }
    const latest = await json<Site>(
      endpoint('lookup', signal),
      `${base}/sites/${encodeURIComponent(site.id)}`,
      { headers: headers(credential) },
      readNetlifyError,
    ).catch(() => site);
    return {
      projectRef: site.id,
      name: latest.name ?? request.name,
      url: `https://${latest.name ?? site.name}.netlify.app`,
      customDomain: await reachable(latest.custom_domain, signal),
      deployId: deploy.id,
    };
  },

  async remove(credential, projectRef, signal) {
    try {
      await send(
        endpoint('remove', signal),
        `${base}/sites/${encodeURIComponent(projectRef)}`,
        { method: 'DELETE', headers: headers(credential) },
        readNetlifyError,
      );
      return 'removed';
    } catch (error) {
      if (error instanceof DeployError && error.failure.status === 404) return 'missing';
      throw error;
    }
  },
};

export { base as netlifyBase, endpoint as netlifyEndpoint, headers as netlifyHeaders };
