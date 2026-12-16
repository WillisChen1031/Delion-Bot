import { providerNames } from '../../contract';
import type { AccessHint } from '../access';
import type { Credential } from '../credentials';
import { DeployError, localFailure } from '../errors';
import { json, send, wait, type Endpoint, type ErrorReader } from '../http';
import { fileContent, mimeType } from '../site-files';
import { cosAuthorization, cosEncode } from './cos-sign';
import { pool, type Adapter } from './types';

type EdgeOne = Credential<'edgeone'>;
type Site = keyof typeof edgeoneGateways;

export const edgeoneGateways = {
  global: 'https://pages-api.edgeone.ai/v1',
  china: 'https://pages-api.cloud.tencent.com/v1',
} as const;

const providers = { global: 'edgeone', china: 'edgeone-china' } as const;

interface Envelope<T> {
  Code?: number;
  Message?: string;
  RequestId?: string;
  Data?: { Response?: T & { Error?: { Code?: string; Message?: string } } };
}

export const readEdgeOneError: ErrorReader = (body, text) => {
  const value = body as Envelope<unknown> | null;
  const nested = value?.Data?.Response?.Error;
  return {
    code: nested?.Code ?? (value?.Code !== undefined ? String(value.Code) : null),
    message: nested?.Message ?? value?.Message ?? text,
  };
};

const endpoint = (site: Site, stage: string, signal?: AbortSignal): Endpoint => ({
  provider: providers[site],
  stage,
  signal,
});

async function call<T>(
  site: Site,
  credential: EdgeOne,
  stage: string,
  action: string,
  params: object,
  signal?: AbortSignal,
) {
  const envelope = await json<Envelope<T>>(
    endpoint(site, stage, signal),
    edgeoneGateways[site],
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${credential.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ Action: action, ...params }),
    },
    readEdgeOneError,
  );
  const failure = readEdgeOneError(envelope, '');
  if ((envelope?.Code !== undefined && envelope.Code !== 0) || envelope?.Data?.Response?.Error)
    throw new DeployError({
      provider: providers[site],
      stage,
      status: 200,
      code: failure.code,
      message: failure.message || `EdgeOne ${action} failed`,
      retryable: false,
    });
  return (envelope?.Data?.Response ?? {}) as T;
}

interface Project {
  ProjectId: string;
  Name: string;
  PresetDomain?: string;
  CustomDomains?: { Domain: string; Status?: string }[];
  IsTld?: number;
  Area?: string;
}

async function findProject(
  site: Site,
  credential: EdgeOne,
  filter: 'Name' | 'ProjectId',
  value: string,
  signal: AbortSignal,
) {
  const result = await call<{ Projects?: Project[] }>(
    site,
    credential,
    'lookup',
    'DescribePagesProjects',
    { Filters: [{ Name: filter, Values: [value] }], Offset: 0, Limit: 10, OrderBy: 'CreatedOn' },
    signal,
  );
  return (
    (result.Projects ?? []).find(
      (project) => (filter === 'Name' ? project.Name : project.ProjectId) === value,
    ) ?? null
  );
}

/** EdgeOne says a preview link stays valid for 3 hours, then the plain domain answers 401. */
export const PREVIEW_LINK_MS = 3 * 60 * 60_000;

/** Signs a fresh preview link for a preset domain that only opens with one. */
export async function edgeonePreviewLink(
  site: Site,
  credential: EdgeOne,
  host: string,
  signal: AbortSignal,
) {
  const signed = await call<{ Token?: string; Timestamp?: number }>(
    site,
    credential,
    'preview',
    'DescribePagesEncipherToken',
    { Text: host },
    signal,
  );
  if (!signed.Token || !signed.Timestamp)
    throw localFailure('preview', 'EdgeOne 没有返回预览链接的签名。', providers[site]);
  return {
    url: `https://${host}?eo_token=${encodeURIComponent(signed.Token)}&eo_time=${signed.Timestamp}`,
    expiresAt: new Date(Date.now() + PREVIEW_LINK_MS).toISOString(),
  };
}

/**
 * Who can open the default domain, from EdgeOne's domain rules:
 * https://edgeone.cloud.tencent.com/pages/document/162936836982489088
 * Mainland and global-with-mainland zones need a signed preview link; the zone without
 * mainland opens directly except from mainland networks. A bound custom domain opens directly.
 */
function presetAccess(site: Site, project: Project | null, custom: string | null) {
  const direct = project?.IsTld === 1 || project?.Area === 'overseas' || site === 'global';
  if (!direct && custom)
    return {
      mode: 'custom' as const,
      hint: { kind: 'public', checked: false, note: '通过已绑定的自定义域名访问。' } as AccessHint,
    };
  if (!direct)
    return {
      mode: 'preview' as const,
      hint: {
        kind: 'preview',
        checked: false,
        note: `${providerNames[providers[site]]}的默认域名不能直接打开（会返回 401），只能用预览链接访问，预览链接约 3 小时后失效。要长期公开访问，需要在 EdgeOne 控制台给项目绑定已备案的自定义域名。`,
      } as AccessHint,
    };
  if (project?.Area === 'overseas' && project.IsTld !== 1)
    return {
      mode: 'direct' as const,
      hint: {
        kind: 'regional',
        checked: false,
        note: '中国大陆以外的网络可以直接打开；在中国大陆网络下打开会返回 401。要让中国大陆访客也能打开，需要用含中国大陆的加速区域，并绑定已备案的自定义域名。',
      } as AccessHint,
    };
  return {
    mode: 'direct' as const,
    hint: {
      kind: 'public',
      checked: false,
      note: 'EdgeOne 的默认域名可以直接打开。',
    } as AccessHint,
  };
}

interface CosToken {
  Bucket: string;
  Region: string;
  TargetPath: string;
  ExpiredTime?: number;
  Credentials: { TmpSecretId: string; TmpSecretKey: string; Token: string };
}

interface DeploymentRecord {
  DeploymentId: string;
  Status: string;
  Message?: string;
  ErrMsg?: string;
}

const edgeoneAdapter = (site: Site): Adapter<EdgeOne> => ({
  async verify(credential, signal) {
    try {
      await call(site, credential, 'verify', 'TokenPing', {}, signal);
    } catch (error) {
      if (
        error instanceof DeployError &&
        (error.failure.code === '109' || /region/i.test(error.failure.message))
      )
        throw new DeployError({
          ...error.failure,
          message: `${error.failure.message}（这个 Token 不是${site === 'global' ? '国际站' : '中国站'}签发的，请到「${providerNames[providers[site === 'global' ? 'china' : 'global']]}」添加）`,
        });
      throw error;
    }
  },

  async exists(credential, name, signal) {
    return Boolean(await findProject(site, credential, 'Name', name, signal));
  },

  async deploy(credential, request, context) {
    const { signal } = context;
    const pollMs = context.pollMs ?? 5_000;
    let projectId = request.projectRef;
    if (!projectId) {
      const created = await call<{ ProjectId?: string }>(
        site,
        credential,
        'create',
        'CreatePagesProject',
        { Name: request.name, Provider: 'Upload', Channel: 'Custom', Area: credential.area },
        signal,
      );
      if (!created.ProjectId)
        throw localFailure('create', 'EdgeOne 没有返回项目 ID。', providers[site]);
      projectId = created.ProjectId;
    }
    const token = await call<CosToken>(
      site,
      credential,
      'upload',
      'DescribePagesCosTempToken',
      { ProjectId: projectId },
      signal,
    );
    const host = `${token.Bucket}.cos.${token.Region}.myqcloud.com`;
    const prefix = token.TargetPath.replace(/^\/+|\/+$/g, '');
    let done = 0;
    await pool(request.files, 6, async (file) => {
      const key = `/${prefix}/${file.path}`;
      const start = Math.floor(Date.now() / 1000) - 60;
      const authorization = cosAuthorization({
        secretId: token.Credentials.TmpSecretId,
        secretKey: token.Credentials.TmpSecretKey,
        method: 'PUT',
        pathname: key,
        headers: { host },
        start,
        end: start + 3600,
      });
      await send(
        { ...endpoint(site, 'upload', signal), timeoutMs: 300_000 },
        `https://${host}${key.split('/').map(cosEncode).join('/')}`,
        {
          method: 'PUT',
          headers: {
            Authorization: authorization,
            'x-cos-security-token': token.Credentials.Token,
            'Content-Type': mimeType(file.path),
          },
          body: new Uint8Array(await fileContent(file)),
        },
        (_body, text) => ({
          code: /<Code>([^<]+)<\/Code>/.exec(text)?.[1] ?? null,
          message: /<Message>([^<]+)<\/Message>/.exec(text)?.[1] ?? text,
        }),
      );
      context.progress(`上传文件 ${++done}/${request.files.length}`);
    });
    const created = await call<{ DeploymentId?: string }>(
      site,
      credential,
      'publish',
      'CreatePagesDeployment',
      {
        ProjectId: projectId,
        ViaMeta: 'Upload',
        Provider: 'Upload',
        Env: 'Production',
        DistType: 'Folder',
        TempBucketPath: token.TargetPath,
      },
      signal,
    );
    const deploymentId = created.DeploymentId ?? null;
    context.progress('等待平台发布');
    for (;;) {
      const list = await call<{ Deployments?: DeploymentRecord[] }>(
        site,
        credential,
        'poll',
        'DescribePagesDeployments',
        { ProjectId: projectId, Offset: 0, Limit: 50, OrderBy: 'CreatedOn', Order: 'Desc' },
        signal,
      );
      const current = (list.Deployments ?? []).find(
        (item) => !deploymentId || item.DeploymentId === deploymentId,
      );
      if (current?.Status === 'Success') break;
      if (current && current.Status !== 'Process' && current.Status !== 'Pending')
        throw new DeployError({
          provider: providers[site],
          stage: 'deploy',
          status: null,
          code: current.Status,
          message:
            current.ErrMsg ?? current.Message ?? `EdgeOne deployment status: ${current.Status}`,
          retryable: false,
        });
      await wait(pollMs, signal);
    }
    const project = await findProject(site, credential, 'ProjectId', projectId, signal);
    const custom =
      project?.CustomDomains?.find((domain) => domain.Status === 'Pass')?.Domain ?? null;
    const preset = project?.PresetDomain ?? null;
    const { mode, hint } = presetAccess(site, project, custom);
    const preview =
      preset && mode === 'preview'
        ? await edgeonePreviewLink(site, credential, preset, signal).catch(() => null)
        : null;
    const address = mode === 'custom' ? custom : (preset ?? custom);
    return {
      projectRef: projectId,
      name: project?.Name ?? request.name,
      url: address ? `https://${address}` : '',
      customDomain: custom,
      deployId: deploymentId,
      access: hint,
      ...(preview && { previewUrl: preview.url, previewExpiresAt: preview.expiresAt }),
    };
  },

  async remove(credential, projectRef, signal) {
    if (!(await findProject(site, credential, 'ProjectId', projectRef, signal))) return 'missing';
    await call(site, credential, 'remove', 'DeletePagesProject', { ProjectId: projectRef }, signal);
    return 'removed';
  },
});

export const edgeone = edgeoneAdapter('global');
export const edgeoneChina = edgeoneAdapter('china');
