import { providerNames } from '../../contract';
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
    const direct = project?.IsTld === 1 || project?.Area === 'overseas' || site === 'global';
    let previewUrl: string | undefined;
    if (preset && !direct) {
      const signed = await call<{ Token?: string; Timestamp?: number }>(
        site,
        credential,
        'preview',
        'DescribePagesEncipherToken',
        { Text: preset },
        signal,
      ).catch(() => null);
      if (signed?.Token && signed.Timestamp)
        previewUrl = `https://${preset}?eo_token=${encodeURIComponent(signed.Token)}&eo_time=${signed.Timestamp}`;
    }
    return {
      projectRef: projectId,
      name: project?.Name ?? request.name,
      url: preset ? `https://${preset}` : custom ? `https://${custom}` : '',
      customDomain: custom,
      deployId: deploymentId,
      ...(previewUrl && { previewUrl }),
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
