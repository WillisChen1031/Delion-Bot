import { ArrowUpRightIcon } from '@heroicons/react/24/outline';
import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { errorMessage } from '../../../core/protocol/contract';
import { ErrorText } from '../../../ui/Alert';
import { Button } from '../../../ui/Button';
import {
  ConfirmDialog,
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '../../../ui/Dialog';
import { Field } from '../../../ui/Field';
import { Input } from '../../../ui/Input';
import { SectionHeader } from '../../../ui/SectionHeader';
import { SegmentedControl } from '../../../ui/SegmentedControl';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../ui/Select';
import { SettingRow } from '../../../ui/SettingRow';
import { SettingsGroup } from '../../../ui/SettingsGroup';
import { StatusPill } from '../../../ui/StatusPill';
import { showToast } from '../../../ui/Toast';
import {
  certificatePolicy,
  edgeoneAreas,
  isEdgeOne,
  providerNames,
  siteProviders,
  type CredentialInput,
  type CredentialStatus,
  type EdgeOneProvider,
  type SiteProvider,
} from '../contract';
import { credentialsKey, deployClient, useCredentialStatus } from './client';
import { certificateKeyGuides, edgeoneAreaNotes, guides, type Guide } from './guides';
import { PermissionGaps } from './PermissionGaps';

const accountIdPlace = 'Account ID 在 Cloudflare 的 Workers & Pages 页面 Account Details 里。';
const areaLabels = {
  global: '全球含大陆',
  overseas: '全球不含大陆',
  mainland: '中国大陆',
} as const;
const none = 'none';

function useCredentialMutation<T>(run: (input: T) => Promise<CredentialStatus>) {
  const cache = useQueryClient();
  return useMutation({
    mutationFn: run,
    onSuccess: (next) => cache.setQueryData(credentialsKey, next),
  });
}

export function CredentialsPanel() {
  const status = useCredentialStatus();
  const [editing, setEditing] = useState<SiteProvider | null>(null);
  const [removing, setRemoving] = useState<SiteProvider | null>(null);
  const [keying, setKeying] = useState<EdgeOneProvider | null>(null);
  const setDefault = useCredentialMutation((provider: SiteProvider | null) =>
    deployClient.setDefault(provider),
  );
  const remove = useCredentialMutation((provider: SiteProvider) =>
    deployClient.removeCredential(provider),
  );
  const data = status.data;
  const configured = data ? siteProviders.filter((provider) => data.configured[provider]) : [];
  return (
    <div className="grid gap-8">
      <SectionHeader title="网站发布" />
      <p className="text-ui-callout text-ink-2">
        凭据经系统钥匙串加密后只保存在这台电脑上，只在填写验证和发布时由应用直接发给对应平台，不会交给模型，也不会写进对话或日志。
      </p>
      {status.error && <ErrorText>{errorMessage(status.error)}</ErrorText>}
      {data && (
        <>
          <SettingsGroup settingId="sites-default" title="默认平台">
            <SettingRow
              description="Agent 发布时没有指定平台就用这里的。只有一个平台有凭据时会直接用它。"
              settingId="sites-default-provider"
              title="默认发布到"
            >
              <Select
                disabled={!configured.length || setDefault.isPending}
                onValueChange={(next) =>
                  setDefault.mutate(next === none ? null : (next as SiteProvider))
                }
                value={data.defaultProvider ?? none}
              >
                <SelectTrigger aria-label="默认发布平台" className="w-40">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value={none}>不指定</SelectItem>
                  {configured.map((provider) => (
                    <SelectItem key={provider} value={provider}>
                      {providerNames[provider]}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {setDefault.error && <ErrorText>{errorMessage(setDefault.error)}</ErrorText>}
            </SettingRow>
          </SettingsGroup>
          <SettingsGroup settingId="sites-credentials" title="平台凭据">
            {siteProviders.map((provider) => (
              <SettingRow
                description={guides[provider].summary}
                key={provider}
                settingId={`sites-credential-${provider}`}
                title={
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="whitespace-nowrap">{providerNames[provider]}</span>
                    <StatusPill
                      className="whitespace-nowrap"
                      size="sm"
                      tone={data.configured[provider] ? 'green' : 'neutral'}
                    >
                      {data.configured[provider] ? '已保存' : '未配置'}
                    </StatusPill>
                    {isEdgeOne(provider) && data.certificateKey[provider] && (
                      <StatusPill className="whitespace-nowrap" size="sm" tone="green">
                        证书密钥已保存
                      </StatusPill>
                    )}
                  </span>
                }
              >
                <div className="flex gap-2">
                  <Button onClick={() => setEditing(provider)} size="sm" variant="secondary">
                    {data.configured[provider] ? '更换' : '添加'}
                  </Button>
                  {isEdgeOne(provider) && data.configured[provider] && (
                    <Button onClick={() => setKeying(provider)} size="sm" variant="secondary">
                      {data.certificateKey[provider] ? '证书密钥' : '自动申请证书'}
                    </Button>
                  )}
                  {data.configured[provider] && (
                    <Button onClick={() => setRemoving(provider)} size="sm" variant="ghost">
                      移除
                    </Button>
                  )}
                </div>
              </SettingRow>
            ))}
          </SettingsGroup>
        </>
      )}
      {editing && <CredentialDialog onClose={() => setEditing(null)} provider={editing} />}
      {keying && data && (
        <CertificateKeyDialog
          onClose={() => setKeying(null)}
          provider={keying}
          saved={data.certificateKey[keying]}
        />
      )}
      <ConfirmDialog
        busy={remove.isPending}
        confirmLabel="移除"
        description={
          removing
            ? `这台电脑上保存的 ${providerNames[removing]} 凭据会被删除${isEdgeOne(removing) && data?.certificateKey[removing] ? '，填的腾讯云 API 密钥也一起删除' : ''}。已经发布的网站不受影响，但之后无法从这里更新或删除它们，直到重新添加凭据。`
            : ''
        }
        destructive
        error={remove.error ? errorMessage(remove.error) : null}
        onConfirm={() =>
          removing && remove.mutate(removing, { onSuccess: () => setRemoving(null) })
        }
        onOpenChange={(open) => !open && !remove.isPending && setRemoving(null)}
        open={removing !== null}
        title="移除凭据？"
      />
    </div>
  );
}

function CredentialDialog({ provider, onClose }: { provider: SiteProvider; onClose: () => void }) {
  const name = providerNames[provider];
  const [token, setToken] = useState('');
  const [extra, setExtra] = useState('');
  const [area, setArea] = useState<(typeof edgeoneAreas)[number]>('global');
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: (input: CredentialInput) => deployClient.saveCredential(input),
    onSuccess: (result) => cache.setQueryData(credentialsKey, result.status),
  });
  const open = useMutation({ mutationFn: () => deployClient.openTokenPage(provider) });
  const lookup = useMutation({
    mutationFn: (apiToken: string) => deployClient.cloudflareAccounts(apiToken),
  });
  const findAccounts = (value: string) => {
    const apiToken = value.trim();
    if (provider !== 'cloudflare' || !apiToken) return;
    if (apiToken === lookup.variables && !lookup.isError) return;
    lookup.mutate(apiToken, {
      onSuccess: (accounts) =>
        setExtra((current) =>
          accounts.length === 1
            ? accounts[0]!.id
            : accounts.length && !accounts.some((account) => account.id === current.trim())
              ? ''
              : current,
        ),
    });
  };
  const current = lookup.variables === token.trim();
  const accounts = current ? lookup.data : undefined;
  const accountHint = !current
    ? '粘贴 API Token 后会自动读取。'
    : lookup.isPending
      ? '正在读取 Cloudflare 账号…'
      : lookup.error
        ? `没能自动读取账号（${errorMessage(lookup.error)}），请手动填写。${accountIdPlace}`
        : accounts?.length === 1
          ? `已读出账号「${accounts[0]!.name}」并填好 Account ID。`
          : accounts?.length
            ? `这个 Token 能访问 ${accounts.length} 个账号，选要发布到的那个。`
            : `这个 Token 读不到任何账号，请手动填写。${accountIdPlace}`;
  const input = (): CredentialInput => {
    if (provider === 'cloudflare') return { provider, apiToken: token, accountId: extra };
    if (provider === 'vercel') return { provider, token, teamId: extra || undefined };
    if (provider === 'edgeone' || provider === 'edgeone-china') return { provider, token, area };
    return { provider, token };
  };
  const ready = token.trim() && (provider !== 'cloudflare' || extra.trim());
  const reset = () => (save.isError || save.isSuccess) && save.reset();
  return (
    <Dialog onOpenChange={(open) => !open && !save.isPending && onClose()} open>
      <DialogContent size="lg">
        <DialogHeader>
          <DialogTitle>配置 {name}</DialogTitle>
          <DialogClose aria-label={`关闭 ${name} 配置`} disabled={save.isPending} />
        </DialogHeader>
        <DialogDescription>
          {guides[provider].summary}
          <Button
            className="mt-1 flex w-fit px-0"
            onClick={() => open.mutate()}
            size="sm"
            type="button"
            variant="link"
          >
            前往 {name} 创建 Token
            <ArrowUpRightIcon />
          </Button>
        </DialogDescription>
        {open.error && <ErrorText>{errorMessage(open.error)}</ErrorText>}
        <GuideDetails guide={guides[provider]} />
        <form
          className="mt-4 grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (!save.isPending && ready)
              save.mutate(input(), {
                onSuccess: (result) => {
                  if (!result.gaps.length) onClose();
                },
              });
          }}
        >
          <Field label="API Token">
            <Input
              aria-label={`${name} API Token`}
              autoComplete="off"
              autoFocus
              disabled={save.isPending}
              type="password"
              value={token}
              onBlur={() => findAccounts(token)}
              onChange={(event) => {
                setToken(event.target.value);
                reset();
                if ((event.nativeEvent as InputEvent).inputType === 'insertFromPaste')
                  findAccounts(event.target.value);
              }}
            />
          </Field>
          {provider === 'cloudflare' && (
            <Field hint={accountHint} label="Account ID">
              {accounts && accounts.length > 1 ? (
                <Select
                  disabled={save.isPending}
                  onValueChange={(next) => {
                    setExtra(next);
                    reset();
                  }}
                  value={extra}
                >
                  <SelectTrigger aria-label="Cloudflare 账号" className="w-full">
                    <SelectValue placeholder="选择账号" />
                  </SelectTrigger>
                  <SelectContent>
                    {accounts.map((account) => (
                      <SelectItem key={account.id} value={account.id}>
                        {account.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              ) : (
                <Input
                  aria-label="Cloudflare Account ID"
                  autoComplete="off"
                  disabled={save.isPending}
                  value={extra}
                  onChange={(event) => {
                    setExtra(event.target.value);
                    reset();
                  }}
                />
              )}
            </Field>
          )}
          {provider === 'vercel' && (
            <Field
              hint="个人账号或 Scope 已选团队时留空。Full Account Token 要发布到团队时，填团队 Settings › General 里的 Team ID。"
              label="Team ID（可选）"
            >
              <Input
                aria-label="Vercel Team ID"
                autoComplete="off"
                disabled={save.isPending}
                value={extra}
                onChange={(event) => {
                  setExtra(event.target.value);
                  reset();
                }}
              />
            </Field>
          )}
          {(provider === 'edgeone' || provider === 'edgeone-china') && (
            <div className="grid gap-2 text-ui-body">
              <span>加速区域</span>
              <SegmentedControl
                aria-label={`${name} 加速区域`}
                labels={areaLabels}
                onChange={setArea}
                options={edgeoneAreas}
                value={area}
              />
              <span className="text-ui-subhead text-ink-2">
                新建项目时使用。{edgeoneAreaNotes[area]}
              </span>
            </div>
          )}
          {save.data && <PermissionGaps result={save.data} />}
          {save.error && <ErrorText>{errorMessage(save.error)}</ErrorText>}
          <DialogFooter className="mt-0">
            <Button disabled={save.isPending} onClick={onClose} type="button" variant="secondary">
              {save.data ? '完成' : '取消'}
            </Button>
            <Button disabled={save.isPending || !ready} type="submit" variant="accent">
              {save.isPending ? '正在验证…' : '验证并保存'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function GuideDetails({ guide }: { guide: Guide }) {
  return (
    <div className="mt-4 grid gap-4 text-ui-callout">
      <section className="grid gap-2">
        <h3 className="text-ui-headline text-ink">需要的权限</h3>
        <ul className="grid gap-2">
          {guide.permissions.map((permission) => (
            <li className="grid gap-0.5" key={permission.name}>
              <span className="flex flex-wrap items-center gap-2 text-ink">
                {permission.name}
                <StatusPill size="sm" tone={permission.need === '必需' ? 'accent' : 'neutral'}>
                  {permission.need}
                </StatusPill>
              </span>
              <span className="text-ink-2">{permission.why}</span>
            </li>
          ))}
        </ul>
      </section>
      <section className="grid gap-2">
        <h3 className="text-ui-headline text-ink">配置步骤</h3>
        <ol className="grid list-decimal gap-1.5 pl-5 text-ink-2 marker:text-ink-2">
          {guide.steps.map((step) => (
            <li key={step}>{step}</li>
          ))}
        </ol>
      </section>
      {guide.access && (
        <section className="grid gap-2">
          <h3 className="text-ui-headline text-ink">谁能打开网站</h3>
          <p className="text-ink-2">{guide.access}</p>
        </section>
      )}
      {guide.caveat && (
        <section className="grid gap-2">
          <h3 className="text-ui-headline text-ink">注意</h3>
          <p className="text-ink-2">{guide.caveat}</p>
        </section>
      )}
    </div>
  );
}

function CertificateKeyDialog({
  provider,
  saved,
  onClose,
}: {
  provider: EdgeOneProvider;
  saved: boolean;
  onClose: () => void;
}) {
  const name = providerNames[provider];
  const guide = certificateKeyGuides[provider];
  const [secretId, setSecretId] = useState('');
  const [secretKey, setSecretKey] = useState('');
  const [copied, setCopied] = useState<'done' | 'failed' | null>(null);
  const [replacing, setReplacing] = useState(false);
  const cache = useQueryClient();
  const save = useMutation({
    mutationFn: () => deployClient.saveCertificateKey({ provider, secretId, secretKey }),
    onSuccess: (result) => {
      cache.setQueryData(credentialsKey, result.status);
      showToast({
        variant: 'success',
        title: '已保存腾讯云 API 密钥',
        description: `${name} 的自定义域名到「只差 HTTPS 证书」时，Delion Bot 会自动申请免费证书。`,
      });
    },
  });
  const remove = useMutation({
    mutationFn: () => deployClient.removeCertificateKey(provider),
    onSuccess: (next) => {
      cache.setQueryData(credentialsKey, next);
      showToast({ variant: 'success', title: '已移除腾讯云 API 密钥' });
      onClose();
    },
  });
  const open = useMutation({ mutationFn: () => deployClient.openCertificateKeyPage(provider) });
  const busy = save.isPending || remove.isPending;
  const ready = secretId.trim() && secretKey.trim();
  const typed = Boolean(secretId || secretKey);
  const editing = !saved || replacing || Boolean(save.data);
  const keepOpen = (event: Event) => {
    if (busy || typed) event.preventDefault();
  };
  const reset = () => (save.isError || save.isSuccess) && save.reset();
  const copy = () =>
    navigator.clipboard.writeText(certificatePolicy).then(
      () => setCopied('done'),
      () => setCopied('failed'),
    );
  return (
    <Dialog onOpenChange={(next) => !next && !busy && onClose()} open>
      <DialogContent onEscapeKeyDown={keepOpen} onInteractOutside={keepOpen} size="lg">
        <DialogHeader>
          <DialogTitle>{name} · 自动申请证书</DialogTitle>
          <DialogClose aria-label={`关闭 ${name} 证书密钥`} disabled={busy} />
        </DialogHeader>
        <DialogDescription>{guide.summary}</DialogDescription>
        {saved && !save.data && (
          <p className="mt-2 text-ui-callout text-ink">
            已保存腾讯云 API 密钥（为了安全不显示内容）。自定义域名到「只差 HTTPS 证书」时，Delion
            Bot 会用它自动申请免费证书。
            {replacing && ' 在下面填新的密钥，验证通过后替换它。'}
          </p>
        )}
        {editing && (
          <>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button onClick={() => open.mutate()} size="sm" type="button" variant="secondary">
                打开腾讯云访问管理
                <ArrowUpRightIcon />
              </Button>
              <Button onClick={() => void copy()} size="sm" type="button" variant="secondary">
                {copied === 'done' ? '已复制权限策略' : '复制权限策略'}
              </Button>
            </div>
            {open.error && <ErrorText>{errorMessage(open.error)}</ErrorText>}
            {copied === 'failed' && (
              <ErrorText>没能复制。策略内容是：{certificatePolicy.replace(/\s+/g, ' ')}</ErrorText>
            )}
            <GuideDetails guide={guide} />
          </>
        )}
        {!editing && remove.error && <ErrorText>{errorMessage(remove.error)}</ErrorText>}
        {!editing && (
          <DialogFooter>
            <Button disabled={busy} onClick={() => remove.mutate()} type="button" variant="ghost">
              {remove.isPending ? '正在移除…' : '移除密钥'}
            </Button>
            <Button disabled={busy} onClick={onClose} type="button" variant="secondary">
              关闭
            </Button>
            <Button
              disabled={busy}
              onClick={() => setReplacing(true)}
              type="button"
              variant="accent"
            >
              更换密钥
            </Button>
          </DialogFooter>
        )}
        {editing && (
          <form
            className="mt-4 grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              if (!busy && ready)
                save.mutate(undefined, {
                  onSuccess: (result) => {
                    if (!result.gaps.length) onClose();
                  },
                });
            }}
          >
            <Field label="SecretId">
              <Input
                aria-label={`${name} SecretId`}
                autoComplete="off"
                autoFocus
                disabled={busy}
                type="password"
                value={secretId}
                onChange={(event) => {
                  setSecretId(event.target.value);
                  reset();
                }}
              />
            </Field>
            <Field label="SecretKey">
              <Input
                aria-label={`${name} SecretKey`}
                autoComplete="off"
                disabled={busy}
                type="password"
                value={secretKey}
                onChange={(event) => {
                  setSecretKey(event.target.value);
                  reset();
                }}
              />
            </Field>
            {save.data && (
              <PermissionGaps result={save.data} subject="这个密钥" where="腾讯云访问管理里" />
            )}
            {save.error && <ErrorText>没有保存：{errorMessage(save.error)}</ErrorText>}
            <DialogFooter className="mt-0">
              <Button
                disabled={busy}
                onClick={() => (replacing && !save.data ? setReplacing(false) : onClose())}
                type="button"
                variant="secondary"
              >
                {save.data ? '完成' : '取消'}
              </Button>
              <Button disabled={busy || !ready} type="submit" variant="accent">
                {save.isPending ? '正在验证…' : '验证并保存'}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
