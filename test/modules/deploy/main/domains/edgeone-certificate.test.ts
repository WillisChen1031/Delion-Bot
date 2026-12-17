import { beforeEach, describe, expect, it } from 'vitest';
import { certificatePolicy } from '../../../../../src/modules/deploy/contract';
import {
  certify,
  checkCertificateKey,
} from '../../../../../src/modules/deploy/main/domains/edgeone-certificate';
import { fakePlatform, jsonBody, type Call } from '../fake-platform';

const china = 'https://teo.tencentcloudapi.com';
const international = 'https://teo.intl.tencentcloudapi.com';
const key = { secretId: 'fake-secret-id', secretKey: 'fake-secret-key' };
const signal = new AbortController().signal;
let clock = Date.UTC(2026, 11, 17, 13, 0);
const now = () => clock;

const reply = (Response: object) => ({ Response: { RequestId: 'req-1', ...Response } });
const failure = (Code: string, Message = 'refused') => reply({ Error: { Code, Message } });
const hosts = (Mode: string, Status?: string) =>
  reply({
    HostCertificates: [
      {
        Host: 'test2.mine.test',
        Mode,
        HostCertInfo: Status ? { List: [{ Status, CertId: 'eofreecert' }] } : null,
      },
    ],
    TotalCount: 1,
  });

const action = (call: Call) => call.headers['x-tc-action'];

beforeEach(() => {
  clock += 60 * 60_000;
});

describe('certify', () => {
  it('applies for the free certificate once and then reports how far EdgeOne is', async () => {
    const platform = fakePlatform()
      .on('POST', china, reply({ HostCertificates: [], TotalCount: 0 }))
      .on('POST', china, reply({}))
      .on('POST', china, hosts('eofreecert', 'applying'))
      .on('POST', china, hosts('eofreecert', 'deployed'));

    const applied = await certify('edgeone-china', key, 'zone-1', 'test2.mine.test', signal, now);
    expect(applied).toMatch(
      /已经用你的腾讯云 API 密钥给 test2\.mine\.test 申请了 EdgeOne 免费证书（站点 zone-1）/,
    );
    expect(platform.calls.map(action)).toEqual([
      'DescribeHostCertificates',
      'ModifyHostsCertificate',
    ]);
    expect(jsonBody(platform.calls[0]!)).toEqual({
      ZoneId: 'zone-1',
      Filters: [{ Name: 'host', Values: ['test2.mine.test'] }],
      Offset: 0,
      Limit: 10,
    });
    expect(jsonBody(platform.calls[1]!)).toEqual({
      ZoneId: 'zone-1',
      Hosts: ['test2.mine.test'],
      Mode: 'eofreecert',
    });
    const headers = platform.calls[1]!.headers;
    expect(headers.authorization).toMatch(
      /^TC3-HMAC-SHA256 Credential=fake-secret-id\/\d{4}-\d{2}-\d{2}\/teo\/tc3_request, /,
    );
    expect(headers['x-tc-version']).toBe('2022-09-01');
    expect(headers.host).toBeUndefined();
    expect(headers.authorization).toContain('SignedHeaders=content-type;host;x-tc-action');
    expect(JSON.stringify(platform.calls)).not.toContain('fake-secret-key');

    expect(await certify('edgeone-china', key, 'zone-1', 'test2.mine.test', signal, now)).toContain(
      '正在自动验证并申请免费证书',
    );
    expect(await certify('edgeone-china', key, 'zone-1', 'test2.mine.test', signal, now)).toContain(
      '证书已经签发并部署',
    );
    expect(platform.calls.filter((call) => action(call) === 'ModifyHostsCertificate')).toHaveLength(
      1,
    );
  });

  it('uses the international API host for the international site', async () => {
    const platform = fakePlatform()
      .on('POST', international, hosts('disable'))
      .on('POST', international, reply({}));
    await certify('edgeone', key, 'zone-2', 'test2.mine.test', signal, now);
    expect(platform.calls.map((call) => call.url)).toEqual([international, international]);
  });

  it('applies again after a failed attempt, but not more than once in half an hour', async () => {
    const platform = fakePlatform()
      .on('POST', china, hosts('disable'))
      .on('POST', china, reply({}))
      .on('POST', china, hosts('eofreecert', 'failed'))
      .on('POST', china, hosts('eofreecert', 'failed'))
      .on('POST', china, reply({}));
    await certify('edgeone-china', key, 'zone-3', 'test2.mine.test', signal, now);
    expect(await certify('edgeone-china', key, 'zone-3', 'test2.mine.test', signal, now)).toContain(
      '没有成功。半小时后再查状态时',
    );
    clock += 31 * 60_000;
    expect(await certify('edgeone-china', key, 'zone-3', 'test2.mine.test', signal, now)).toMatch(
      /^上次申请没有成功，已经用你的腾讯云 API 密钥/,
    );
    expect(platform.calls.filter((call) => action(call) === 'ModifyHostsCertificate')).toHaveLength(
      2,
    );
  });

  it('leaves a certificate the user uploaded alone', async () => {
    const platform = fakePlatform().on('POST', china, hosts('sslcert', 'deployed'));
    expect(await certify('edgeone-china', key, 'zone-4', 'test2.mine.test', signal, now)).toContain(
      '不会替换它',
    );
    expect(platform.calls.map(action)).toEqual(['DescribeHostCertificates']);
  });

  it('says which step failed and what to fix, and always offers the console', async () => {
    fakePlatform()
      .on('POST', china, hosts('disable'))
      .on('POST', china, failure('UnauthorizedOperation.CamUnauthorized'));
    const missing = await certify('edgeone-china', key, 'zone-5', 'test2.mine.test', signal, now);
    expect(missing).toContain('没有权限（UnauthorizedOperation.CamUnauthorized）');
    expect(missing).toContain('teo:ModifyHostsCertificate，资源要包含站点 zone-5');
    expect(missing).toContain('「域名管理」里手动申请');

    fakePlatform().on('POST', china, failure('AuthFailure.SignatureFailure'));
    expect(await certify('edgeone-china', key, 'zone-6', 'test2.mine.test', signal, now)).toContain(
      '设置 › 网站发布 › EdgeOne 重新填写',
    );

    fakePlatform().on('POST', china, failure('ResourceNotFound', 'zone not found'));
    expect(await certify('edgeone-china', key, 'zone-7', 'test2.mine.test', signal, now)).toContain(
      '找不到 EdgeOne 站点 zone-7',
    );

    fakePlatform()
      .on('POST', china, hosts('disable'))
      .on('POST', china, failure('OperationDenied', 'CNAME 未切换或者源站未路由到EO服务器'));
    expect(await certify('edgeone-china', key, 'zone-8', 'test2.mine.test', signal, now)).toContain(
      '腾讯云没有接受申请：CNAME 未切换或者源站未路由到EO服务器（OperationDenied）',
    );

    fakePlatform().on('POST', china, () => {
      throw new Error('net::ERR_INVALID_ARGUMENT');
    });
    const unsent = await certify('edgeone-china', key, 'zone-9', 'test2.mine.test', signal, now);
    expect(unsent).toMatch(
      /^Delion Bot 的请求没能从这台电脑发到腾讯云（.+net::ERR_INVALID_ARGUMENT）/,
    );
    expect(unsent).toContain('跟你的密钥和网络无关');
    expect(unsent).not.toContain('没有接受申请');

    fakePlatform().on('POST', china, () => {
      throw new Error('net::ERR_TIMED_OUT');
    });
    expect(await certify('edgeone-china', key, 'zone-9', 'test2.mine.test', signal, now)).toMatch(
      /^没能连上腾讯云 API（连接超时，net::ERR_TIMED_OUT），请检查这台电脑的网络或代理/,
    );

    const none = fakePlatform();
    expect(
      await certify('edgeone-china', key, undefined, 'test2.mine.test', signal, now),
    ).toContain('没查到 test2.mine.test 所在的 EdgeOne 站点 ID');
    expect(none.calls).toEqual([]);
  });
});

describe('checkCertificateKey', () => {
  it('refuses a key Tencent Cloud does not know', async () => {
    fakePlatform().on('POST', china, failure('AuthFailure.SecretIdNotFound'));
    await expect(checkCertificateKey('edgeone-china', key, [], signal)).rejects.toThrow(
      '腾讯云不认这个 API 密钥',
    );
  });

  it('does not count a key as checked when no reply came back', async () => {
    fakePlatform().on('POST', china, () => {
      throw new Error('net::ERR_INVALID_ARGUMENT');
    });
    await expect(checkCertificateKey('edgeone-china', key, [], signal)).rejects.toThrow(
      /^没能验证这个密钥。Delion Bot 的请求没能从这台电脑发到腾讯云/,
    );

    fakePlatform()
      .on('POST', china, reply({ Zones: [] }))
      .on('POST', china, () => {
        throw new Error('net::ERR_CONNECTION_RESET');
      });
    await expect(checkCertificateKey('edgeone-china', key, ['zone-1'], signal)).rejects.toThrow(
      '没能验证这个密钥能不能查站点 zone-1 的证书。没能连上腾讯云 API（连接被对方断开，net::ERR_CONNECTION_RESET）',
    );
  });

  it('only reads, and lists the sites whose certificates the key cannot see', async () => {
    const platform = fakePlatform()
      .on('POST', china, failure('UnauthorizedOperation'))
      .on('POST', china, reply({ HostCertificates: [], TotalCount: 0 }))
      .on('POST', china, failure('UnauthorizedOperation.CamUnauthorized'));
    const gaps = await checkCertificateKey(
      'edgeone-china',
      key,
      ['zone-1', 'zone-2', 'zone-1'],
      signal,
    );
    expect(platform.calls.map(action)).toEqual([
      'DescribeZones',
      'DescribeHostCertificates',
      'DescribeHostCertificates',
    ]);
    expect(gaps).toEqual([
      expect.objectContaining({
        name: 'teo:DescribeHostCertificates（站点 zone-2）',
        required: false,
      }),
    ]);
  });
});

it('copies a policy that grants only the two certificate actions', () => {
  expect(JSON.parse(certificatePolicy)).toEqual({
    version: '2.0',
    statement: [
      {
        effect: 'allow',
        action: ['teo:DescribeHostCertificates', 'teo:ModifyHostsCertificate'],
        resource: ['*'],
      },
    ],
  });
});
