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
import { StatusPill } from '../../../ui/StatusPill';
import { showToast } from '../../../ui/Toast';
import { domainName, providerNames, type DeployedSite, type DomainBinding } from '../contract';
import { deployClient } from './client';

const statePill: Record<
  DomainBinding['state'],
  { label: string; tone: 'green' | 'orange' | 'red' }
> = {
  active: { label: '已生效', tone: 'green' },
  pending: { label: '等待解析', tone: 'orange' },
  failed: { label: '验证失败', tone: 'red' },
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

export function DomainDialog({ site, onClose }: { site: DeployedSite; onClose: () => void }) {
  const platform = providerNames[site.provider];
  const [domain, setDomain] = useState('');
  const [confirming, setConfirming] = useState(false);
  const options = useQuery({
    queryKey: ['deploy', 'domains', site.id],
    queryFn: () => deployClient.domainOptions(site.id),
    gcTime: 0,
    retry: false,
  });
  const bind = useMutation({
    mutationFn: (name: string) => deployClient.bindDomain({ id: site.id, domain: name }),
    onSuccess: async (binding) => {
      setConfirming(false);
      setDomain('');
      showToast({
        variant: binding.state === 'failed' ? 'error' : 'success',
        title: `${binding.domain}：${statePill[binding.state].label}`,
        description: binding.note,
      });
      await options.refetch();
    },
  });
  const parsed = domainName.safeParse(domain);
  const data = options.data;
  const edgeone = site.provider === 'edgeone' || site.provider === 'edgeone-china';
  return (
    <>
      <Dialog onOpenChange={(open) => !open && !bind.isPending && onClose()} open>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{site.name} 的自定义域名</DialogTitle>
            <DialogClose aria-label="关闭" disabled={bind.isPending} />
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
                        <Button
                          disabled={choice.binding === 'unsupported' || bind.isPending}
                          onClick={() => setDomain(`www.${choice.domain}`)}
                          size="sm"
                          title={choice.note}
                          variant="secondary"
                        >
                          {choice.domain}
                        </Button>
                        <span className="min-w-0 truncate text-ui-subhead text-ink-2">
                          {bindingLabel[choice.binding]} · {choice.note}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
                {!data.choices.length && !data.lookupErrors.length && (
                  <p className="text-ui-callout text-ink-2">
                    没在已配置的平台账号里查到域名，可以直接输入要用的域名。
                  </p>
                )}
                {data.lookupErrors.map((error) => (
                  <p className="text-ui-subhead text-warning" key={error.provider}>
                    {providerNames[error.provider]}：{error.message}
                  </p>
                ))}
              </section>
              <Field
                error={domain && !parsed.success ? parsed.error.issues[0]?.message : undefined}
                hint={data.rules.join(' ')}
                label="要绑定的域名"
              >
                <Input
                  autoComplete="off"
                  disabled={bind.isPending}
                  placeholder="blog.example.com"
                  value={domain}
                  onChange={(event) => {
                    setDomain(event.target.value);
                    bind.reset();
                  }}
                />
              </Field>
            </div>
          )}
          {bind.error && !confirming && (
            <ErrorText className="mt-3">{errorMessage(bind.error)}</ErrorText>
          )}
          <DialogFooter>
            <Button
              disabled={!data || options.isFetching || bind.isPending}
              onClick={() => void options.refetch()}
              variant="secondary"
            >
              {options.isFetching && data ? '正在检查…' : '重新检查'}
            </Button>
            <Button
              disabled={!data || !parsed.success || bind.isPending}
              onClick={() => setConfirming(true)}
              variant="accent"
            >
              绑定
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      {confirming && parsed.success && (
        <ConfirmDialog
          busy={bind.isPending}
          confirmLabel="绑定"
          description={`会在 ${platform} 上把 ${parsed.data} 指向 ${site.name}，生效后任何人都能通过它打开网站。${edgeone ? '加速区域含中国大陆时，这个域名必须已完成工信部备案，否则平台会拒绝。' : ''}${site.provider === 'cloudflare' ? '域名要在这个 Cloudflare 账号里且已生效。' : '域名的 DNS 不在这个平台时，绑定后要到 DNS 服务商添加给出的记录。'}`}
          error={bind.error ? errorMessage(bind.error) : null}
          onConfirm={() => bind.mutate(parsed.data)}
          onOpenChange={(open) => !open && !bind.isPending && setConfirming(false)}
          open
          title="绑定自定义域名"
        />
      )}
    </>
  );
}
