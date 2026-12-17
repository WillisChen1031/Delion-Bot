import { z } from 'zod';
import { emit, hostPorts } from '../../../core/ports';
import { toolError } from '../../../core/capabilities/domain-tools';
import {
  certificateKeyInput,
  credentialInput,
  deployContract,
  edgeoneProviders,
  providerNames,
  siteProvider,
  siteProviders,
  type CertificateKeyInput,
  type CredentialInput,
  type CredentialStatus,
  type EdgeOneProvider,
  type PermissionGap,
  type SavedCredential,
  type SiteProvider,
} from '../contract';

export const CREDENTIALS_NAMESPACE = 'site-deploy';
export const DEFAULT_NAMESPACE = 'site-deploy-default';

export type Credential<P extends SiteProvider = SiteProvider> = Omit<
  Extract<CredentialInput, { provider: P }>,
  'provider'
>;

const stored = z.object({
  cloudflare: credentialInput.options[0].omit({ provider: true }).optional(),
  netlify: credentialInput.options[1].omit({ provider: true }).optional(),
  vercel: credentialInput.options[2].omit({ provider: true }).optional(),
  edgeone: credentialInput.options[3].omit({ provider: true }).optional(),
  'edgeone-china': credentialInput.options[4].omit({ provider: true }).optional(),
});

type Stored = z.infer<typeof stored>;

function read(): Stored {
  const raw = hostPorts().secrets.read(CREDENTIALS_NAMESPACE);
  return raw ? stored.parse(JSON.parse(raw)) : {};
}

function write(next: Stored) {
  const secrets = hostPorts().secrets;
  if (Object.values(next).some(Boolean)) secrets.write(CREDENTIALS_NAMESPACE, JSON.stringify(next));
  else secrets.remove(CREDENTIALS_NAMESPACE);
}

export function defaultProvider(): SiteProvider | null {
  const value = siteProvider.safeParse(hostPorts().secrets.read(DEFAULT_NAMESPACE)).data ?? null;
  return value && read()[value] ? value : null;
}

export function credentialStatus(): CredentialStatus {
  const current = read();
  return {
    configured: Object.fromEntries(
      siteProviders.map((name) => [name, Boolean(current[name])]),
    ) as Record<SiteProvider, boolean>,
    defaultProvider: defaultProvider(),
    certificateKey: Object.fromEntries(
      edgeoneProviders.map((name) => [name, Boolean(current[name]?.certificateKey)]),
    ) as Record<EdgeOneProvider, boolean>,
  };
}

const changed = () => emit(deployContract, 'credentials', undefined);

export async function saveCredential(
  input: CredentialInput,
  verify: (provider: SiteProvider, credential: Credential) => Promise<void>,
  checkPermissions: (
    provider: SiteProvider,
    credential: Credential,
  ) => Promise<PermissionGap[]> = async () => [],
): Promise<SavedCredential> {
  const { provider, ...credential } = credentialInput.parse(input);
  const clean = Object.fromEntries(
    Object.entries(credential).filter(([, value]) => value !== '' && value !== undefined),
  ) as Credential;
  const gaps = await checkPermissions(provider, clean);
  await verify(provider, clean).catch((error: unknown) => {
    if (!gaps.some((gap) => gap.required)) throw error;
  });
  const previous = read()[provider];
  const kept =
    previous &&
    'certificateKey' in previous &&
    previous.certificateKey &&
    !('certificateKey' in clean)
      ? { certificateKey: previous.certificateKey }
      : {};
  write({ ...read(), [provider]: { ...clean, ...kept } });
  if (!defaultProvider()) hostPorts().secrets.write(DEFAULT_NAMESPACE, provider);
  changed();
  return { gaps, status: credentialStatus() };
}

export async function saveCertificateKey(
  input: CertificateKeyInput,
  check: (
    provider: EdgeOneProvider,
    credential: Credential<EdgeOneProvider>,
  ) => Promise<PermissionGap[]>,
): Promise<SavedCredential> {
  const { provider, ...key } = certificateKeyInput.parse(input);
  const saved = read()[provider];
  if (!saved)
    throw new Error(`请先添加 ${providerNames[provider]} 的 API Token，再填腾讯云 API 密钥。`);
  const next = { ...saved, certificateKey: key };
  const gaps = await check(provider, next);
  write({ ...read(), [provider]: next });
  const kept = read()[provider]?.certificateKey;
  if (kept?.secretId !== key.secretId || kept.secretKey !== key.secretKey)
    throw new Error('没能把腾讯云 API 密钥写进这台电脑的凭据存储，请再保存一次。');
  changed();
  return { gaps, status: credentialStatus() };
}

export function removeCertificateKey(provider: EdgeOneProvider): CredentialStatus {
  const saved = read()[provider];
  if (saved?.certificateKey) {
    const { certificateKey: _, ...rest } = saved;
    write({ ...read(), [provider]: rest });
    changed();
  }
  return credentialStatus();
}

export function removeCredential(provider: SiteProvider): CredentialStatus {
  const { [provider]: _, ...rest } = read();
  write(rest);
  if (hostPorts().secrets.read(DEFAULT_NAMESPACE) === provider)
    hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  changed();
  return credentialStatus();
}

export function setDefaultProvider(provider: SiteProvider | null): CredentialStatus {
  if (provider && !read()[provider])
    throw new Error(`请先添加 ${providerNames[provider]} 的凭据，再设为默认平台。`);
  if (provider) hostPorts().secrets.write(DEFAULT_NAMESPACE, provider);
  else hostPorts().secrets.remove(DEFAULT_NAMESPACE);
  changed();
  return credentialStatus();
}

const setupHint =
  '请告诉用户打开 设置 › 网站发布 添加该平台的凭据。不要向用户索要 Token 或账号信息。';

export function credentialFor<P extends SiteProvider>(provider: P): Credential<P>;
export function credentialFor(provider: SiteProvider): Credential {
  const value = read()[provider];
  if (!value)
    throw toolError('NOT_CONFIGURED', `还没有配置 ${providerNames[provider]} 的凭据。${setupHint}`);
  return value;
}

export function resolveProvider(requested?: string): SiteProvider {
  if (requested !== undefined) {
    const parsed = siteProvider.safeParse(requested);
    if (!parsed.success)
      throw toolError('INVALID_INPUT', `provider 只能是 ${siteProviders.join('、')} 之一。`);
    credentialFor(parsed.data);
    return parsed.data;
  }
  const preferred = defaultProvider();
  if (preferred) return preferred;
  const configured = siteProviders.filter((name) => read()[name]);
  if (configured.length === 1) return configured[0]!;
  if (configured.length === 0)
    throw toolError('NOT_CONFIGURED', `还没有配置任何网站发布平台。${setupHint}`);
  throw toolError(
    'INVALID_INPUT',
    `已配置 ${configured.map((name) => providerNames[name]).join('、')}，但没有默认平台。请让用户选择发布到哪个平台，再传 provider。`,
  );
}
