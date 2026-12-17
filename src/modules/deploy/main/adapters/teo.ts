import type { EdgeOneProvider } from '../../contract';
import { DeployError } from '../errors';
import { json, type ErrorReader } from '../http';
import { tc3Authorization, tc3ContentType } from './tc3-sign';

export const teoHosts: Record<EdgeOneProvider, string> = {
  'edgeone-china': 'teo.tencentcloudapi.com',
  edgeone: 'teo.intl.tencentcloudapi.com',
};

export interface TeoKey {
  secretId: string;
  secretKey: string;
}

interface Envelope<T> {
  Response?: T & { Error?: { Code?: string; Message?: string }; RequestId?: string };
}

const readTeoError: ErrorReader = (body, text) => {
  const error = (body as Envelope<unknown> | null)?.Response?.Error;
  return { code: error?.Code ?? null, message: error?.Message ?? text };
};

export async function teoCall<T>(
  provider: EdgeOneProvider,
  key: TeoKey,
  stage: string,
  action: string,
  params: object,
  signal?: AbortSignal,
  now = () => Date.now(),
): Promise<T> {
  const host = teoHosts[provider];
  const payload = JSON.stringify(params);
  const timestamp = Math.floor(now() / 1000);
  const envelope = await json<Envelope<T>>(
    { provider, stage, signal },
    `https://${host}`,
    {
      method: 'POST',
      headers: {
        Authorization: tc3Authorization({
          host,
          service: 'teo',
          action,
          payload,
          timestamp,
          secretId: key.secretId,
          secretKey: key.secretKey,
        }),
        'Content-Type': tc3ContentType,
        Host: host,
        'X-TC-Action': action,
        'X-TC-Timestamp': String(timestamp),
        'X-TC-Version': '2022-09-01',
        'X-TC-Language': 'zh-CN',
      },
      body: payload,
    },
    readTeoError,
  );
  const error = envelope?.Response?.Error;
  if (error)
    throw new DeployError({
      provider,
      stage,
      status: 200,
      code: error.Code ?? null,
      message: error.Message || `Tencent Cloud ${action} failed`,
      retryable: /^(InternalError|RequestLimitExceeded|ResourceUnavailable)/.test(error.Code ?? ''),
    });
  return (envelope?.Response ?? {}) as T;
}

export const teoKeyRejected = (code: string | null) =>
  /^AuthFailure\.(SecretIdNotFound|SignatureFailure|InvalidSecretId|InvalidAuthorization|SignatureExpire|TokenFailure)/.test(
    code ?? '',
  ) || code === 'AuthFailure';

export const teoUnauthorized = (code: string | null) =>
  /Unauthorized|CamNoAuth|NoPermission/i.test(code ?? '');
