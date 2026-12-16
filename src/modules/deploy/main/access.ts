import { hostPorts } from '../../../core/ports';
import type { SiteAccess, SiteProvider } from '../contract';
import { deadline, wait } from './http';

/** What an adapter already knows from the platform's own settings, before anyone opens the URL. */
export type AccessHint = Omit<SiteAccess, 'checkedAt'>;

export interface Probe {
  kind: 'public' | 'restricted' | 'unchecked';
  status: number | null;
  detail: string;
}

const loginHosts = /(^|\.)(vercel\.com|netlify\.com|cloudflareaccess\.com)$/i;
const loginPath = /\/(sso-api|login|signin|sign-in|oauth|auth)\b/i;
const MAX_HOPS = 5;

function reason(error: unknown) {
  if (error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError'))
    return '超时';
  const message = error instanceof Error ? error.message : String(error);
  // Electron's net.fetch gives up on a manual redirect instead of returning the 3xx.
  if (/redirect/i.test(message)) return '网址会跳转到别处，没法确认跳到哪里';
  return message.slice(0, 120) || '网络错误';
}

async function once(url: string, signal: AbortSignal): Promise<Probe & { retry: boolean }> {
  let current = new URL(url);
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    let response: Response;
    try {
      response = await hostPorts().network.fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        cache: 'no-store',
        headers: { Accept: 'text/html,*/*' },
        signal: deadline(signal, 15_000),
      });
    } catch (error) {
      signal.throwIfAborted();
      return { kind: 'unchecked', status: null, detail: reason(error), retry: false };
    }
    void response.body?.cancel().catch(() => {});
    const { status } = response;
    if (status >= 300 && status < 400) {
      const location = response.headers.get('location');
      if (!location)
        return { kind: 'unchecked', status, detail: `返回 ${status} 但没有跳转地址`, retry: false };
      const next = new URL(location, current);
      if (
        loginHosts.test(next.hostname) ||
        (next.host !== current.host && loginPath.test(next.pathname))
      )
        return { kind: 'restricted', status, detail: `跳转到 ${next.host} 登录`, retry: false };
      current = next;
      continue;
    }
    if (status === 0 || response.type === 'opaqueredirect')
      return { kind: 'unchecked', status: null, detail: '读不到跳转去向', retry: false };
    if (status >= 200 && status < 300)
      return { kind: 'public', status, detail: `返回 ${status}`, retry: false };
    if (status === 401 || status === 403)
      return { kind: 'restricted', status, detail: `返回 ${status}`, retry: false };
    return {
      kind: 'unchecked',
      status,
      detail: `返回 ${status}`,
      retry: status === 404 || status === 429 || status >= 500,
    };
  }
  return { kind: 'unchecked', status: null, detail: '跳转次数太多', retry: false };
}

/**
 * Opens the URL the way a visitor would: no cookies, no token. A fresh deployment can answer
 * 404 or 5xx for a few seconds, so those are retried a couple of times.
 */
export async function probe(
  url: string,
  signal: AbortSignal,
  { attempts = 3, waitMs = 3_000 }: { attempts?: number; waitMs?: number } = {},
): Promise<Probe> {
  try {
    new URL(url);
  } catch {
    return { kind: 'unchecked', status: null, detail: '网址无效' };
  }
  let last: Probe & { retry: boolean } = {
    kind: 'unchecked',
    status: null,
    detail: '没有检查',
    retry: false,
  };
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt > 0) await wait(waitMs, signal);
    last = await once(url, signal);
    if (!last.retry) break;
  }
  const { retry: _retry, ...result } = last;
  return result;
}

function restrictedNote(provider: SiteProvider, seen: Probe) {
  switch (provider) {
    case 'netlify':
      return `未登录打开这个网址${seen.detail}，访客打不开。通常是因为 Netlify 项目的可见性是私有（2026 年 7 月 28 日以后新建的团队默认如此）。要公开，在 Netlify 项目的 Project configuration › General › Visitor access 把 Project visibility 改成公开。`;
    case 'vercel':
      return `未登录打开这个网址${seen.detail}，访客打不开。Vercel 项目的部署保护（Deployment Protection）挡住了它，可在项目的 Settings › Deployment Protection 调整。`;
    case 'cloudflare':
      return `未登录打开这个网址${seen.detail}，访客打不开，可能开启了 Cloudflare Access。`;
    default:
      return `未登录打开这个网址${seen.detail}，访客打不开。EdgeOne 对部分网络只允许用预览链接或已绑定的自定义域名访问。`;
  }
}

/** Decides who can open the saved URL: the platform's settings first, then a real anonymous visit. */
export async function siteAccessAfterDeploy(
  provider: SiteProvider,
  url: string,
  hint: AccessHint | undefined,
  signal: AbortSignal,
  waitMs?: number,
): Promise<SiteAccess> {
  const checkedAt = new Date().toISOString();
  if (hint && hint.kind !== 'public') return { ...hint, checkedAt };
  if (!url) return { kind: 'unchecked', note: '平台没有返回网址。', checked: false, checkedAt };
  const seen = await probe(url, signal, { waitMs });
  if (seen.kind === 'public')
    return {
      kind: 'public',
      note: '已用未登录的方式打开过这个网址，任何人都能访问。',
      checked: true,
      checkedAt,
    };
  if (seen.kind === 'restricted')
    return { kind: 'restricted', note: restrictedNote(provider, seen), checked: true, checkedAt };
  if (hint)
    return {
      kind: 'public',
      note: `${hint.note}这台电脑没能打开它确认（${seen.detail}）。`,
      checked: false,
      checkedAt,
    };
  return {
    kind: 'unchecked',
    note: `这台电脑没能打开这个网址（${seen.detail}），无法确认访客能否打开。`,
    checked: false,
    checkedAt,
  };
}
