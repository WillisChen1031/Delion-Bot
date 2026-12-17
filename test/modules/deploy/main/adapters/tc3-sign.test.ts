import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  tc3Authorization,
  tc3SigningParts,
} from '../../../../../src/modules/deploy/main/adapters/tc3-sign';

const example = {
  host: 'cvm.tencentcloudapi.com',
  service: 'cvm',
  action: 'DescribeInstances',
  payload:
    '{"Limit": 1, "Filters": [{"Values": ["\\u672a\\u547d\\u540d"], "Name": "instance-name"}]}',
  timestamp: 1551113065,
};

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe('TC3-HMAC-SHA256', () => {
  it('builds the canonical request and string to sign of Tencent Cloud’s documented example', () => {
    const parts = tc3SigningParts(example);
    expect(parts.date).toBe('2019-02-25');
    expect(parts.scope).toBe('2019-02-25/cvm/tc3_request');
    expect(sha256(example.payload)).toBe(
      '35e9c5b0e3ae67532d3c9f17ead6c90222632e5b1ff7f6e89887f1398934f064',
    );
    expect(sha256(parts.canonicalRequest)).toBe(
      '7019a55be8395899b900fb5564e4200d984910f34794a27cb3fb7d10ff6a1e84',
    );
    const documentedSigningKey = Buffer.from(
      'b596b923aad85185e2d1f6659d2a062e0a86731226e021e61bfe06f7ed05f5af',
      'hex',
    );
    expect(
      createHmac('sha256', documentedSigningKey).update(parts.stringToSign).digest('hex'),
    ).toBe('10b1a37a7301a02ca19a647ad722d5e43b4b3cff309d421d85b46093f6ab6c4f');
  });

  it('puts the SecretId and scope in the header and never the SecretKey', () => {
    const header = tc3Authorization({
      ...example,
      secretId: 'fake-secret-id',
      secretKey: 'fake-secret-key',
    });
    expect(header).toMatch(
      /^TC3-HMAC-SHA256 Credential=fake-secret-id\/2019-02-25\/cvm\/tc3_request, SignedHeaders=content-type;host;x-tc-action, Signature=[0-9a-f]{64}$/,
    );
    expect(header).not.toContain('fake-secret-key');
  });
});
