import { certificateActions, type EdgeOneProvider, type PermissionGap } from '../../contract';
import { teoCall, teoKeyRejected, teoUnauthorized, type TeoKey } from '../adapters/teo';
import { DeployError, plainNetwork, unsent, type DeployFailure } from '../errors';

const byHand = '也可以到 EdgeOne 控制台这个 Pages 项目的「域名管理」里手动申请。';

interface HostCertificate {
  Host?: string;
  Mode?: string;
  HostCertInfo?: { List?: { Status?: string }[] | null } | null;
}

const unreachable = (failure: DeployFailure) =>
  unsent(failure)
    ? `Delion Bot 的请求没能从这台电脑发到腾讯云（${plainNetwork(failure.message)}）。这是 Delion Bot 自己的问题，跟你的密钥和网络无关，请更新 Delion Bot 后再试。`
    : `没能连上腾讯云 API（${plainNetwork(failure.message)}），请检查这台电脑的网络或代理后再试。`;

const applied = new Map<string, number>();

const RETRY_MS = 30 * 60_000;

async function hostCertificate(
  provider: EdgeOneProvider,
  key: TeoKey,
  zone: string,
  domain: string,
  signal: AbortSignal,
) {
  const result = await teoCall<{ HostCertificates?: HostCertificate[] }>(
    provider,
    key,
    'certificate',
    'DescribeHostCertificates',
    { ZoneId: zone, Filters: [{ Name: 'host', Values: [domain] }], Offset: 0, Limit: 10 },
    signal,
  );
  return (result.HostCertificates ?? []).find((entry) => entry.Host === domain) ?? null;
}

function explain(error: unknown, action: string, zone: string, signal: AbortSignal) {
  signal.throwIfAborted();
  if (!(error instanceof DeployError))
    return `没能连上腾讯云 API（${plainNetwork(error instanceof Error ? error.message : String(error))}）。${byHand}`;
  const { code, message, status } = error.failure;
  if (status === null) return `${unreachable(error.failure)}${byHand}`;
  if (teoKeyRejected(code))
    return `腾讯云不认这个 API 密钥（${code}）：到 设置 › 网站发布 › EdgeOne 重新填写 SecretId 和 SecretKey。${byHand}`;
  if (teoUnauthorized(code))
    return `腾讯云 API 密钥没有权限（${code}）：给这个子用户加上 ${action}，资源要包含站点 ${zone}。${byHand}`;
  if (/ZoneNotFound|ResourceNotFound|InvalidZone/i.test(code ?? ''))
    return `用这个密钥在腾讯云里找不到 EdgeOne 站点 ${zone}（${code}）：密钥要属于这个 Pages 项目所在的腾讯云账号。${byHand}`;
  return `腾讯云没有接受申请：${message}${code ? `（${code}）` : ''}。${byHand}`;
}

const status: Record<string, string> = {
  deployed: '证书已经签发并部署，https 一般几分钟内就能打开。',
  processing: '证书已经签发，正在部署到 EdgeOne 节点，一般几分钟内完成。',
  applying: 'EdgeOne 正在自动验证并申请免费证书，一般几分钟到一小时。',
};

export async function certify(
  provider: EdgeOneProvider,
  key: TeoKey,
  zone: string | undefined,
  domain: string,
  signal: AbortSignal,
  now = () => Date.now(),
): Promise<string> {
  if (!zone)
    return `没查到 ${domain} 所在的 EdgeOne 站点 ID，没法用腾讯云 API 密钥自动申请证书。${byHand}`;
  let current: HostCertificate | null;
  try {
    current = await hostCertificate(provider, key, zone, domain, signal);
  } catch (error) {
    return explain(error, 'teo:DescribeHostCertificates', zone, signal);
  }
  const mode = current?.Mode ?? 'disable';
  const state = current?.HostCertInfo?.List?.[0]?.Status ?? '';
  if (mode === 'sslcert')
    return `EdgeOne 上 ${domain} 用的是你自己上传的证书，Delion Bot 不会替换它。https 还打不开时，到 EdgeOne 控制台检查这张证书。`;
  const attempt = `${provider}:${zone}:${domain}`;
  const last = applied.get(attempt);
  const failed = state === 'failed' || state === 'issued';
  if (mode.startsWith('eofreecert') && !failed)
    return `已经用你的腾讯云 API 密钥申请了 EdgeOne 免费证书。${status[state] ?? status.applying}`;
  if (last !== undefined && now() - last < RETRY_MS)
    return failed
      ? `EdgeOne 申请免费证书没有成功。半小时后再查状态时，Delion Bot 会再申请一次。${byHand}`
      : `已经用你的腾讯云 API 密钥申请了 EdgeOne 免费证书。${status.applying}`;
  try {
    await teoCall(
      provider,
      key,
      'certificate',
      'ModifyHostsCertificate',
      { ZoneId: zone, Hosts: [domain], Mode: 'eofreecert' },
      signal,
    );
  } catch (error) {
    return explain(error, 'teo:ModifyHostsCertificate', zone, signal);
  }
  applied.set(attempt, now());
  return `${failed ? '上次申请没有成功，' : ''}已经用你的腾讯云 API 密钥给 ${domain} 申请了 EdgeOne 免费证书（站点 ${zone}），${status.applying}`;
}

export async function checkCertificateKey(
  provider: EdgeOneProvider,
  key: TeoKey,
  zones: string[],
  signal: AbortSignal,
): Promise<PermissionGap[]> {
  try {
    await teoCall(provider, key, 'permissions', 'DescribeZones', { Offset: 0, Limit: 1 }, signal);
  } catch (error) {
    if (!(error instanceof DeployError)) throw error;
    if (error.failure.status === null)
      throw new DeployError({
        ...error.failure,
        message: `没能验证这个密钥。${unreachable(error.failure)}`,
      });
    if (teoKeyRejected(error.failure.code))
      throw new DeployError({
        ...error.failure,
        message: `腾讯云不认这个 API 密钥（${error.failure.code}）：请检查 SecretId 和 SecretKey 是否抄对、密钥是否已启用。`,
      });
  }
  const gaps: PermissionGap[] = [];
  for (const zone of new Set(zones)) {
    try {
      await teoCall(
        provider,
        key,
        'permissions',
        'DescribeHostCertificates',
        { ZoneId: zone, Offset: 0, Limit: 1 },
        signal,
      );
    } catch (error) {
      if (!(error instanceof DeployError)) throw error;
      if (error.failure.status === null)
        throw new DeployError({
          ...error.failure,
          message: `没能验证这个密钥能不能查站点 ${zone} 的证书。${unreachable(error.failure)}`,
        });
      if (!teoUnauthorized(error.failure.code)) continue;
      gaps.push({
        name: `teo:DescribeHostCertificates（站点 ${zone}）`,
        need: '自动申请证书时',
        why: `查不了站点 ${zone} 的证书。给子用户加上 ${certificateActions.join(' 和 ')}，资源要包含这个站点。`,
        required: false,
      });
    }
  }
  return gaps;
}
