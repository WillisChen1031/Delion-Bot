import { createHash, createHmac } from 'node:crypto';

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

const hmac = (key: string | Buffer, value: string) =>
  createHmac('sha256', key).update(value).digest();

export interface Tc3Input {
  host: string;
  service: string;
  action: string;
  payload: string;
  timestamp: number;
}

export const tc3ContentType = 'application/json; charset=utf-8';

export function tc3SigningParts({ host, service, action, payload, timestamp }: Tc3Input) {
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const signedHeaders = 'content-type;host;x-tc-action';
  const canonicalRequest = [
    'POST',
    '/',
    '',
    `content-type:${tc3ContentType}`,
    `host:${host}`,
    `x-tc-action:${action.toLowerCase()}`,
    '',
    signedHeaders,
    sha256(payload),
  ].join('\n');
  const scope = `${date}/${service}/tc3_request`;
  return {
    date,
    scope,
    signedHeaders,
    canonicalRequest,
    stringToSign: `TC3-HMAC-SHA256\n${timestamp}\n${scope}\n${sha256(canonicalRequest)}`,
  };
}

export function tc3Authorization(input: Tc3Input & { secretId: string; secretKey: string }) {
  const parts = tc3SigningParts(input);
  const signing = hmac(
    hmac(hmac(`TC3${input.secretKey}`, parts.date), input.service),
    'tc3_request',
  );
  const signature = createHmac('sha256', signing).update(parts.stringToSign).digest('hex');
  return `TC3-HMAC-SHA256 Credential=${input.secretId}/${parts.scope}, SignedHeaders=${parts.signedHeaders}, Signature=${signature}`;
}
