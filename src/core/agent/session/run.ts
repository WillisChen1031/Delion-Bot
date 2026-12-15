import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';
import { isFinalReply } from '../../protocol/chat-turn';
import {
  agentContract,
  type AgentToolResult,
  type ChatAskInput,
  type ChatQueuedDraft,
  type PermissionMode,
  type RunStatus,
  type TaskNoticeDetails,
  type WorkspaceChat,
} from '../../protocol/agent';
import { chatInputLabel, joinChatInputs } from '../../protocol/chat-input';
import {
  askUserTool,
  questionPolicyPrompt,
  type QuestionPolicy,
} from '../../capabilities/ask-user';
import { MCP_INVOKE_TOOL, TOOL_SEARCH_TOOL } from '../../capabilities/tool-search';
import { planReview } from '../plan-mode';
import { emit, hostPorts } from '../../ports';
import * as changes from '../changes';
import * as chatFiles from '../chat-files';
import * as projectHistory from '../project-capture';
import { foreignChatPath } from '../chat-paths';
import { agentEnvironment } from '../environment';
import { chatAttachmentView, releaseChatAttachments } from '../media';
import { openPiSession, summarizePreferences } from '../pi';
import { RUNAWAY_STOP_AFTER } from '../runaway-guard';
import { personalization, savePersonalization } from '../instruction';
import { usableLlmProviders } from '../providers';
import { taskTool, type SubagentResult } from '../subagent';
import {
  stopAllTasks,
  stopSessionTasks,
  disposeSessionTasks,
  markTaskNotified,
  runningTasks,
  taskControls,
  type TaskNotice,
  type TaskParent,
} from '../tasks';
import {
  live,
  liveProjection,
  liveSteps,
  liveThinking,
  publishedMessages,
  publishedRevisions,
  type Live,
  type Run,
} from './live';
import {
  encodeMeta,
  entryTurnId,
  projectLiveMessages,
  projectMessages,
  publish,
  queuedTexts,
  snapshot,
  thinkingKey,
  thinkingTimes,
  toolOutput,
  usageOf,
  visibleToolCall,
  withoutToolImages,
  COMPACTION_DETAILS,
  TASK_NOTICE,
  THINKING_TIME,
  splitMeta,
  textOf,
} from './projection';
import { composePrompt } from './prompt';
import { fullAccess, resolvePolicy, type ExecutionMode } from '../sandbox/mode';
import { permissionGates } from '../sandbox/permission-gates';
import { gatedTools } from '../sandbox/approve-tool';
import {
  isRemoteSession,
  defaultModelChoice,
  readPermissionMode,
  readySelection,
  sessionPreferences,
  row,
  modelAutoCompaction,
  storeActivity,
  storeModel,
  storeSessionFile,
  storeTitle,
  writePermissionMode,
} from './store';
import { generateSessionTitles } from './title';
import { addPendingInput, pendingInputIds, removePendingInput, takePendingInputs } from './inputs';
import { repairDanglingToolResults } from './repair';
import { beginTurn, interruptRunningTurns, settleTurn } from './turns';
import { recordTaskCompletion } from './task-history';
import { GOAL_ROUND, goalTools, restoredGoal, saveGoal } from './goal';
import { goalPrompt } from './goal-prompt';

const openingSessions = new Map<string, Promise<Live>>();

export function sessionOpening(id: string): boolean {
  return openingSessions.has(id);
}

function chatActor(id: string): chatFiles.AgentActor | null {
  const turnId = live.get(id)?.run?.id;
  if (!turnId) return null;
  const parentId = row(id).parent_id;
  const parentTurnId = parentId ? live.get(parentId)?.run?.id : undefined;
  return { kind: 'agent', sessionId: id, turnId, ...(parentTurnId && { parentTurnId }) };
}

export function ensureLive(id: string): Promise<Live> {
  if (row(id).archived) return Promise.reject(new Error('请先恢复已归档的会话'));
  const existing = live.get(id);
  if (existing) return Promise.resolve(existing);
  const pending = openingSessions.get(id);
  if (pending) return pending;
  const opening = openLive(id).finally(() => openingSessions.delete(id));
  openingSessions.set(id, opening);
  return opening;
}

async function openLive(id: string): Promise<Live> {
  const meta = row(id);
  const choice = readySelection(meta);
  const { selection } = choice;
  if (!choice.stored) storeModel(id, selection.provider.id, selection.model, selection.effort);
  const plan = resolvePolicy(meta);
  const cwd = plan.cwd;
  const delegates = !meta.parent_id;
  const remote = meta.project_id ? hostPorts().projects.remoteOf(meta.project_id) : null;
  const chatOwner = meta.project_id === null ? (meta.parent_id ?? id) : null;
  const projectOwner = remote ? null : meta.project_id;
  const parent: TaskParent = {
    id,
    permissionOwner: meta.parent_id ?? id,
    get backgroundLimit() {
      return sessionPreferences().backgroundLimit;
    },
    get commandLimits() {
      return sessionPreferences();
    },
    publish: () => publish(id),
    deliver: (notice, wake) => deliverTaskNotice(id, notice, wake),
    recordCompletion: (task) => recordTaskCompletion(id, task),
    ...(chatOwner && {
      trackCommand: () => {
        const actor = chatActor(id);
        return actor ? chatFiles.openChatWindow(chatOwner, actor, false) : undefined;
      },
    }),
    ...(projectOwner && {
      trackCommand: () => {
        const actor = chatActor(id);
        return actor ? projectHistory.openProjectWindow(projectOwner, actor) : undefined;
      },
    }),
  };
  const options = await agentEnvironment().sessionOptions(meta.project_id, plan.cwd, {
    sessionId: id,
    taskParent: parent,
  });
  const review = planReview(id);
  const questionPolicy = (): QuestionPolicy => {
    const prefs = sessionPreferences();
    if (live.get(id)?.goal?.status === 'active')
      return prefs.goalQuestionPolicy === 'skip' ? 'goal-skip' : prefs.goalQuestionPolicy;
    return readPermissionMode(id) === 'plan' ? prefs.planQuestionPolicy : prefs.questionPolicy;
  };
  const extraTools = (mode: ExecutionMode) => {
    const tools = taskControls(parent);
    if (delegates) {
      const task = taskTool(parent, cwd, runSubagent, mode !== 'full');
      tools.push(
        ...gatedTools(permissionGates.subagent[mode], task, id, '启动子 Agent'),
        askUserTool(questionPolicy),
        review.tool,
        ...goalTools(id),
      );
    }
    return tools;
  };
  const { permissions } = options;
  const session = await openPiSession({
    cwd: plan.cwd,
    file: existsSync(meta.file) ? meta.file : undefined,
    selection,
    ...options,
    questionPrompt: delegates ? () => questionPolicyPrompt(questionPolicy()) : undefined,
    goalPrompt: () => {
      const current = live.get(id);
      const goal = current?.goal;
      if (current?.run) current.run.goalAtRequest = goal;
      return goal?.status === 'active' ? goalPrompt(goal) : undefined;
    },
    customTools: [...options.customTools, ...extraTools(permissions?.mode ?? plan.mode)],
    ...(permissions && {
      permissions: {
        ...permissions,
        beforeRequest: review.beforeRequest,
        stableTools: [...permissions.stableTools, ...extraTools('full')],
        loadTools: async (mode) => [...(await permissions.loadTools(mode)), ...extraTools(mode)],
      },
    }),
    ...(meta.parent_id ? { parentSession: row(meta.parent_id).file } : {}),
    retryAfterLimit: () => sessionPreferences().retryAfterLimit,
    onRunaway: (toolName) => {
      const run = live.get(id)?.run;
      if (run) run.runaway = toolName;
    },
    beforeTool: async (call) => {
      if (chatOwner && foreignChatPath(JSON.stringify(call.input), chatOwner))
        return 'This path belongs to another chat session. Use the directories listed for this chat.';
      await live.get(id)?.run?.captured;
      if ([MCP_INVOKE_TOOL, TOOL_SEARCH_TOOL, 'run_code'].includes(call.toolName)) return;
      const actor = (chatOwner || projectOwner) && chatActor(id);
      if (actor && chatOwner) await chatFiles.beginChatTool(chatOwner, actor, call);
      if (actor && projectOwner)
        await projectHistory.beginProjectTool(projectOwner, cwd, actor, call);
      return undefined;
    },
    ...(chatOwner && {
      afterTool: (toolCallId) => chatFiles.endChatTool(id, toolCallId),
    }),
    ...(projectOwner && {
      afterTool: (toolCallId) => projectHistory.endProjectTool(id, toolCallId),
    }),
  });
  if (row(id).archived) {
    session.dispose();
    throw new Error('请先恢复已归档的会话');
  }
  repairDanglingToolResults(session.sessionManager);
  if (session.sessionFile && session.sessionFile !== meta.file)
    storeSessionFile(id, session.sessionFile);
  const entry: Live = {
    goal: restoredGoal(session.sessionManager),
    session,
    cwd,
    providerId: selection.provider.id,
    unsubscribe: () => {},
  };
  const finishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (context, signal) => {
    const notices = entry.run ? undeliveredNotices(entry.run) : [];
    for (const notice of notices)
      await session.sendCustomMessage(noticeMessage(notice), { triggerTurn: false });
    const decision = (await finishTurn?.(context, signal)) ?? undefined;
    if (decision?.action === 'end') return decision;
    if (notices.length) return { action: 'continue' };
    const goal = entry.goal;
    if (
      goal?.status !== 'active' ||
      !entry.run ||
      entry.run.cancelled ||
      signal?.aborted ||
      decision ||
      context.toolResults.length ||
      context.message.stopReason !== 'stop' ||
      session.agent.peekQueuedMessages().length
    )
      return decision;
    if (goal.rounds >= goal.maxRounds) {
      saveGoal(entry, {
        ...goal,
        status: 'blocked',
        reason: '已达自动执行上限。点击继续可追加执行额度。',
      });
      return;
    }
    saveGoal(entry, { ...goal, rounds: goal.rounds + 1 });
    await session.sendCustomMessage(goalRoundMessage(entry.run.id), { deliverAs: 'followUp' });
    publish(id);
  };
  entry.unsubscribe = session.subscribe((event) => onEvent(id, entry, event));
  live.set(id, entry);
  interruptRunningTurns(id);
  return entry;
}

export function disposeLive(id: string, entry: Live): void {
  clearTimeout(entry.questionTimer);
  void disposeSessionTasks(id).catch((error: unknown) =>
    console.error('回收会话后台任务失败', error),
  );
  entry.unsubscribe();
  live.delete(id);
  liveProjection.delete(id);
  publishedMessages.delete(id);
  publishedRevisions.delete(id);
  streamTimers.delete(id);
  entry.session.dispose();
}

export async function shutdownSessions(timeoutMs: number): Promise<void> {
  const entries = [...live];
  const running = entries.flatMap(([, entry]) => (entry.run ? [entry.run] : []));
  for (const [, entry] of entries) {
    clearTimeout(entry.questionTimer);
    if (!entry.run && !entry.session.isCompacting) continue;
    if (entry.run) entry.run.cancelled = true;
    void entry.session.abort();
  }
  const settled = Promise.allSettled([stopAllTasks(), ...running.map((run) => run.done)]);
  const results = await Promise.race([
    settled,
    new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), timeoutMs)),
  ]);
  for (const result of results ?? [])
    if (result.status === 'rejected') console.error('会话关闭时未能完成收尾', result.reason);
  for (const [id, entry] of entries) if (live.get(id) === entry) disposeLive(id, entry);
}

export function hasLiveSessions(): boolean {
  return live.size > 0;
}

export function invalidateSessions(providerId?: string) {
  for (const [id, entry] of live) {
    if (providerId && entry.providerId !== providerId) continue;
    if (!entry.run && !entry.session.isCompacting) disposeLive(id, entry);
    else {
      entry.stale = true;
    }
  }
}

const streamTimers = new Map<string, number>();

function onEvent(id: string, entry: Live, event: AgentSessionEvent) {
  if ('parentToolCallId' in event && event.parentToolCallId) return;
  const steps = liveSteps.get(id) ?? new Map<string, AgentToolResult>();
  liveSteps.set(id, steps);
  switch (event.type) {
    case 'tool_execution_start': {
      const call = visibleToolCall(event.toolName, event.args);
      steps.set(event.toolCallId, { id: event.toolCallId, ...call, startedAt: Date.now() });
      if (entry.run) entry.run.tool = call.name;
      runEvent(id, 'running', call.name);
      publish(id);
      break;
    }
    case 'tool_execution_update': {
      const step = steps.get(event.toolCallId);
      if (step) step.output = toolOutput(event.partialResult ?? {});
      stream(id, entry);
      break;
    }
    case 'tool_execution_end': {
      const step = steps.get(event.toolCallId);
      if (step) {
        step.output = {
          ...toolOutput(event.result ?? {}),
          ...(event.isError ? { isError: true } : {}),
        };
        step.finishedAt = Date.now();
      }
      if (entry.run) entry.run.tool = undefined;
      runEvent(id, 'running');
      publish(id);
      break;
    }
    case 'message_update': {
      const update = event.assistantMessageEvent;
      if (
        (update.type === 'text_delta' ||
          update.type === 'thinking_delta' ||
          update.type === 'toolcall_delta') &&
        update.delta.length > 0
      ) {
        const now = performance.now();
        if (entry.outputTiming) entry.outputTiming.lastDeltaAt = now;
        else
          entry.outputTiming = {
            ttftMs: Math.max(0, Date.now() - update.partial.timestamp),
            firstDeltaAt: now,
            lastDeltaAt: now,
          };
      }
      const times = liveThinking.get(id);
      if (times && update.type === 'thinking_start')
        times.set(thinkingKey(update.partial.timestamp, update.contentIndex), {
          startedAt: Date.now(),
        });
      else if (times && update.type === 'thinking_end') {
        const time = times.get(thinkingKey(update.partial.timestamp, update.contentIndex));
        if (time) time.finishedAt = Date.now();
      }
      stream(id, entry);
      break;
    }
    case 'compaction_end': {
      if (event.result) {
        const { tokensBefore, estimatedTokensAfter } = event.result;
        if (estimatedTokensAfter !== undefined) entry.compactedTokens = estimatedTokensAfter;
        const sessionManager = entry.session.sessionManager;
        const compaction = sessionManager.getBranch().findLast(({ type }) => type === 'compaction');
        if (compaction) {
          sessionManager.appendCustomEntry(COMPACTION_DETAILS, {
            id: compaction.id,
            mode: event.reason === 'manual' && !entry.extraCompacting ? 'manual' : 'auto',
            ...(estimatedTokensAfter !== undefined && {
              releasedTokens: Math.max(0, tokensBefore - estimatedTokensAfter),
            }),
          });
        }
      }
      touch(id, entry);
      publish(id);
      break;
    }
    case 'message_end':
      if (event.message.role === 'assistant') {
        const { usage, stopReason } = event.message;
        const { outputTiming } = entry;
        delete entry.outputTiming;
        delete entry.generationMetrics;
        if (outputTiming && stopReason !== 'error' && stopReason !== 'aborted') {
          const generationMs = outputTiming.lastDeltaAt - outputTiming.firstDeltaAt;
          entry.generationMetrics = {
            ttftMs: outputTiming.ttftMs,
            ...(usage.output > 1 &&
              generationMs > 0 && {
                tokensPerSecond: ((usage.output - 1) * 1000) / generationMs,
              }),
          };
        }
      }
      if (event.message.role === 'custom' && event.message.customType === TASK_NOTICE) {
        const details = event.message.details as TaskNoticeDetails;
        markTaskNotified(id, details);
        if (entry.run) entry.run.receivedTask = true;
        if (entry.run)
          entry.run.notices = entry.run.notices.filter(
            (notice) => notice.details.noticeId !== details.noticeId,
          );
      }
      deliverPendingInput(id, event.message);
      touch(id, entry);
      publish(id);
      break;
    case 'compaction_start':
      touch(id, entry);
      publish(id);
      break;
    case 'queue_update':
      emit(agentContract, 'queue', {
        sessionId: id,
        queued: queuedTexts(event.steering),
      });
      break;
    case 'auto_retry_start':
      if (entry.run) entry.run.retry = { attempt: event.attempt, maxAttempts: event.maxAttempts };
      publish(id);
      break;
    case 'auto_retry_end':
      if (entry.run) delete entry.run.retry;
      publish(id);
      break;
  }
}

function stream(id: string, entry: Live) {
  const now = Date.now();
  if (now - (streamTimers.get(id) ?? 0) < 100) return;
  streamTimers.set(id, now);
  const streaming = entry.session.state.streamingMessage;
  const messages = projectLiveMessages(
    id,
    streaming ? [...entry.session.messages, streaming] : entry.session.messages,
    liveSteps.get(id),
    thinkingTimes(entry.session.sessionManager, liveThinking.get(id)),
  );
  const last = messages.at(-1);
  if (last?.role === 'assistant')
    emit(agentContract, 'session-stream', {
      sessionId: id,
      message: withoutToolImages(last),
      activeTool: entry.run?.tool,
      contextUsage: usageOf(entry),
    });
}

function touch(id: string, entry: Live) {
  storeActivity(id, entry.session.messages.filter((m) => m.role === 'user').length);
}

function runEvent(
  sessionId: string,
  status: RunStatus,
  activeTool?: string,
  finishedRunId?: string,
  changesError?: string,
) {
  const entry = live.get(sessionId);
  emit(agentContract, 'run-event', {
    sessionId,
    runId: finishedRunId ?? entry?.run?.id ?? '',
    status,
    activeTool,
    ...(changesError ? { changesError } : {}),
  });
}

export async function runSubagent(
  id: string,
  prompt: string,
  signal: AbortSignal | undefined,
  onEvent: (event: AgentSessionEvent) => void,
): Promise<SubagentResult> {
  const entry = await ensureLive(id);
  if (entry.run || entry.session.isCompacting)
    throw new Error('这个子 Agent 还在运行，等它结束再续接');
  if (signal?.aborted) return { status: 'stopped', reply: null };
  const turnId = randomUUID();
  const priorCount = entry.session.messages.length;
  const unsubscribe = entry.session.subscribe(onEvent);
  const stop = () => cancelRun(id);
  signal?.addEventListener('abort', stop, { once: true });
  try {
    const status = await runTurn(id, entry, turnId, [], () =>
      entry.session.prompt(`${encodeMeta({ turnId, body: prompt })}${prompt}`),
    );
    const last = entry.session.messages.slice(priorCount).findLast((m) => m.role === 'assistant');
    if (last?.role !== 'assistant') return { status, reply: null };
    const reply = last.content
      .flatMap((block) => (block.type === 'text' ? [block.text] : []))
      .join('\n\n')
      .trim();
    return {
      status,
      reply: reply || null,
      ...(last.stopReason === 'error' ? { error: last.errorMessage ?? '未知错误' } : {}),
    };
  } finally {
    signal?.removeEventListener('abort', stop);
    unsubscribe();
  }
}

export function cancelRun(id: string): ChatQueuedDraft | null {
  const entry = live.get(id);
  clearTimeout(entry?.questionTimer);
  const taken = entry?.run ? takeSteers(entry, entry.run) : [];
  for (const { inputId } of taken) removePendingInput(id, inputId);
  if (entry?.run) {
    entry.run.cancelled = true;
    const { stopCommands, stopSubagents } = sessionPreferences();
    if (stopCommands || stopSubagents)
      stopSessionTasks(id, (kind) => (kind === 'bash' ? stopCommands : stopSubagents));
  }
  void entry?.session.abort();
  return queuedDraft(taken.map(({ input }) => input));
}

export function stopArchivedRun(id: string): void {
  const entry = live.get(id);
  if (!entry) return;
  clearTimeout(entry.questionTimer);
  if (entry.run) entry.run.cancelled = true;
  entry.session.abortCompaction();
  void entry.session.abort();
}

export function withdrawQueued(id: string): ChatQueuedDraft | null {
  const entry = live.get(id);
  if (!entry?.run) return null;
  const taken = takeSteers(entry, entry.run);
  for (const { inputId } of taken) removePendingInput(id, inputId);
  return queuedDraft(taken.map(({ input }) => input));
}

const goalRoundMessage = (turnId: string) => ({
  customType: GOAL_ROUND,
  content: 'Continue working toward the active goal. Check progress against the full objective.',
  display: false,
  details: { turnId },
});

export async function resumeGoal(id: string, entry: Live): Promise<WorkspaceChat> {
  const last = entry.session.messages.findLast((message) => message.role === 'assistant');
  const action = last?.content.at(-1);
  if (action?.type === 'toolCall' && action.name === 'ask_user') return snapshot(id);
  const turnId = unfinishedTurn(entry) ?? randomUUID();
  await runTurn(id, entry, turnId, [], () =>
    entry.session.sendCustomMessage(goalRoundMessage(turnId), { triggerTurn: true }),
  );
  return snapshot(id);
}

const OUTPUT_BUDGET_RETRY = 'delion-output-budget-retry';
export const OUTPUT_BUDGET_RETRIES = 3;
const OUTPUT_BUDGET_PROMPT =
  'Your previous response spent its whole output budget on reasoning and produced no answer or tool call. Think briefly this time and go straight to the answer or the next tool call.';

function reasoningExhausted(message: AgentMessage | undefined) {
  return (
    message?.role === 'assistant' &&
    message.stopReason === 'length' &&
    !message.content.some(
      (block) => block.type === 'toolCall' || (block.type === 'text' && block.text.trim()),
    )
  );
}

const noticeMessage = (notice: TaskNotice) => ({
  customType: TASK_NOTICE,
  content: notice.text,
  display: true,
  details: notice.details,
});

function undeliveredNotices(run: Run): TaskNotice[] {
  return run.notices.filter((notice) => !notice.collected);
}

function unfinishedTurn(entry: Live): string | undefined {
  const last = projectMessages(entry.session.messages).findLast(
    (message) => !message.extension && !message.compacted,
  );
  if (!last) return undefined;
  if (last.task) return last.task.turnId;
  return isFinalReply(last) ? undefined : last.turnId;
}

async function deliverTaskNotice(id: string, notice: TaskNotice, wake: boolean): Promise<void> {
  if (notice.collected) return;
  if (row(id).archived) return;
  const entry = await ensureLive(id);
  if (notice.collected || row(id).archived) return;
  if (!wake) {
    await entry.session.sendCustomMessage(noticeMessage(notice), { triggerTurn: false });
    return;
  }
  const run = entry.run;
  if (run && !run.finishing && !run.cancelled && entry.session.isStreaming) {
    run.notices.push(notice);
    return;
  }
  if (run || entry.session.isCompacting) {
    await (run ? run.done : entry.session.waitForIdle());
    return deliverTaskNotice(id, notice, wake);
  }
  const turnId = unfinishedTurn(entry) ?? randomUUID();
  const message = noticeMessage({ ...notice, details: { ...notice.details, turnId } });
  await runTurn(
    id,
    entry,
    turnId,
    [],
    () => entry.session.sendCustomMessage(message, { triggerTurn: true }),
    'background',
  );
}

function takeSteers(entry: Live, run: Run) {
  return entry.session.clearQueue().steering.flatMap((prompt) => {
    const index = run.steers.findIndex((steer) => steer.inputId === splitMeta(prompt).meta.inputId);
    return index < 0 ? [] : run.steers.splice(index, 1);
  });
}

function deliverPendingInput(id: string, message: AgentMessage) {
  if (message.role !== 'user') return;
  const { meta } = splitMeta(textOf(message.content));
  if (meta.inputId) removePendingInput(id, meta.inputId);
}

function deliverPendingInputs(id: string, messages: readonly AgentMessage[]) {
  if (!pendingInputIds(id).size) return;
  for (const message of messages) deliverPendingInput(id, message);
}

export function takeRestoredInput(id: string): ChatQueuedDraft | null {
  row(id);
  const entry = live.get(id);
  if (entry?.run || entry?.session.isCompacting) return null;
  const pending = takePendingInputs(id);
  return queuedDraft(pending.map(({ input }) => input));
}

function queuedDraft(inputs: ChatAskInput[]): ChatQueuedDraft | null {
  if (!inputs.length) return null;
  const { text, tokens } = joinChatInputs(inputs);
  const view = (id: string) => {
    try {
      return [chatAttachmentView(id)];
    } catch (error) {
      console.error('无法恢复未送达消息的附件', error);
      return [];
    }
  };
  return {
    text,
    ...(tokens.length ? { tokens } : {}),
    comments: inputs.flatMap(({ comments }) => comments),
    attachments: inputs.flatMap(({ attachments }) => attachments.flatMap(view)),
  };
}

export async function askSession(
  id: string,
  input: ChatAskInput & { instructions?: string },
  inputId?: string,
  delivery?: { signal: AbortSignal; onDelivered: () => void; mode?: PermissionMode },
): Promise<WorkspaceChat> {
  delivery?.signal.throwIfAborted();
  if (row(id).parent_id) throw new Error('子 Agent 的会话只读');
  const entry = await ensureLive(id);
  delivery?.signal.throwIfAborted();
  if (delivery && (entry.run || entry.session.isCompacting)) {
    await (entry.run?.done ?? entry.session.waitForIdle());
    return askSession(id, input, inputId, delivery);
  }
  if (entry.extraCompacting) throw new Error('正在压缩上下文，请稍候');
  const current = entry.run;
  if (current && !input.replaceLastUser) {
    if (!current.finishing && !current.cancelled)
      return steerRun(id, entry, current, input, inputId);
    await current.done;
    return askSession(id, input, inputId);
  }
  if (entry.run) throw new Error('请等待当前回答完成');
  if (entry.session.isCompacting) throw new Error('正在压缩上下文，请稍候');
  const meta = row(id);
  if (meta.archived) throw new Error('请先恢复已归档的会话');
  clearTimeout(entry.questionTimer);
  const { prompt, userText, images, attachments, comments, turnId } = composePrompt(
    input,
    meta,
    input.replaceLastUser ? undefined : unfinishedTurn(entry),
    inputId,
  );
  if (input.replaceLastUser) {
    const branch = entry.session.sessionManager.getBranch();
    const lastUser = [...branch]
      .reverse()
      .find((item) => item.type === 'message' && item.message.role === 'user');
    if (!lastUser) throw new Error('没有可编辑的消息');
    if (meta.project_id === null) {
      const replaced = branch.slice(branch.indexOf(lastUser)).flatMap((item) => {
        const replacedTurn = entryTurnId(item);
        return replacedTurn ? [replacedTurn] : [];
      });
      await chatFiles.revertChatTurns(id, [...new Set(replaced)]);
      if (entry.run) throw new Error('请等待当前回答完成');
    }
    if (lastUser.parentId) entry.session.sessionManager.branch(lastUser.parentId);
    else entry.session.sessionManager.resetLeaf();
    entry.session.agent.state.messages =
      entry.session.sessionManager.buildSessionContext().messages;
    entry.goal = restoredGoal(entry.session.sessionManager);
  }
  if (
    !input.replaceLastUser &&
    meta.title_temporary &&
    !entry.session.messages.some((message) => message.role === 'user')
  ) {
    const generateTitle = Boolean(userText) && sessionPreferences().generateTitle;
    storeTitle(
      id,
      chatInputLabel(userText, input.tokens) ||
        comments[0]?.comment ||
        comments[0]?.quote ||
        attachments[0]?.name ||
        '图片请求',
      generateTitle,
    );
    if (generateTitle) generateSessionTitles(id, chatInputLabel(userText, input.tokens));
  }
  const restoreMode = delivery?.mode ? readPermissionMode(id) : null;
  if (delivery?.mode) writePermissionMode(id, delivery.mode);
  let delivered = false;
  const status = await runTurn(
    id,
    entry,
    turnId,
    input.attachments,
    async () => {
      delivery?.signal.throwIfAborted();
      let receiptError: unknown;
      const unsubscribe =
        delivery &&
        entry.session.subscribe((event) => {
          if (event.type === 'message_end' && event.message.role === 'user') {
            unsubscribe?.();
            queueMicrotask(() => {
              const leaf = entry.session.sessionManager.getLeafEntry();
              if (leaf?.type !== 'message' || leaf.message !== event.message) return;
              try {
                delivery.onDelivered();
                delivered = true;
              } catch (error) {
                receiptError = error;
              }
            });
          }
        });
      try {
        await entry.session.prompt(prompt, images.length ? { images } : undefined);
        if (receiptError) throw receiptError;
      } finally {
        unsubscribe?.();
      }
    },
    delivery && input.scheduled
      ? { title: input.scheduled.title, delivered: () => delivered }
      : 'direct',
  ).finally(() => {
    if (delivery) clearTimeout(entry.questionTimer);
    if (restoreMode) writePermissionMode(id, restoreMode);
  });
  if (
    status === 'completed' &&
    !delivery &&
    userText &&
    !entry.session.isStreaming &&
    entry.session.messages.at(-1)?.role === 'assistant'
  ) {
    void updateMemory(userText).catch(() => console.error('整理记忆失败'));
  }
  return snapshot(id);
}

async function updateMemory(message: string) {
  const prefs = personalization();
  if (!prefs.useMemory || !prefs.autoMemory) return;
  const choice = prefs.memoryModel;
  const provider =
    choice &&
    usableLlmProviders().find(
      (item) => item.id === choice.providerId && item.models.includes(choice.model),
    );
  const fallback = !choice && defaultModelChoice();
  const selection =
    choice && provider
      ? { provider, model: choice.model, effort: null }
      : fallback && fallback.kind === 'ready'
        ? fallback.selection
        : null;
  if (!selection) return;
  const summary = await summarizePreferences(selection, prefs.summary, message);
  if (!summary) return;
  const current = personalization();
  if (current.useMemory && current.autoMemory && current.summary === prefs.summary)
    savePersonalization({ summary });
}

type TurnStatus = 'completed' | 'failed' | 'stopped';

async function compactAboveSessionThreshold(entry: Live, threshold: number) {
  const { session } = entry;
  const usage = session.getContextUsage();
  if (usage?.tokens == null || usage.tokens < Math.min(threshold, usage.contextWindow)) return;
  entry.extraCompacting = true;
  try {
    await session.compact();
  } catch (error) {
    if (!/Nothing to compact|Already compacted|Compaction cancelled/i.test(String(error)))
      console.error('会话自动压缩失败', error);
  } finally {
    entry.extraCompacting = false;
  }
}

async function runTurn(
  id: string,
  entry: Live,
  turnId: string,
  attachments: string[],
  start: () => Promise<void>,
  source: 'direct' | 'background' | { title: string; delivered(): boolean } = 'direct',
): Promise<TurnStatus> {
  const meta = row(id);
  if (meta.archived) throw new Error('请先恢复已归档的会话');
  const child = meta.parent_id !== null;
  const modelId = entry.session.model?.id;
  const { autoCompact, keepRecentTokens, retries, retryDelay } = sessionPreferences();
  entry.session.settingsManager.applyOverrides({
    retry: { enabled: retries > 0, maxRetries: retries, baseDelayMs: retryDelay * 1000 },
    compaction: { enabled: autoCompact, keepRecentTokens },
  });
  const autoCompaction =
    autoCompact && modelId ? modelAutoCompaction(entry.providerId, modelId) : undefined;
  let finishRun!: () => void;
  const run: Run = {
    id: turnId,
    cancelled: false,
    steers: [],
    notices: [],
    done: new Promise<void>((resolve) => {
      finishRun = resolve;
    }),
  };
  clearTimeout(entry.questionTimer);
  entry.run = run;
  beginTurn(id, turnId);
  liveSteps.set(id, new Map());
  liveThinking.set(id, new Map());
  runEvent(id, 'running');
  let status: TurnStatus = 'completed';
  let awaitingAnswer = false;
  let autoAnswer: string | undefined;
  let failure: string | undefined;
  const startedAt = new Date().toISOString();
  let before: changes.DirectorySnapshot | null = null;
  let captureError: string | undefined;
  const scoped = !fullAccess(meta);
  const chat = meta.project_id === null;
  try {
    if (isRemoteSession(meta)) captureError = '远程会话暂不记录目录快照';
    else if (!child && chat)
      run.captured = chatFiles.startChatTurn(id, turnId).then(
        () => {},
        (error: unknown) => {
          captureError = error instanceof Error ? error.message : String(error);
        },
      );
    else if (!child)
      run.captured = changes.captureTurnDirectory(id, turnId, entry.cwd, scoped).then(
        async (snapshot) => {
          before = snapshot;
          await changes.saveTurnBaseline(id, turnId, snapshot).catch((error: unknown) => {
            console.error('记录轮前快照失败', error);
          });
        },
        (error: unknown) => {
          captureError = error instanceof Error ? error.message : String(error);
        },
      );
    if (autoCompaction !== undefined && !run.cancelled)
      await compactAboveSessionThreshold(entry, autoCompaction);
    const priorCount = entry.session.messages.length;
    if (run.cancelled) status = 'stopped';
    else await start();
    const latest = () =>
      entry.session.messages.slice(priorCount).findLast((m) => m.role === 'assistant');
    for (
      let retry = 0;
      retry < OUTPUT_BUDGET_RETRIES &&
      !run.cancelled &&
      !run.runaway &&
      reasoningExhausted(latest());
      retry += 1
    )
      await entry.session.sendCustomMessage(
        {
          customType: OUTPUT_BUDGET_RETRY,
          display: false,
          content: OUTPUT_BUDGET_PROMPT,
          details: { turnId },
        },
        { triggerTurn: true },
      );
    const last = latest();
    if (run.cancelled || (last?.role === 'assistant' && last.stopReason === 'aborted'))
      status = 'stopped';
    else if (run.runaway) {
      status = 'failed';
      failure = `${run.runaway} 连续 ${RUNAWAY_STOP_AFTER} 次以相同参数得到相同结果，已停止本轮，避免继续空转。`;
    } else if (reasoningExhausted(last)) {
      status = 'failed';
      failure = `模型续写 ${OUTPUT_BUDGET_RETRIES} 次后仍把输出额度全部用在推理上，没有给出回答，已停止本轮。`;
    } else if (last?.role === 'assistant' && last.stopReason === 'error') {
      status = 'failed';
      failure = last.errorMessage;
    } else if (last?.role === 'assistant') {
      const final = last.content.at(-1);
      if (final?.type === 'toolCall' && final.name === 'ask_user') {
        const result = entry.session.messages.findLast(
          (message) => message.role === 'toolResult' && message.toolCallId === final.id,
        );
        if (result?.role === 'toolResult' && !result.isError) {
          const details = result.details as { async?: boolean; autoAnswer?: string } | undefined;
          awaitingAnswer = !details?.async;
          autoAnswer = details?.autoAnswer;
        }
      }
    }
  } catch (error) {
    status = 'failed';
    failure = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    deliverPendingInputs(id, entry.session.messages);
    settleTurn(
      id,
      turnId,
      status === 'completed' && awaitingAnswer ? 'waiting_input' : status,
      failure,
    );
    run.finishing = true;
    if (entry.goal?.status === 'active' && (!awaitingAnswer || run.cancelled))
      saveGoal(entry, { ...entry.goal, status: 'paused' });
    let changesError: string | undefined;
    try {
      await run.captured;
      if (chat) {
        await chatFiles.endChatTools(id);
        await chatFiles.freezeChatTurn(
          meta.parent_id ?? id,
          id,
          turnId,
          startedAt,
          status,
          captureError,
        );
      } else {
        if (!isRemoteSession(meta)) await projectHistory.endProjectTools(id);
        if (!child)
          await changes.freezeTurnChanges(
            id,
            turnId,
            entry.cwd,
            startedAt,
            status,
            before,
            captureError,
            scoped,
          );
      }
    } catch (error) {
      changesError = error instanceof Error ? error.message : String(error);
    }
    const orphaned = takeSteers(entry, run);
    const archived = Boolean(row(id).archived);
    if (archived) for (const { inputId } of orphaned) removePendingInput(id, inputId);
    const lostNotices = undeliveredNotices(run);
    try {
      releaseChatAttachments([
        ...attachments,
        ...run.steers.flatMap((steer) => steer.input.attachments),
        ...(archived ? orphaned.flatMap((steer) => steer.input.attachments) : []),
      ]);
      const finishedThinking = [...(liveThinking.get(id) ?? [])].filter(
        ([, time]) => time.finishedAt !== undefined,
      );
      if (finishedThinking.length)
        entry.session.sessionManager.appendCustomEntry(
          THINKING_TIME,
          Object.fromEntries(finishedThinking),
        );
      if (autoCompaction !== undefined && status === 'completed' && !run.cancelled)
        await compactAboveSessionThreshold(entry, autoCompaction);
      entry.run = undefined;
      liveSteps.delete(id);
      liveProjection.delete(id);
      liveThinking.delete(id);
      if (entry.session.sessionFile) storeSessionFile(id, entry.session.sessionFile);
      touch(id, entry);
      runEvent(id, awaitingAnswer ? 'waiting_input' : status, undefined, turnId, changesError);
      publish(id);
      if (awaitingAnswer) {
        hostPorts().notifier.notifyAwaitingAnswer(id);
        if (!archived && !run.cancelled && autoAnswer) {
          const content = autoAnswer;
          entry.questionTimer = setTimeout(() => {
            if (
              entry.run ||
              entry.session.isCompacting ||
              entry.goal?.status !== 'active' ||
              sessionPreferences().goalQuestionPolicy !== 'skip'
            )
              return;
            void runTurn(id, entry, turnId, [], () =>
              entry.session.sendCustomMessage(
                {
                  customType: 'delion-question-timeout',
                  display: false,
                  content,
                  details: { turnId },
                },
                { triggerTurn: true },
              ),
            ).catch((error: unknown) => console.error('跳过提问后继续失败', error));
          }, 60000);
        }
      } else if (status !== 'stopped' && !child) {
        const notifier = hostPorts().notifier;
        if (typeof source === 'object') {
          if (source.delivered()) notifier.notifyRunFinished(id, status, 'schedule', source.title);
        } else if (status === 'completed' && run.completedGoal) {
          notifier.notifyRunFinished(id, status, 'goal', run.completedGoal);
        } else if (
          status === 'completed' &&
          (source === 'background' || run.receivedTask) &&
          !runningTasks(id).length &&
          !lostNotices.length
        ) {
          notifier.notifyRunFinished(id, status, 'background');
        } else if (
          status === 'failed' ||
          source === 'direct' ||
          sessionPreferences().notifyProgress
        ) {
          notifier.notifyRunFinished(id, status);
        }
      }
      if (entry.stale) disposeLive(id, entry);
    } finally {
      finishRun();
    }
    if (!archived) {
      if (!run.cancelled)
        for (const steer of orphaned)
          void askSession(id, steer.input, steer.inputId).catch((error: unknown) =>
            console.error('插队消息发送失败', error),
          );
      for (const notice of lostNotices)
        void deliverTaskNotice(id, notice, !run.cancelled).catch((error: unknown) =>
          console.error('后台任务通知投递失败', error),
        );
    }
  }
  return status;
}

async function steerRun(
  id: string,
  entry: Live,
  run: Run,
  input: ChatAskInput,
  inputId: string = randomUUID(),
) {
  addPendingInput(id, { id: inputId, input });
  try {
    const { prompt, images } = composePrompt(input, row(id), run.id, inputId);
    await entry.session.steer(prompt, images.length ? images : undefined);
    run.steers.push({ prompt, input, inputId });
  } catch (error) {
    removePendingInput(id, inputId);
    throw error;
  }
  return snapshot(id);
}
