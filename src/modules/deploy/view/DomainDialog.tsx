import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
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
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../../../ui/Select';
import { StatusPill } from '../../../ui/StatusPill';
import { showToast } from '../../../ui/Toast';
import {
  checkedPlaces,
  checkSummary,
  composeDomain,
  domainName,
  domainStateLabels,
  noConflicts,
  providerNames,
  subdomainName,
  takesOtherApex,
  type DeployedSite,
  type DomainBinding,
  type DomainCheck,
  type DomainTarget,
} from '../contract';
import { deployClient } from './client';

const statePill: Record<
  DomainBinding['state'],
  { label: string; tone: 'green' | 'orange' | 'red' }
> = {
  active: { label: domainStateLabels.active, tone: 'green' },
  certificate: { label: domainStateLabels.certificate, tone: 'orange' },
  pending: { label: domainStateLabels.pending, tone: 'orange' },
  failed: { label: domainStateLabels.failed, tone: 'red' },
};

const bindingLabel = { auto: '自动解析', manual: '需手动加记录', unsupported: '不能用' } as const;

function Bound({ binding }: { binding: DomainBinding }) {
  return (
    <li className="grid gap-1">
      <div className="flex min-w-0 items-center gap-2">
        <span className="min-w-0 truncate text-ui-body text-ink">{binding.domain}</span>
        <StatusPill size="sm" tone={statePill[binding.state].tone}>
          {statePill[binding.state].label}
        </StatusPill>
      </div>
      <p className="text-ui-subhead text-ink-2">{binding.note}</p>
      {binding.records.length > 0 && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)_minmax(0,2fr)] gap-x-3 gap-y-1 rounded-control bg-inset p-2 font-mono text-ui-subhead">
          {binding.records.map((record) => (
            <div className="contents" key={`${record.type}:${record.name}:${record.value}`}>
              <dt className="text-ink-2">{record.type}</dt>
              <dd className="min-w-0 break-all text-ink">{record.name}</dd>
              <dd className="min-w-0 break-all text-ink select-text">{record.value}</dd>
            </div>
          ))}
        </dl>
      )}
    </li>
  );
}

function Conflicts({ check }: { check: DomainCheck }) {
  const blocking = check.conflicts.some((conflict) => conflict.blocking);
  return (
    <ul className="grid gap-1">
      <li className="text-ui-subhead text-ink-2">
        {blocking ? checkedPlaces(check.checked) : noConflicts(check.checked)}
      </li>
      {check.conflicts.map((conflict) => (
        <li
          className={
            conflict.blocking ? 'text-ui-subhead text-danger' : 'text-ui-subhead text-warning'
          }
          key={conflict.message}
        >
          {conflict.message}
        </li>
      ))}
    </ul>
  );
}

const otherApex = 'other';

export function DomainDialog({ site, onClose }: { site: DeployedSite; onClose: () => void }) {
  const platform = providerNames[site.provider];
  const [picked, setPicked] = useState('');
  const [typedApex, setTypedApex] = useState('');
  const [subdomain, setSubdomain] = useState('');
  const [confirming, setConfirming] = useState(false);
  const options = useQuery({
    queryKey: ['deploy', 'domains', site.id],
    queryFn: () => deployClient.domainOptions(site.id),
    gcTime: 0,
    retry: false,
  });
  const inspect = useMutation({
    mutationFn: (target: DomainTarget) => deployClient.checkDomain({ id: site.id, ...target }),
    onSuccess: (check) => {
      if (!check.conflicts.some((conflict) => conflict.blocking)) setConfirming(true);
    },
  });
  const bind = useMutation({
    mutationFn: (target: DomainTarget) => deployClient.bindDomain({ id: site.id, ...target }),
    onSuccess: async (binding) => {
      setConfirming(false);
      setSubdomain('');
      inspect.reset();
      showToast({
        variant: binding.state === 'failed' ? 'error' : 'success',
        title: `${binding.domain}：${statePill[binding.state].label}`,
        description: binding.note,
      });
      await options.refetch();
    },
  });
  const data = options.data;
  const usable = data?.choices.filter((choice) => choice.binding !== 'unsupported') ?? [];
  const allowOther = takesOtherApex(site.provider);
  const typing = !usable.length || (allowOther && picked === otherApex);
  const apex = typing
    ? typedApex.trim().toLowerCase()
    : usable.some((choice) => choice.domain === picked)
      ? picked
      : (usable[0]?.domain ?? '');
  const apexValid = domainName.safeParse(apex).success;
  const sub = subdomainName.safeParse(subdomain);
  const target = apexValid && sub.success ? { apex, subdomain: sub.data } : null;
  const busy = inspect.isPending || bind.isPending;
  const edgeone = site.provider === 'edgeone' || site.provider === 'edgeone-china';
  const reset = () => {
    inspect.reset();
    bind.reset();
  };
  return (
    <>
      <Dialog onOpenChange={(open) => !open && !busy && onClose()} open>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{site.name} 的自定义域名</DialogTitle>
            <DialogClose aria-label="关闭" disabled={busy} />
          </DialogHeader>
          <DialogDescription>
            在 {platform} 上把你自己的域名指向这个网站，原来的网址继续可用。
          </DialogDescription>
          {options.error && <ErrorText className="mt-3">{errorMessage(options.error)}</ErrorText>}
          {!data && !options.error && (
            <p className="mt-3 text-ui-callout text-ink-2">正在查询域名…</p>
          )}
          {data && (
            <div className="mt-3 grid gap-4">
              <section className="grid gap-2">
                <h4 className="text-ui-callout text-ink-2">已绑定</h4>
                {data.bound.length ? (
                  <ul className="grid gap-3">
                    {data.bound.map((binding) => (
                      <Bound binding={binding} key={binding.domain} />
                    ))}
                  </ul>
                ) : (
                  <p className="text-ui-callout text-ink-2">还没有绑定自定义域名。</p>
                )}
              </section>
              <section className="grid gap-2">
                <h4 className="text-ui-callout text-ink-2">账号里查到的域名</h4>
                {data.choices.length > 0 && (
                  <ul className="grid gap-1">
                    {data.choices.map((choice) => (
                      <li className="flex min-w-0 items-center gap-2" key={choice.domain}>
                        <span className="shrink-0 text-ui-body text-ink">{choice.domain}</span>
                        <span
                          className="min-w-0 truncate text-ui-subhead text-ink-2"
                          title={choice.note}
                        >
                          {bindingLabel[choice.binding]} · {choice.note}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {!data.choices.length && !data.lookupErrors.length && (
                  <p className="text-ui-callout text-ink-2">没在已配置的平台账号里查到域名。</p>
                )}
                {edgeone && (
                  <p className="text-ui-subhead text-ink-2">
                    EdgeOne 的令牌列不出 EdgeOne
                    账号里的域名，这里只有其他平台查到的。要用的主域名不在这里，就
                    {usable.length ? '在「主域名」里选「其他主域名」' : '在下面的「主域名」里'}
                    填写。
                  </p>
                )}
                {data.lookupErrors.map((error) => (
                  <p className="text-ui-subhead text-warning" key={error.provider}>
                    {providerNames[error.provider]}：{error.message}
                  </p>
                ))}
              </section>
              {(usable.length > 1 || (usable.length > 0 && allowOther)) && (
                <Field label="主域名">
                  <Select
                    disabled={busy}
                    onValueChange={(next) => {
                      setPicked(next);
                      reset();
                    }}
                    value={typing ? otherApex : apex}
                  >
                    <SelectTrigger aria-label="主域名" className="w-full">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {usable.map((choice) => (
                        <SelectItem key={choice.domain} value={choice.domain}>
                          {choice.domain}
                        </SelectItem>
                      ))}
                      {allowOther && <SelectItem value={otherApex}>其他主域名</SelectItem>}
                    </SelectContent>
                  </Select>
                </Field>
              )}
              {typing && (
                <Field
                  error={typedApex && !apexValid ? '主域名格式不对，例如 example.com。' : undefined}
                  hint={
                    usable.length
                      ? '填不在上面列表里的主域名，例如 example.com。DNS 不在这个平台时，绑定后要到管理 DNS 的地方加平台给出的记录。'
                      : '没在平台账号里查到能用的域名，填你自己的主域名。'
                  }
                  label={usable.length ? '其他主域名' : '主域名'}
                >
                  <Input
                    aria-label={usable.length ? '其他主域名' : '主域名'}
                    autoComplete="off"
                    disabled={busy}
                    placeholder="example.com"
                    value={typedApex}
                    onChange={(event) => {
                      setTypedApex(event.target.value);
                      reset();
                    }}
                  />
                </Field>
              )}
              <Field
                error={subdomain && !sub.success ? sub.error.issues[0]?.message : undefined}
                hint={`填子域名，例如 www 或 blog；要绑定主域名本身就填 @。${data.rules.join(' ')}`}
                label="子域名"
              >
                <div className="flex min-w-0 items-center gap-1.5">
                  <Input
                    aria-label="子域名"
                    autoComplete="off"
                    className="min-w-0 flex-1"
                    disabled={busy || !apexValid}
                    placeholder="www"
                    value={subdomain}
                    onChange={(event) => {
                      setSubdomain(event.target.value);
                      reset();
                    }}
                  />
                  <span className="shrink-0 text-ui-body text-ink-2">
                    {apexValid ? `.${apex}` : ''}
                  </span>
                </div>
              </Field>
              {target && (
                <p className="text-ui-subhead text-ink-2">要绑定的域名：{composeDomain(target)}</p>
              )}
              {inspect.data && !confirming && <Conflicts check={inspect.data} />}
            </div>
          )}
          {inspect.error && <ErrorText className="mt-3">{errorMessage(inspect.error)}</ErrorText>}
          {bind.error && !confirming && (
            <ErrorText className="mt-3">{errorMessage(bind.error)}</ErrorText>
          )}
          <DialogFooter>
            <Button
              disabled={!data || options.isFetching || busy}
              onClick={() => void options.refetch()}
              variant="secondary"
            >
              {options.isFetching && data ? '正在检查…' : '重新检查'}
            </Button>
            <Button
              disabled={!data || !target || busy}
              onClick={() => target && inspect.mutate(target)}
              variant="accent"
            >
              {inspect.isPending ? '正在查冲突…' : '绑定'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {confirming && target && inspect.data && (
        <ConfirmDialog
          busy={bind.isPending}
          confirmLabel="绑定"
          description={`会在 ${platform} 上把 ${inspect.data.domain} 指向 ${site.name}，生效后任何人都能通过它打开网站。${edgeone ? '加速区域含中国大陆时，这个域名必须已完成工信部备案，否则平台会拒绝。' : ''}${site.provider === 'cloudflare' ? '域名要在这个 Cloudflare 账号里且已生效。' : '域名的 DNS 不在这个平台时，绑定后要到 DNS 服务商添加给出的记录。'}${checkSummary(inspect.data)}`}
          error={bind.error ? errorMessage(bind.error) : null}
          onConfirm={() => bind.mutate(target)}
          onOpenChange={(open) => !open && !bind.isPending && setConfirming(false)}
          open
          title="绑定自定义域名"
        />
      )}
    </>
  );
}
