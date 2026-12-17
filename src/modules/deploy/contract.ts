import { z } from 'zod';
import { defineContract } from '../../core/protocol/contract';

export const siteProviders = [
  'cloudflare',
  'netlify',
  'vercel',
  'edgeone',
  'edgeone-china',
] as const;
export const siteProvider = z.enum(siteProviders);
export type SiteProvider = z.infer<typeof siteProvider>;

export const providerNames: Record<SiteProvider, string> = {
  cloudflare: 'Cloudflare',
  netlify: 'Netlify',
  vercel: 'Vercel',
  edgeone: 'EdgeOne 国际站',
  'edgeone-china': 'EdgeOne 中国站',
};

export const edgeoneAreas = ['global', 'overseas', 'mainland'] as const;

export const edgeoneProviders = ['edgeone', 'edgeone-china'] as const;
export const edgeoneProvider = z.enum(edgeoneProviders);
export type EdgeOneProvider = z.infer<typeof edgeoneProvider>;

export const isEdgeOne = (provider: SiteProvider): provider is EdgeOneProvider =>
  provider === 'edgeone' || provider === 'edgeone-china';

export const certificateActions = ['teo:DescribeHostCertificates', 'teo:ModifyHostsCertificate'];

export const certificatePolicy = JSON.stringify(
  {
    version: '2.0',
    statement: [{ effect: 'allow', action: certificateActions, resource: ['*'] }],
  },
  null,
  2,
);

const finding = z.object({ path: z.string(), rule: z.string() });

export const siteAccessKinds = [
  'public',
  'restricted',
  'preview',
  'regional',
  'unchecked',
] as const;

export const siteAccess = z.object({
  kind: z.enum(siteAccessKinds),
  note: z.string(),
  checked: z.boolean(),
  checkedAt: z.iso.datetime(),
});

export type SiteAccess = z.infer<typeof siteAccess>;

export const siteStateSchema = z.object({
  status: z.literal('ready'),
  deployId: z.string().nullable(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  ignored: z.array(z.string()),
  findings: z.array(finding),
  spa: z.boolean(),
  deployedAt: z.iso.datetime(),
  access: siteAccess.optional(),
  deploymentUrl: z.string().optional(),
});

export const siteSchema = z.object({
  id: z.uuid(),
  provider: siteProvider,
  name: z.string(),
  projectRef: z.string(),
  url: z.string(),
  customDomain: z.string().nullable(),
  pendingDomains: z.array(
    z.object({ domain: z.string(), state: z.enum(['pending', 'certificate']) }),
  ),
  workspaceDir: z.string(),
  projectId: z.string().nullable(),
  sessionId: z.string().nullable(),
  lastState: siteStateSchema,
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

export type DeployedSite = z.infer<typeof siteSchema>;
export type SiteState = z.infer<typeof siteStateSchema>;
export type SensitiveFinding = z.infer<typeof finding>;

const certificateKey = z.object({
  secretId: z.string().trim().min(1, '请填写 SecretId。').max(200),
  secretKey: z.string().trim().min(1, '请填写 SecretKey。').max(200),
});

export const certificateKeyInput = certificateKey.extend({ provider: edgeoneProvider });

export type CertificateKeyInput = z.infer<typeof certificateKeyInput>;

export const credentialInput = z.discriminatedUnion('provider', [
  z.object({
    provider: z.literal('cloudflare'),
    apiToken: z.string().trim().min(1).max(500),
    accountId: z.string().trim().min(1).max(100),
  }),
  z.object({ provider: z.literal('netlify'), token: z.string().trim().min(1).max(500) }),
  z.object({
    provider: z.literal('vercel'),
    token: z.string().trim().min(1).max(500),
    teamId: z.string().trim().max(100).optional(),
  }),
  z.object({
    provider: z.literal('edgeone'),
    token: z.string().trim().min(1).max(2000),
    area: z.enum(edgeoneAreas),
    certificateKey: certificateKey.optional(),
  }),
  z.object({
    provider: z.literal('edgeone-china'),
    token: z.string().trim().min(1).max(2000),
    area: z.enum(edgeoneAreas),
    certificateKey: certificateKey.optional(),
  }),
]);

export type CredentialInput = z.infer<typeof credentialInput>;

const credentialStatus = z.object({
  configured: z.record(siteProvider, z.boolean()),
  defaultProvider: siteProvider.nullable(),
  certificateKey: z.record(edgeoneProvider, z.boolean()),
});

export type CredentialStatus = z.infer<typeof credentialStatus>;

const permissionGap = z.object({
  name: z.string(),
  need: z.string(),
  why: z.string(),
  required: z.boolean(),
});

export type PermissionGap = z.infer<typeof permissionGap>;

const savedCredential = z.object({
  gaps: z.array(permissionGap),
  status: credentialStatus,
});

export type SavedCredential = z.infer<typeof savedCredential>;

const preview = z.object({
  siteId: z.uuid(),
  provider: siteProvider,
  name: z.string(),
  fileCount: z.number(),
  totalBytes: z.number(),
  ignored: z.array(z.string()),
  findings: z.array(finding),
  access: z.string(),
  notices: z.array(z.string()),
});

export type RedeployPreview = z.infer<typeof preview>;

const link = z.object({ url: z.string(), expiresAt: z.iso.datetime().nullable() });

export type SiteLink = z.infer<typeof link>;

export const domainName = z
  .string()
  .trim()
  .toLowerCase()
  .transform((value) => value.replace(/^https?:\/\//, '').replace(/[/.]+$/, ''))
  .pipe(
    z
      .string()
      .regex(
        /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,59})$/,
        '域名格式不对，例如 blog.example.com。',
      ),
  );

export const subdomainName = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^(?:@|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*)$/,
    '子域名只能用字母、数字和连字符，例如 www；要绑定主域名本身就填 @。',
  );

export const domainTarget = z.object({ apex: domainName, subdomain: subdomainName });

export type DomainTarget = z.infer<typeof domainTarget>;

export function takesOtherApex(provider: SiteProvider) {
  return provider !== 'cloudflare';
}

export function composeDomain({ apex, subdomain }: DomainTarget) {
  if (subdomain === '@' || subdomain === apex) return apex;
  const label = subdomain.endsWith(`.${apex}`) ? subdomain.slice(0, -apex.length - 1) : subdomain;
  return `${label}.${apex}`;
}

const dnsRecord = z.object({ type: z.string(), name: z.string(), value: z.string() });

export type DnsRecord = z.infer<typeof dnsRecord>;

export const domainStates = ['active', 'certificate', 'pending', 'failed'] as const;

export const domainStateLabels: Record<(typeof domainStates)[number], string> = {
  active: '已生效',
  certificate: '只差 HTTPS 证书',
  pending: '等待解析',
  failed: '验证失败',
};

const domainBinding = z.object({
  domain: z.string(),
  state: z.enum(domainStates),
  records: z.array(dnsRecord),
  note: z.string(),
});

export type DomainBinding = z.infer<typeof domainBinding>;

const domainChoice = z.object({
  domain: z.string(),
  listedBy: siteProvider,
  dnsHere: z.boolean(),
  binding: z.enum(['auto', 'manual', 'unsupported']),
  note: z.string(),
});

export type DomainChoice = z.infer<typeof domainChoice>;

const takenDomain = z.object({
  domain: z.string(),
  site: z.string(),
  provider: siteProvider,
  state: z.enum(['active', 'pending', 'certificate']),
});

export type TakenDomain = z.infer<typeof takenDomain>;

const domainOptions = z.object({
  bound: z.array(domainBinding),
  choices: z.array(domainChoice),
  taken: z.array(takenDomain),
  rules: z.array(z.string()),
  lookupErrors: z.array(z.object({ provider: siteProvider, message: z.string() })),
});

export type DomainOptions = z.infer<typeof domainOptions>;

const domainCheck = z.object({
  domain: z.string(),
  conflicts: z.array(
    z.object({ message: z.string(), blocking: z.boolean(), ask: z.boolean().optional() }),
  ),
  checked: z.array(z.string()),
});

export type DomainCheck = z.infer<typeof domainCheck>;

const boundDomain = domainBinding.extend({ check: domainCheck });

export type BoundDomain = z.infer<typeof boundDomain>;

function places(checked: string[]) {
  const list = checked.join('、');
  return `${/^[A-Za-z0-9]/.test(list) ? ' ' : ''}${list}`;
}

export function noConflicts(checked: string[]) {
  return `没发现冲突（查了${places(checked)}）。`;
}

export const checkedPlaces = (checked: string[]) => `查了${places(checked)}。`;

export function checkSummary(check: DomainCheck, { asked = true } = {}) {
  const blocking = check.conflicts.filter((conflict) => conflict.blocking);
  const notes = check.conflicts.filter(
    (conflict) => !conflict.blocking && (asked || !conflict.ask),
  );
  const head = blocking.length
    ? `${blocking.map((conflict) => conflict.message).join('')}${checkedPlaces(check.checked)}`
    : noConflicts(check.checked);
  return head + notes.map((conflict) => conflict.message).join('');
}

export const deployContract = defineContract(
  'deploy',
  {
    sites: { input: z.undefined(), output: z.array(siteSchema) },
    remove: {
      input: z.object({ id: z.uuid(), localOnly: z.boolean().optional() }),
      output: z.object({ message: z.string() }),
    },
    preview: { input: z.uuid(), output: preview },
    redeploy: { input: z.uuid(), output: siteSchema },
    copyLink: { input: z.uuid(), output: link },
    openPreview: { input: z.uuid(), output: link },
    domainOptions: { input: z.uuid(), output: domainOptions },
    checkDomain: {
      input: domainTarget.extend({ id: z.uuid() }),
      output: domainCheck,
    },
    bindDomain: {
      input: domainTarget.extend({ id: z.uuid() }),
      output: boundDomain,
    },
    domainStatus: { input: z.uuid(), output: z.array(domainBinding) },
    credentials: { input: z.undefined(), output: credentialStatus },
    saveCredential: { input: credentialInput, output: savedCredential },
    removeCredential: { input: siteProvider, output: credentialStatus },
    setDefault: { input: siteProvider.nullable(), output: credentialStatus },
    cloudflareAccounts: {
      input: z.string().trim().min(1).max(500),
      output: z.array(z.object({ id: z.string(), name: z.string() })),
    },
    openTokenPage: { input: siteProvider, output: z.void() },
    saveCertificateKey: { input: certificateKeyInput, output: savedCredential },
    removeCertificateKey: { input: edgeoneProvider, output: credentialStatus },
    openCertificateKeyPage: { input: edgeoneProvider, output: z.void() },
  },
  { sites: z.undefined(), credentials: z.undefined() },
);

declare module '../../app/module' {
  interface NavTargets {
    sites: { siteId?: string };
  }
}
