import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { sessionPermissionLabels } from '../../../../core/protocol/agent';
import { errorMessage } from '../../../../core/protocol/contract';
import {
  sessionPreferencesSchema,
  type SessionPreferences,
} from '../../../../core/protocol/session-preferences';
import { Button } from '../../../../ui/Button';
import { Input } from '../../../../ui/Input';
import { SegmentedControl } from '../../../../ui/SegmentedControl';
import { useChatDisplay, useSendShortcuts, alternateShortcut } from '../../../chat/view';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../../../../ui/Select';
import { SettingRow } from '../../../../ui/SettingRow';
import { SettingsGroup } from '../../../../ui/SettingsGroup';
import { Switch } from '../../../../ui/Switch';
import { Textarea } from '../../../../ui/Textarea';
import { showToast } from '../../../../ui/Toast';
import { llmClient } from '../client';

type NumberKey = {
  [K in keyof SessionPreferences]: SessionPreferences[K] extends number ? K : never;
}[keyof SessionPreferences];

function NumberRow({
  name,
  title,
  description,
  value,
  save,
}: {
  name: NumberKey;
  title: string;
  description: string;
  value: number;
  save: (patch: Partial<SessionPreferences>) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const schema = sessionPreferencesSchema.shape[name];
  return (
    <SettingRow settingId={name} title={title} description={description}>
      <Input
        type="number"
        aria-label={title}
        className="w-20 text-center tabular-nums"
        min={schema.minValue!}
        max={schema.maxValue!}
        step={1}
        value={draft ?? value}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur();
          if (event.key === 'Escape') setDraft(null);
        }}
        onBlur={(event) => {
          const next = event.currentTarget.valueAsNumber;
          setDraft(null);
          if (!schema.safeParse(next).success) {
            showToast({
              variant: 'error',
              title: `请输入 ${schema.minValue} 到 ${schema.maxValue} 之间的整数`,
            });
          } else if (next !== value) save({ [name]: next });
        }}
      />
    </SettingRow>
  );
}

export function ModelSetting({
  title,
  settingId,
  fallback,
  description,
  value: choice,
  disabled,
  onChange,
}: {
  title: string;
  settingId: string;
  fallback: string;
  description: string;
  value: SessionPreferences['defaultModel'];
  disabled: boolean;
  onChange: (value: SessionPreferences['defaultModel']) => void;
}) {
  const providers = useQuery({ queryKey: ['llm', 'providers'], queryFn: () => llmClient.list() });
  const models = (providers.data ?? [])
    .filter((provider) => provider.enabled)
    .flatMap((provider) =>
      provider.models.map((model) => ({
        label: provider.name + ' · ' + model,
        value: { providerId: provider.id, model },
      })),
    );
  const selected = models.findIndex(
    ({ value }) => value.providerId === choice?.providerId && value.model === choice.model,
  );

  return (
    <SettingRow
      settingId={settingId}
      title={title}
      description={
        providers.error
          ? errorMessage(providers.error)
          : choice && selected < 0
            ? choice.model +
              (settingId === 'default-model'
                ? ' 暂不可用，将跟随最近使用的模型。'
                : ' 暂不可用，请重新选择。')
            : description
      }
    >
      <Select
        disabled={disabled || !providers.data}
        value={choice && selected < 0 ? 'missing' : String(selected)}
        onValueChange={(index) => onChange(models[Number(index)]?.value ?? null)}
      >
        <SelectTrigger aria-label={title} className="max-w-52">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="-1">{fallback}</SelectItem>
          {choice && selected < 0 && (
            <SelectItem value="missing" disabled>
              {choice.model}
            </SelectItem>
          )}
          {models.map(({ label, value }, i) => (
            <SelectItem key={value.providerId + value.model} value={String(i)}>
              {label}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingRow>
  );
}

type SavePreferences = (
  patch: Partial<SessionPreferences>,
  options?: { onSuccess?: () => void },
) => void;

function ReviewRules({
  value,
  save,
  isPending,
}: {
  value: string;
  save: SavePreferences;
  isPending: boolean;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  return (
    <div className="grid gap-3 py-3.5" data-setting-id="review-rules">
      <h3 className="text-ui-body text-ink">自定义审查准则</h3>
      <Textarea
        aria-label="自定义审查准则"
        className="min-h-28 resize-y px-4 py-3"
        disabled={isPending}
        maxLength={2000}
        onChange={(event) => setDraft(event.target.value)}
        placeholder="输入需要长期应用的代码审查规则"
        rows={5}
        value={draft ?? value}
      />
      <Button
        className="justify-self-end"
        disabled={isPending || draft === null || draft === value}
        onClick={() =>
          save(
            { reviewRules: draft ?? value },
            {
              onSuccess: () => {
                setDraft(null);
                showToast({ variant: 'success', title: '已保存' });
              },
            },
          )
        }
        size="sm"
        variant="secondary"
      >
        保存
      </Button>
    </div>
  );
}

export function ConversationSection({
  data,
  save,
  isPending,
}: {
  data: SessionPreferences;
  save: SavePreferences;
  isPending: boolean;
}) {
  const display = useChatDisplay();
  const { queueKey, sendKey } = useSendShortcuts();
  const displayRow = (
    name: 'expandTrace' | 'showContext' | 'plainText',
    title: string,
    description?: string,
  ) => (
    <SettingRow settingId={name} title={title} description={description}>
      <Switch
        label={title}
        checked={display[name]}
        onChange={(value) => useChatDisplay.setState({ [name]: value })}
      />
    </SettingRow>
  );
  const questionRow = (
    name: 'questionPolicy' | 'goalQuestionPolicy' | 'planQuestionPolicy',
    title: string,
  ) => (
    <SettingRow
      settingId={name}
      title={title}
      description={
        {
          block: '暂停任务，等待你回答后再继续。',
          skip:
            name === 'goalQuestionPolicy'
              ? '最多等待 60 秒，未回复时按推荐选项或首项继续。'
              : '提问后立即继续独立工作，你可以稍后回答。',
          auto: '由 Agent 根据后续工作是否依赖回答决定是否等待。',
        }[data[name]]
      }
    >
      <SegmentedControl
        aria-label={title}
        options={sessionPreferencesSchema.shape.questionPolicy.options}
        value={data[name]}
        labels={{ block: '阻塞', skip: '跳过', auto: '自动' }}
        onChange={(value) => save({ [name]: value })}
      />
    </SettingRow>
  );
  const number = (name: NumberKey, title: string, description: string) => (
    <NumberRow name={name} title={title} description={description} value={data[name]} save={save} />
  );
  const toggle = (
    name: 'nativeDelete' | 'generateTitle' | 'stopCommands' | 'stopSubagents' | 'autoCompact',
    title: string,
    description: string,
  ) => (
    <SettingRow settingId={name} title={title} description={description}>
      <Switch
        label={title}
        checked={data[name]}
        disabled={isPending}
        onChange={(next) => save({ [name]: next })}
      />
    </SettingRow>
  );
  return (
    <>
      <SettingsGroup title="会话管理" settingId="conversation">
        {displayRow(
          'expandTrace',
          '默认展开执行过程',
          '展开对话中的思考与工具执行分组，仍可单独折叠。',
        )}
        {displayRow('showContext', '显示上下文窗口使用情况')}
        {displayRow(
          'plainText',
          '纯文本编辑器',
          '编写和查看自己的消息时保留 Markdown 原文，普通链接仍显示为标签。',
        )}
        <SettingRow
          title="Agent 命令 Shell"
          settingId="shell"
          description="仅对新建的本地会话生效，已有会话保留原设置。"
        >
          <Select
            value={data.shell}
            disabled={isPending}
            onValueChange={(value) =>
              save({ shell: sessionPreferencesSchema.shape.shell.parse(value) })
            }
          >
            <SelectTrigger aria-label="Agent 命令 Shell">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">自动选择</SelectItem>
              {window.delionBot?.platform === 'win32' ? (
                <>
                  <SelectItem value="cmd">cmd.exe</SelectItem>
                  <SelectItem value="powershell">Windows PowerShell</SelectItem>
                </>
              ) : (
                <>
                  <SelectItem value="bash">Bash</SelectItem>
                  <SelectItem value="sh">sh</SelectItem>
                </>
              )}
            </SelectContent>
          </Select>
        </SettingRow>
        {number(
          'subagentLimit',
          '子 Agent 并发上限',
          '每个会话可同时运行的子 Agent 数量，仍受「内置能力」中的全局上限约束。',
        )}
        <ModelSetting
          title="默认模型"
          settingId="default-model"
          fallback="跟随最近使用"
          description="已选择模型的会话保留原设置。"
          value={data.defaultModel}
          disabled={isPending}
          onChange={(defaultModel) => save({ defaultModel })}
        />
        <SettingRow
          settingId="default-permission"
          title="默认权限"
          description="完全访问需要在会话中单独确认。"
        >
          <Select
            disabled={isPending}
            value={data.permission}
            onValueChange={(value) =>
              save({ permission: sessionPreferencesSchema.shape.permission.parse(value) })
            }
          >
            <SelectTrigger aria-label="默认权限">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {sessionPreferencesSchema.shape.permission.options.map((mode) => (
                <SelectItem key={mode} value={mode}>
                  {sessionPermissionLabels[mode]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </SettingRow>
        {toggle(
          'generateTitle',
          '自动生成标题',
          '使用模型概括首条消息。关闭后直接使用消息开头，节省一次请求。',
        )}
      </SettingsGroup>
      <SettingsGroup title="偏好设置">
        <SettingRow
          title="发送快捷键"
          settingId="send-key"
          description={sendKey === 'Enter' ? '按 Shift+Enter 换行。' : '按 Enter 换行。'}
        >
          <Select
            value={sendKey}
            onValueChange={(value) =>
              useSendShortcuts.setState({ sendKey: value === 'Enter' ? 'Enter' : 'Ctrl+Enter' })
            }
          >
            <SelectTrigger aria-label="发送快捷键">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="Enter">按 Enter 键</SelectItem>
              <SelectItem value="Ctrl+Enter">按 Ctrl+Enter 键</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          title="跟进消息行为"
          settingId="follow-up"
          description={`任务运行时，排队等待或立即插入当前任务。按 ${alternateShortcut(sendKey)} 可单次反转。`}
        >
          <SegmentedControl
            aria-label="跟进消息行为"

            options={['queue', 'insert'] as const}
            labels={{ queue: '排队', insert: '立即发送' }}
            value={queueKey === 'Enter' ? 'queue' : 'insert'}
            onChange={(mode) =>
              useSendShortcuts.setState({ queueKey: mode === 'queue' ? 'Enter' : 'Ctrl+Enter' })
            }
          />
        </SettingRow>
        {toggle(
          'autoCompact',
          '自动压缩上下文',
          '接近上下文上限时总结早期消息。关闭后需手动压缩，超出上限时请求可能失败。',
        )}
        {number('keepRecentTokens', '保留近期内容', '压缩时尽量保留的最近消息量，单位为 token。')}
        {number('retries', '自动重试次数', '模型请求遇到临时错误时重试。设为 0 关闭会话层重试。')}
        {data.retries > 0 &&
          number('retryDelay', '首次重试等待时间', '单位为秒，后续重试逐次延长。')}
        {data.retries > 0 &&
          number(
            'retryAfterLimit',
            '服务端要求等待的上限',
            '限流时按服务端要求的时间重试，最长等这么久，单位为秒。',
          )}

        {number(
          'goalRounds',
          '目标轮数上限',
          '新目标和达到上限后手动追加的轮数。自动继续会消耗模型额度。',
        )}
        {number(
          'backgroundLimit',
          '单会话后台任务上限',
          '后台命令和后台子 Agent 共享额度，降低上限不会中断已运行的任务。',
        )}
        {toggle(
          'stopSubagents',
          '停止回答时停止后台子 Agent',
          '同时停止当前会话派出的后台子 Agent。',
        )}
        {toggle(
          'stopCommands',
          '停止回答时停止后台命令',
          '同时中断当前会话启动的后台命令，包括开发服务器。',
        )}
        {number(
          'backgroundTimeout',
          '后台命令运行时长上限',
          '单位为分钟，到时停止命令并记为失败，包括开发服务器。只对之后启动的命令生效。',
        )}
        {number(
          'outputRateLimit',
          '命令输出速率上限',
          '单位为 MiB，一秒内输出超过这个量时停止命令和它的子进程。',
        )}
        {number(
          'outputLimit',
          '命令输出总量上限',
          '单位为 MiB，累计输出超过这个量时停止命令，后台日志也最多保存这么多。',
        )}
      </SettingsGroup>
      <SettingsGroup
        title="提问设置"
        description="仅用于普通提问。计划确认和操作审批仍需单独处理。"
      >
        {questionRow('questionPolicy', '全局默认')}
        {questionRow('goalQuestionPolicy', '目标模式')}
        {questionRow('planQuestionPolicy', '计划模式')}
      </SettingsGroup>
      <SettingsGroup
        title="代码审查"
        description="自定义内置代码审查指令的执行方式与审查准则"
        settingId="code-review"
      >
        <SettingRow settingId="review-mode" title="审查方式">
          <Select
            disabled={isPending}
            value={data.reviewMode}
            onValueChange={(value) =>
              save({ reviewMode: sessionPreferencesSchema.shape.reviewMode.parse(value) })
            }
          >
            <SelectTrigger aria-label="审查方式">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="inline">当前会话</SelectItem>
              <SelectItem value="subagent">子 Agent</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          settingId="changes-card"
          title="对话流审查卡片"
          description="调整对话流审查卡片是否显示被修改的文件"
        >
          <Select
            value={display.changesCard}
            onValueChange={(value) =>
              useChatDisplay.setState({ changesCard: value === 'compact' ? 'compact' : 'detailed' })
            }
          >
            <SelectTrigger aria-label="对话流审查卡片">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="compact">简约</SelectItem>
              <SelectItem value="detailed">详细</SelectItem>
            </SelectContent>
          </Select>
        </SettingRow>
        <ReviewRules value={data.reviewRules} save={save} isPending={isPending} />
      </SettingsGroup>
      <SettingsGroup title="文件删除">
        {toggle(
          'nativeDelete',
          '使用原生删除工具',
          '默认将本地文件移至回收站。开启后，内置删除工具可永久删除文件。远程文件和 Shell 命令仍按原有权限处理。',
        )}
      </SettingsGroup>
    </>
  );
}
