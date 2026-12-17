import { providerNames, type SiteProvider } from '../contract';

export interface DeployFailure {
  provider: SiteProvider | null;
  stage: string;
  status: number | null;
  code: string | null;
  message: string;
  retryable: boolean;
}

export class DeployError extends Error {
  constructor(readonly failure: DeployFailure) {
    super(failure.message);
    this.name = 'DeployError';
  }
}

export const retryableStatus = new Set([408, 429, 500, 502, 503, 504]);

const retryableCodes = new Set([
  'EAI_AGAIN',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ENETDOWN',
  'ENETUNREACH',
  'ENOTFOUND',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

function causeCode(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; current && depth < 4; depth++) {
    const code = (current as { code?: unknown }).code;
    if (typeof code === 'string') return code;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

const networkReasons: [RegExp, string][] = [
  [/ERR_INVALID_ARGUMENT/, '请求没能从这台电脑发出去'],
  [/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED|ENOTFOUND|EAI_AGAIN/, '域名还解析不到地址'],
  [/ERR_INTERNET_DISCONNECTED|ERR_NETWORK_CHANGED|ENETDOWN|ENETUNREACH/, '这台电脑现在连不上网'],
  [/ERR_PROXY|ERR_TUNNEL_CONNECTION_FAILED/, '连不上这台电脑设置的代理'],
  [/ERR_CONNECTION_REFUSED|ECONNREFUSED/, '对方拒绝了连接'],
  [/ERR_CONNECTION_(RESET|CLOSED|ABORTED)|ERR_EMPTY_RESPONSE|ECONNRESET/, '连接被对方断开'],
  [/TIMED_OUT|ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT/, '连接超时'],
  [/ERR_CERT_COMMON_NAME_INVALID/, 'https 证书上的域名对不上，多半还在用平台的共享证书'],
  [/ERR_CERT_/, 'https 证书无效'],
  [/ERR_SSL_|ERR_BAD_SSL|VERSION_OR_CIPHER_MISMATCH/, 'https 连接没建立起来，多半还没有证书'],
];

export function plainNetwork(message: string): string {
  const code = message.match(/net::ERR_[A-Z_]+|\bE[A-Z]{3,}\b/)?.[0];
  const known = networkReasons.find(([pattern]) => pattern.test(message))?.[1];
  if (known) return `${known}，${code ?? message.slice(0, 80)}`;
  return message.slice(0, 120) || '网络错误';
}

export const unsent = (failure: DeployFailure) =>
  failure.status === null && /ERR_INVALID_ARGUMENT/.test(failure.message);

export function networkFailure(
  provider: SiteProvider | null,
  stage: string,
  error: unknown,
): DeployError {
  if (error instanceof DeployError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = causeCode(error);
  const name = error instanceof Error ? error.name : '';
  const retryable =
    name === 'TimeoutError' ||
    (code !== null && retryableCodes.has(code)) ||
    message === 'fetch failed' ||
    (message.startsWith('net::ERR_') && !/^net::ERR_(CERT|SSL|INVALID_ARGUMENT)/.test(message));
  return new DeployError({ provider, stage, status: null, code, message, retryable });
}

export function platformFailure(
  provider: SiteProvider,
  stage: string,
  status: number,
  code: string | null,
  message: string,
): DeployError {
  return new DeployError({
    provider,
    stage,
    status,
    code,
    message,
    retryable: retryableStatus.has(status),
  });
}

export function localFailure(stage: string, message: string, provider: SiteProvider | null = null) {
  return new DeployError({ provider, stage, status: null, code: null, message, retryable: false });
}

export function failureOutcome(error: unknown, provider: SiteProvider | null, stage: string) {
  const failure =
    error instanceof DeployError ? error.failure : networkFailure(provider, stage, error).failure;
  return { ok: false as const, error: failure };
}

const tokenRejected = new Set([400, 401, 403]);

export function plainCredentialRefusal(
  failure: DeployFailure,
  provider: SiteProvider,
  lookup = false,
): string | null {
  if (failure.status === null) return null;
  const name = providerNames[provider];
  const original = failure.message ? `（${name} 原文：${failure.message}）` : '';
  const codes = failure.code?.split(',') ?? [];
  if (provider === 'cloudflare' && codes.some((code) => code === '7000' || code === '7003'))
    return `Cloudflare 找不到这个 Account ID，或这个 Token 没有这个帐户的权限，请核对 Account ID。${original}`;
  if (!tokenRejected.has(failure.status)) return null;
  if (lookup) return 'Token 无效，或没有「帐户设置 · 读取」权限';
  return `${name} 不接受这个 Token：可能没复制完整、已过期、已删除，或缺少上面列出的权限。${original}`;
}
