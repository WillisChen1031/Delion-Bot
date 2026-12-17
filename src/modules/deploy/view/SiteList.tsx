import { useState, type ReactNode } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { GlobeAltIcon } from '@heroicons/react/24/outline';
import { errorMessage } from '../../../core/protocol/contract';
import { ErrorText } from '../../../ui/Alert';
import { Button } from '../../../ui/Button';
import { Card } from '../../../ui/Card';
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
import { EmptyState } from '../../../ui/EmptyState';
import { formatBytes } from '../../../ui/format-bytes';
import { StatusPill } from '../../../ui/StatusPill';
import { showToast } from '../../../ui/Toast';
import { domainStateLabels, providerNames, type DeployedSite, type SiteAccess } from '../contract';
import { deployClient, sitesKey, useCredentialStatus, useSites } from './client';
import { DomainDialog } from './DomainDialog';

const dateFormat = new Intl.DateTimeFormat('zh-CN', {
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: '2-digit',
  minute: '2-digit',
});

function hostOf(url: string) {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function domainUrl(domain: string) {
  return /^https?:\/\//.test(domain) ? domain : `https://${domain}`;
}

function PlatformAddress({ preview, url }: { preview: boolean; url: string }) {
  return preview ? (
    <span className="text-ink">{hostOf(url)}</span>
  ) : (
    <a
      className="text-accent-ink underline-offset-4 hover:underline"
      href={url}
      rel="noreferrer"
      target="_blank"
    >
      {hostOf(url)}
    </a>
  );
}

const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });

const accessPill: Record<
  SiteAccess['kind'],
  { label: string; tone: 'green' | 'orange' | 'neutral' }
> = {
  public: { label: '任何人可打开', tone: 'green' },
  restricted: { label: '访客打不开', tone: 'orange' },
  preview: { label: '只能用预览链接', tone: 'orange' },
  regional: { label: '中国大陆打不开', tone: 'orange' },
  unchecked: { label: '未确认能否打开', tone: 'neutral' },
};

const isPreview = (site: DeployedSite) => site.lastState.access?.kind === 'preview';

const previewOnly = (site: DeployedSite) => isPreview(site) && !site.customDomain;

function shownAccess(site: DeployedSite) {
  const access = site.lastState.access;
  if (!access) return null;
  if (access.kind === 'preview' && site.customDomain)
    return {
      pill: { label: '自定义域名可打开', tone: 'green' as const },
      note: `访客用自定义域名 ${site.customDomain} 打开。EdgeOne 的默认域名仍然不能直接打开（会返回 401）。`,
    };
  return { pill: accessPill[access.kind], note: access.note };
}

function expiry(expiresAt: string | null) {
  return expiresAt ? `约 3 小时内有效，到 ${timeFormat.format(new Date(expiresAt))} 失效` : '';
}

async function copyLink(site: DeployedSite) {
  try {
    const link = await deployClient.copyLink(site.id);
    showToast(
      link.expiresAt
        ? { variant: 'success', title: '已复制预览链接', description: expiry(link.expiresAt) }
        : { variant: 'success', title: '已复制链接', description: link.url },
    );
  } catch (error) {
    showToast({
      variant: 'error',
      title: '复制失败',
      description: previewOnly(site) ? errorMessage(error) : `请手动复制：${site.url}`,
    });
  }
}

async function openPreview(site: DeployedSite) {
  try {
    const link = await deployClient.openPreview(site.id);
    showToast({ variant: 'success', title: '已打开预览链接', description: expiry(link.expiresAt) });
  } catch (error) {
    showToast({ variant: 'error', title: '没能打开预览链接', description: errorMessage(error) });
  }
}

function matches(site: DeployedSite, query: string) {
  const term = query.trim().toLocaleLowerCase();
  return (
    !term ||
    [
      site.name,
      site.url,
      site.customDomain ?? '',
      ...site.pendingDomains.map((entry) => entry.domain),
    ].some((value) => value.toLocaleLowerCase().includes(term))
  );
}

type SiteSort = 'modified' | 'name' | 'size';

const siteOrder: Record<SiteSort, (a: DeployedSite, b: DeployedSite) => number> = {
  modified: (a, b) => b.updatedAt.localeCompare(a.updatedAt),
  name: (a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }),
  size: (a, b) => b.lastState.totalBytes - a.lastState.totalBytes,
};

export function SiteList({
  empty,
  query = '',
  sort = 'modified',
  onOpenSettings,
}: {
  empty?: ReactNode;
  query?: string;
  sort?: SiteSort;
  onOpenSettings?: () => void;
}) {
  const sites = useSites();
  const [updating, setUpdating] = useState<DeployedSite | null>(null);
  const [removing, setRemoving] = useState<DeployedSite | null>(null);
  const [domains, setDomains] = useState<DeployedSite | null>(null);
  if (sites.error) return <ErrorText>{errorMessage(sites.error)}</ErrorText>;
  if (!sites.data) return null;
  if (!sites.data.length)
    return (
      empty ?? (
        <EmptyState
          description="让 Agent 把一个含 index.html 的目录发布到网站后，会显示在这里。"
          icon={GlobeAltIcon}
          title="还没有发布过网站"
        />
      )
    );
  const shown = sites.data.filter((site) => matches(site, query)).toSorted(siteOrder[sort]);
  if (!shown.length)
    return (
      <EmptyState
        description={`共 ${sites.data.length} 个网站，换个关键词试试。`}
        icon={GlobeAltIcon}
        title="没有符合条件的网站"
      />
    );
  return (
    <>
      <ul aria-label="已发布的网站" className="grid gap-3">
        {shown.map((site) => (
          <li key={site.id}>
            <SiteRow
              onDomains={() => setDomains(site)}
              onRemove={() => setRemoving(site)}
              onUpdate={() => setUpdating(site)}
              site={site}
            />
          </li>
        ))}
      </ul>
      {updating && (
        <RedeployDialog
          onClose={() => setUpdating(null)}
          onOpenSettings={onOpenSettings}
          site={updating}
        />
      )}
      {removing && <RemoveDialog onClose={() => setRemoving(null)} site={removing} />}
      {domains && <DomainDialog onClose={() => setDomains(null)} site={domains} />}
    </>
  );
}

function SiteRow({
  site,
  onUpdate,
  onDomains,
  onRemove,
}: {
  site: DeployedSite;
  onUpdate: () => void;
  onDomains: () => void;
  onRemove: () => void;
}) {
  const state = site.lastState;
  const size = formatBytes(state.totalBytes);
  const access = shownAccess(site);
  const preview = isPreview(site);
  const waiting = site.pendingDomains.filter((entry) => entry.domain !== site.customDomain);
  return (
    <Card className="grid min-w-0 gap-3 shadow-hairline" variant="surface">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <h3 className="min-w-0 truncate text-ui-headline text-ink">{site.name}</h3>
        <StatusPill size="sm" tone="neutral" dot={false}>
          {providerNames[site.provider]}
        </StatusPill>
        <StatusPill size="sm" tone="green">
          已发布
        </StatusPill>
        {access && (
          <StatusPill size="sm" tone={access.pill.tone}>
            {access.pill.label}
          </StatusPill>
        )}
        {state.findings.length > 0 && (
          <StatusPill size="sm" tone="orange">
            发布时含疑似敏感内容
          </StatusPill>
        )}
      </div>
      <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-ui-callout">
        <dt className="text-ink-2">网址</dt>
        <dd className="min-w-0 truncate">
          {site.customDomain ? (
            <a
              className="text-accent-ink underline-offset-4 hover:underline"
              href={domainUrl(site.customDomain)}
              rel="noreferrer"
              target="_blank"
            >
              {site.customDomain}
            </a>
          ) : (
            <PlatformAddress preview={preview} url={site.url} />
          )}
        </dd>
        {site.customDomain && (
          <>
            <dt className="text-ink-2">平台地址</dt>
            <dd className="min-w-0 truncate">
              <PlatformAddress preview={preview} url={site.url} />
            </dd>
          </>
        )}
        {access && (
          <>
            <dt className="text-ink-2">谁能打开</dt>
            <dd className="min-w-0 text-ink-2">{access.note}</dd>
          </>
        )}
        {waiting.length ? (
          <>
            <dt className="text-ink-2">{site.customDomain ? '待生效的域名' : '自定义域名'}</dt>
            <dd className="grid min-w-0 gap-0.5 text-ink-2">
              {waiting.map((entry) => (
                <span className="min-w-0 truncate" key={entry.domain}>
                  <span className="text-ink">{entry.domain}</span> ·{' '}
                  {domainStateLabels[entry.state]}
                  {site.customDomain || waiting.length > 1
                    ? ''
                    : entry.state === 'certificate'
                      ? '，证书好了以后网址改用它'
                      : '，生效后网址改用它'}
                </span>
              ))}
              {site.customDomain ? (
                <span>
                  网址仍是 {site.customDomain}，{waiting.length > 1 ? '这些域名' : '这个域名'}
                  生效后也能打开网站。
                </span>
              ) : (
                waiting.length > 1 && <span>先生效的那个会成为网址。</span>
              )}
            </dd>
          </>
        ) : (
          !site.customDomain && (
            <>
              <dt className="text-ink-2">自定义域名</dt>
              <dd className="min-w-0 text-ink-2">未绑定</dd>
            </>
          )
        )}
        <dt className="text-ink-2">最近部署</dt>
        <dd className="min-w-0 text-ink">
          {dateFormat.format(new Date(state.deployedAt))} · {state.fileCount} 个文件
          {size ? ` · ${size}` : ''}
        </dd>
        <dt className="text-ink-2">目录</dt>
        <dd className="min-w-0 truncate text-ink-2" title={site.workspaceDir}>
          {site.workspaceDir}
        </dd>
      </dl>
      <div className="flex flex-wrap gap-2">
        {previewOnly(site) && (
          <Button onClick={() => void openPreview(site)} size="sm" variant="secondary">
            打开预览链接
          </Button>
        )}
        <Button onClick={() => void copyLink(site)} size="sm" variant="secondary">
          {previewOnly(site) ? '复制预览链接' : '复制链接'}
        </Button>
        <Button onClick={onUpdate} size="sm" variant="secondary">
          更新
        </Button>
        <Button onClick={onDomains} size="sm" variant="secondary">
          自定义域名
        </Button>
        <Button onClick={onRemove} size="sm" variant="ghost">
          删除
        </Button>
      </div>
    </Card>
  );
}

function RedeployDialog({
  site,
  onClose,
  onOpenSettings,
}: {
  site: DeployedSite;
  onClose: () => void;
  onOpenSettings?: () => void;
}) {
  const cache = useQueryClient();
  const status = useCredentialStatus();
  const missing = status.data ? !status.data.configured[site.provider] : false;
  const preview = useQuery({
    queryKey: ['deploy', 'preview', site.id],
    queryFn: () => deployClient.preview(site.id),
    enabled: status.isSuccess && !missing,
    gcTime: 0,
    retry: false,
  });
  const redeploy = useMutation({
    mutationFn: () => deployClient.redeploy(site.id),
    onSuccess: async (next) => {
      await cache.invalidateQueries({ queryKey: sitesKey });
      showToast({ variant: 'success', title: `已更新 ${next.name}` });
      onClose();
    },
  });
  const plan = preview.data;
  const size = plan ? formatBytes(plan.totalBytes) : null;
  return (
    <Dialog onOpenChange={(open) => !open && !redeploy.isPending && onClose()} open>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>更新网站 {site.name}</DialogTitle>
          <DialogClose aria-label="关闭" disabled={redeploy.isPending} />
        </DialogHeader>
        <DialogDescription>
          用目录当前的内容覆盖 {providerNames[site.provider]} 上的这个网站。
        </DialogDescription>
        {missing && (
          <ErrorText className="mt-3">
            这台电脑上还没有 {providerNames[site.provider]} 的凭据。请先在「设置 ›
            网站发布」添加，再回来更新。
          </ErrorText>
        )}
        {preview.error && <ErrorText className="mt-3">{errorMessage(preview.error)}</ErrorText>}
        {!plan && !preview.error && !missing && (
          <p className="mt-3 text-ui-callout text-ink-2">正在检查目录…</p>
        )}
        {plan && (
          <dl className="mt-3 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-ui-callout">
            <dt className="text-ink-2">平台</dt>
            <dd>{providerNames[plan.provider]}</dd>
            <dt className="text-ink-2">操作</dt>
            <dd>覆盖已登记的站点 {plan.name}</dd>
            <dt className="text-ink-2">文件数</dt>
            <dd>{plan.fileCount}</dd>
            <dt className="text-ink-2">总大小</dt>
            <dd>{size ?? '0 B'}</dd>
            {plan.ignored.length > 0 && (
              <>
                <dt className="text-ink-2">已忽略</dt>
                <dd className="truncate">{plan.ignored.join('、')}</dd>
              </>
            )}
            {plan.findings.length > 0 && (
              <>
                <dt className="text-warning">疑似敏感内容</dt>
                <dd className="grid gap-0.5 text-warning">
                  {plan.findings.slice(0, 20).map((item) => (
                    <span className="truncate" key={`${item.path}:${item.rule}`}>
                      {item.path}（{item.rule}）
                    </span>
                  ))}
                  {plan.findings.length > 20 && <span>另有 {plan.findings.length - 20} 处</span>}
                </dd>
              </>
            )}
            <dt className="text-ink-2">公开范围</dt>
            <dd>{plan.access}</dd>
          </dl>
        )}
        {plan && plan.notices.length > 0 && (
          <ul className="mt-3 grid gap-1 text-ui-subhead text-ink-2">
            {plan.notices.map((notice) => (
              <li key={notice}>{notice}</li>
            ))}
          </ul>
        )}
        {redeploy.error && <ErrorText className="mt-3">{errorMessage(redeploy.error)}</ErrorText>}
        <DialogFooter>
          <Button disabled={redeploy.isPending} onClick={onClose} variant="secondary">
            取消
          </Button>
          {missing && onOpenSettings ? (
            <Button onClick={onOpenSettings} variant="accent">
              打开网站发布设置
            </Button>
          ) : (
            <Button
              disabled={!plan || redeploy.isPending}
              onClick={() => redeploy.mutate()}
              variant="accent"
            >
              {redeploy.isPending ? '正在发布…' : '确认发布'}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function RemoveDialog({ site, onClose }: { site: DeployedSite; onClose: () => void }) {
  const cache = useQueryClient();
  const remove = useMutation({
    mutationFn: (localOnly: boolean) => deployClient.remove({ id: site.id, localOnly }),
    onSuccess: async (result) => {
      await cache.invalidateQueries({ queryKey: sitesKey });
      showToast({ variant: 'success', title: result.message });
      onClose();
    },
  });
  const status = useCredentialStatus();
  const missing = status.data ? !status.data.configured[site.provider] : false;
  const failed = remove.isError && remove.variables === false;
  const localOnly = failed || missing;
  const platform = providerNames[site.provider];
  return (
    <ConfirmDialog
      busy={remove.isPending}
      confirmLabel={localOnly ? '仅从列表移除' : `在 ${platform} 上删除`}
      description={
        missing && !failed
          ? `这台电脑上还没有 ${platform} 的凭据，无法从 ${platform} 删除「${site.name}」。可以先在「设置 › 网站发布」添加凭据再来删除，或只把它从这里的列表移除，平台上的网站会继续在线。`
          : failed
            ? `${platform} 上的删除没有成功。可以稍后重试，或只把它从这里的列表移除，平台上的网站会继续在线，需要你到 ${platform} 控制台自己删除。`
            : `「${site.name}」会从 ${platform} 上删除并立即下线，链接随之失效。无法撤销，你本地的文件不受影响。`
      }
      destructive
      error={remove.error ? errorMessage(remove.error) : null}
      onConfirm={() => remove.mutate(localOnly)}
      onOpenChange={(open) => !open && !remove.isPending && onClose()}
      open
      title={failed ? '删除没有完成' : '删除这个网站？'}
    />
  );
}
