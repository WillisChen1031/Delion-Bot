import {
  createWriteStream,
  mkdirSync,
  openSync,
  readSync,
  closeSync,
  rmSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { finished } from 'node:stream/promises';
import type { BashOperations, ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { BackgroundTaskView, TaskNoticeDetails, TaskStatus } from '../protocol/agent';
import { hostPorts } from '../ports';
import {
  defaultSessionPreferences,
  type SessionPreferences,
} from '../protocol/session-preferences';
import { clampTimeout, deadline, hasDeadline, timeoutOf, withDeadline } from './timeout';

export interface TaskNotice {
  text: string;
  details: TaskNoticeDetails;
  collected?: boolean;
  notified?: boolean;
}

export type CommandLimits = Pick<
  SessionPreferences,
  'backgroundTimeout' | 'outputRateLimit' | 'outputLimit'
>;

export interface TaskParent {
  id: string;
  readonly backgroundLimit?: number;
  readonly commandLimits?: CommandLimits;
  permissionOwner?: string;
  publish(): void;
  deliver(notice: TaskNotice, wake: boolean): Promise<void>;
  recordCompletion?(task: FinishedTask): void;
  trackCommand?(): Promise<() => Promise<void>> | undefined;
}

export interface TaskOutcome {
  status: Exclude<TaskStatus, 'running'>;
  exitCode?: number | null;
  reply?: string | null;
  error?: string;
  timedOut?: boolean;
  errorCode?: string;
  backgroundUnavailable?: 'capacity' | 'controller';
}

export type FinishedTask = BackgroundTaskView & {
  status: TaskOutcome['status'];
  finishedAt: number;
  exitCode?: number | null;
};

interface BackgroundTask {
  id: string;
  parent: TaskParent;
  kind: 'bash' | 'subagent';
  label: string;
  startedAt: number;
  finishedAt?: number;
  status: TaskStatus;
  outcome?: TaskOutcome;
  stoppedBy?: 'user' | 'model' | 'session' | 'permissions';
  stop: () => void;
  settled: Promise<void>;
  log?: string;
  tail: string;
  attached?: boolean;
  waiters?: Set<() => void>;
  started?: boolean;
  cursor?: number;
  completion?: TaskNotice;
  collected?: boolean;
  flush?: () => Promise<void>;
  outputTruncated?: boolean;
  outputLines?: number;
  disposed?: boolean;
}

const tasks = new Map<string, BackgroundTask>();
const TAIL_CHARS = 4000;
const NOTICE_LINES = 20;
const OUTPUT_LIMIT = 50 * 1024;
const MIB = 1024 * 1024;

let logDirectory: string | undefined;
function logDir() {
  if (!logDirectory) {
    logDirectory = join(hostPorts().paths.userData(), 'background-tasks');
    rmSync(logDirectory, { recursive: true, force: true });
    mkdirSync(logDirectory, { recursive: true });
  }
  return logDirectory;
}

export function taskOutputDirectory(parentId: string) {
  return join(logDir(), parentId);
}

export function trackTask(
  task: Omit<BackgroundTask, 'startedAt' | 'status' | 'tail' | 'settled'> & { tail?: string },
  done: Promise<TaskOutcome>,
) {
  const entry: BackgroundTask = {
    ...task,
    tail: task.tail ?? '',
    cursor: 0,
    startedAt: Date.now(),
    status: 'running',
    settled: done
      .catch((error: unknown): TaskOutcome => ({
        status: 'failed',
        error: error instanceof Error ? error.message : String(error),
      }))
      .then((outcome) => {
        if (entry.stoppedBy === 'user')
          outcome = {
            ...outcome,
            status: 'stopped',
            error:
              'The user stopped it manually in the background task panel. Do not restart it unless the user asks.',
          };
        const finishedAt = Date.now();
        Object.assign(entry, { status: outcome.status, outcome, finishedAt });
        try {
          entry.parent.recordCompletion?.({
            id: entry.id,
            kind: entry.kind,
            label: entry.label,
            status: outcome.status,
            startedAt: entry.startedAt,
            finishedAt,
            exitCode: outcome.exitCode,
          });
        } catch (error) {
          console.error('保存后台任务记录失败', error);
        }
        const awaited = entry.waiters?.size;
        for (const resolve of entry.waiters ?? []) resolve();
        if (entry.disposed || entry.stoppedBy === 'session') return;
        entry.parent.publish();
        if (entry.attached || awaited) return;
        entry.completion = notice(entry);
        void entry.parent
          .deliver(entry.completion, entry.stoppedBy !== 'permissions')
          .catch((error: unknown) => console.error('后台任务通知投递失败', error));
      }),
  };
  tasks.set(entry.id, entry);
  entry.parent.publish();
  return entry;
}

export const taskRunning = (id: string) => tasks.get(id)?.status === 'running';

export function markTaskNotified(parentId: string, details: TaskNoticeDetails) {
  const task = tasks.get(details.taskId);
  if (task?.parent.id === parentId && task.completion?.details.noticeId === details.noticeId)
    task.completion.notified = true;
}

export function taskHistory(parentId: string) {
  return [...tasks.values()]
    .filter((task) => task.parent.id === parentId)
    .map(
      ({
        id,
        kind,
        label,
        startedAt,
        finishedAt,
        status,
        outcome,
        completion,
        collected,
        log,
      }) => ({
        id,
        kind,
        label,
        startedAt,
        finishedAt,
        status,
        exitCode: outcome?.exitCode,
        notified: completion?.notified ?? false,
        collected: collected ?? false,
        full_output_path: log,
      }),
    );
}

export function runningTasks(parentId: string): BackgroundTaskView[] {
  return [...tasks.values()]
    .filter((task) => task.parent.id === parentId && task.status === 'running')
    .map(({ id, kind, label, startedAt }) => ({ id, kind, label, startedAt }));
}

export const canStartTask = (parent: TaskParent) =>
  runningTasks(parent.id).length <
  (parent.backgroundLimit ?? defaultSessionPreferences.backgroundLimit);

export function stopUserTask(parentId: string, id: string) {
  ownTask(parentId, id);
  stopTask(id, 'user');
}

export function stopTask(id: string, by: NonNullable<BackgroundTask['stoppedBy']>) {
  const task = tasks.get(id);
  if (task?.status !== 'running') return;
  task.stoppedBy ??= by;
  task.stop();
}

export function stopSessionTasks(
  parentId: string,
  matches: (kind: BackgroundTask['kind']) => boolean = () => true,
) {
  for (const task of tasks.values())
    if (task.parent.id === parentId && matches(task.kind)) stopTask(task.id, 'session');
}

export async function disposeSessionTasks(parentId: string) {
  const owned = [...tasks.values()].filter((task) => task.parent.id === parentId);
  for (const task of owned) task.disposed = true;
  stopSessionTasks(parentId);
  await Promise.all(owned.map((task) => task.settled));
  for (const task of owned) if (tasks.get(task.id) === task) tasks.delete(task.id);
}

export function stopSessionCommands(parentId: string) {
  for (const task of tasks.values())
    if ((task.parent.permissionOwner ?? task.parent.id) === parentId && task.kind === 'bash')
      stopTask(task.id, 'permissions');
}

export async function stopAllTasks() {
  const running = [...tasks.values()].filter((task) => task.status === 'running');
  for (const task of running) stopTask(task.id, 'session');
  await Promise.all(running.map((task) => task.settled));
}

const statusText = (outcome: TaskOutcome) =>
  outcome.status === 'completed'
    ? 'completed'
    : outcome.status === 'stopped'
      ? `stopped${outcome.error ? `: ${outcome.error}` : ''}`
      : outcome.exitCode != null
        ? `failed (exit code ${outcome.exitCode})`
        : `failed${outcome.error ? `: ${outcome.error}` : ''}`;

function notice(task: BackgroundTask): TaskNotice {
  const outcome = task.outcome!;
  const durationMs = task.finishedAt! - task.startedAt;
  const tailLines = task.tail
    .replace(/\r?\n$/, '')
    .split('\n')
    .slice(-NOTICE_LINES);
  const tail = tailLines.join('\n');
  const output = task.log ? readLog(task.log, 0, TAIL_CHARS) : undefined;
  const headLines =
    output?.text
      .replace(/\r?\n$/, '')
      .split('\n')
      .slice(0, NOTICE_LINES) ?? [];
  const head = headLines.join('\n');
  const omittedLines = Math.max(0, (task.outputLines ?? 0) - headLines.length - tailLines.length);
  const previewTruncated =
    output &&
    (output.end < output.size ||
      (task.outputLines ?? 0) > NOTICE_LINES * 2 ||
      task.outputTruncated);
  const outputText = output?.text.trimEnd() ?? tail;
  const lines = [
    `Background task finished (taskId: ${task.id})`,
    task.kind === 'bash'
      ? `Source: bash\nCommand: ${task.label}`
      : `Source: subagent\nTask: ${task.label}`,
    `Status: ${statusText(outcome)}`,
    `Duration: ${(durationMs / 1000).toFixed(1)}s`,
    ...(task.stoppedBy === 'permissions'
      ? ['Session permissions changed while the command was running.']
      : []),
    ...(task.log ? [`full_output_path: ${task.log}`] : []),
    ...(task.log
      ? [
          task.outputTruncated
            ? 'Stored output: truncated at 64 MiB.'
            : 'Stored output: complete. The notification contains a preview.',
          'Use read or grep with full_output_path. Use ls or find on its parent directory to inspect this session’s logs.',
        ]
      : []),
    task.kind === 'bash'
      ? previewTruncated
        ? `${omittedLines ? `${omittedLines} lines omitted from this preview.` : 'This preview omits part of the line content.'} ${task.outputTruncated ? 'Retained' : 'Full'} output: ${task.log}\n\nOutput head:\n\`\`\`\n${head}\n\`\`\`\n\nOutput tail:\n\`\`\`\n${tail}\n\`\`\``
        : outputText
          ? `Output:\n\`\`\`\n${outputText}\n\`\`\``
          : 'No output.'
      : outcome.reply
        ? `Final reply:\n${outcome.reply}`
        : 'No final reply.',
  ];
  return {
    text: lines.join('\n'),
    details: {
      taskId: task.id,
      kind: task.kind,
      label: task.label,
      status: outcome.status,
      ...(outcome.exitCode != null ? { exitCode: outcome.exitCode } : {}),
      durationMs,
      noticeId: randomUUID(),
    },
  };
}

export type BashRunner = (
  command: string,
  options: {
    signal: AbortSignal;
    timeout?: number;
    onData: (chunk: Buffer) => void;
    onStart?: () => void;
  },
) => Promise<TaskOutcome>;

export function localBash(operations: BashOperations, cwd: string): BashRunner {
  return async (command, options) => {
    try {
      const { exitCode } = await operations.exec(command, cwd, { ...options, env: process.env });
      return { status: exitCode === 0 ? 'completed' : 'failed', exitCode };
    } catch (error) {
      if (options.signal.aborted) return { status: 'stopped' };
      const message = error instanceof Error ? error.message : String(error);
      return {
        status: 'failed',
        error: message.startsWith('timeout:') ? `Timed out (${options.timeout}s).` : message,
      };
    }
  };
}

export function startBash(
  parent: TaskParent,
  command: string,
  run: BashRunner,
  attached = false,
): string {
  const id = randomUUID();
  const directory = taskOutputDirectory(parent.permissionOwner ?? parent.id);
  mkdirSync(directory, { recursive: true });
  const log = join(directory, `${id}.log`);
  const file = createWriteStream(log, { fd: openSync(log, 'w', 0o600) });
  const abort = new AbortController();
  const { backgroundTimeout, outputLimit } = parent.commandLimits ?? defaultSessionPreferences;
  let written = 0;
  let lineBreaks = 0;
  const onData = (chunk: Buffer) => {
    const retained = chunk.subarray(0, Math.max(0, outputLimit * MIB - written));
    written += retained.length;
    if (retained.length) file.write(retained);
    const task = tasks.get(id);
    if (task) {
      for (let index = chunk.indexOf(10); index !== -1; index = chunk.indexOf(10, index + 1))
        lineBreaks += 1;
      if (chunk.length) task.outputLines = lineBreaks + (chunk.at(-1) === 10 ? 0 : 1);
      task.tail = (task.tail + chunk.toString()).slice(-TAIL_CHARS);
      if (retained.length !== chunk.length) task.outputTruncated = true;
    }
  };
  const logClosed = finished(file, { cleanup: true });
  const tracked = parent.trackCommand?.();
  let overran = false;
  const runtime = setTimeout(() => {
    overran = true;
    abort.abort();
  }, backgroundTimeout * 60_000);
  const overrun: TaskOutcome = {
    status: 'failed',
    timedOut: true,
    errorCode: 'BACKGROUND_RUNTIME_LIMIT',
    error: `The command reached the ${backgroundTimeout}-minute limit for background commands and was stopped. Do not restart it unchanged; split the work or make it finish sooner.`,
  };
  const execution = (async () => {
    try {
      await tracked;
      abort.signal.throwIfAborted();
      const outcome = await run(command, {
        signal: abort.signal,
        onData,
        onStart: () => {
          const task = tasks.get(id);
          if (task) task.started = true;
        },
      });
      return overran ? overrun : outcome;
    } catch (error) {
      if (abort.signal.aborted) return overran ? overrun : { status: 'stopped' as const };
      throw error;
    } finally {
      clearTimeout(runtime);
      file.end();
      await (
        await tracked
      )?.();
    }
  })();
  trackTask(
    {
      id,
      parent,
      kind: 'bash',
      label: command,
      stop: () => abort.abort(),
      log,
      attached,
      flush: () =>
        file.writableEnded
          ? logClosed
          : new Promise<void>((resolve, reject) =>
              file.write('', (error) => (error ? reject(error) : resolve())),
            ),
    },
    Promise.allSettled([execution, logClosed]).then(([outcome, logResult]) => {
      if (outcome.status === 'rejected') throw outcome.reason;
      if (logResult.status === 'rejected') throw logResult.reason;
      return outcome.value;
    }),
  );
  return id;
}

function fuseOutput(run: BashRunner, { outputRateLimit, outputLimit }: CommandLimits): BashRunner {
  return async (command, options) => {
    const fuse = new AbortController();
    let written = 0;
    let second = Date.now();
    let recent = 0;
    let reason: string | undefined;
    const blown = (): TaskOutcome | undefined =>
      reason && !options.signal.aborted
        ? {
            status: 'failed',
            errorCode: 'COMMAND_OUTPUT_LIMIT',
            error: `The command wrote ${reason} and was stopped with its child processes. Do not retry unchanged; reduce the output or redirect it to a file.`,
          }
        : undefined;
    try {
      const outcome = await run(command, {
        ...options,
        signal: AbortSignal.any([options.signal, fuse.signal]),
        onData(chunk) {
          written += chunk.length;
          const now = Date.now();
          if (now - second >= 1000) {
            second = now;
            recent = 0;
          }
          recent += chunk.length;
          reason ??=
            written > outputLimit * MIB
              ? `more than ${outputLimit} MiB of output`
              : recent > outputRateLimit * MIB
                ? `more than ${outputRateLimit} MiB of output within one second`
                : undefined;
          if (reason) fuse.abort();
          options.onData(chunk);
        },
      });
      return blown() ?? outcome;
    } catch (error) {
      const outcome = blown();
      if (outcome) return outcome;
      throw error;
    }
  };
}

async function waitTask(task: BackgroundTask, limit: ReturnType<typeof deadline>) {
  if (task.status !== 'running') return;
  limit.signal.throwIfAborted();
  const waiters = (task.waiters ??= new Set());
  await new Promise<void>((resolve, reject) => {
    const onSettled = () => {
      waiters.delete(onSettled);
      limit.signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const onAbort = () => {
      waiters.delete(onSettled);
      if (timeoutOf(limit.signal, 'TASK_WAIT_TIMEOUT')) resolve();
      else reject(limit.signal.reason);
    };
    waiters.add(onSettled);
    limit.signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function executeCommand(
  parent: TaskParent | undefined,
  command: string,
  options: { timeoutMs: number; background: boolean; signal: AbortSignal },
  run: BashRunner,
): Promise<
  { kind: 'foreground'; outcome: TaskOutcome } | { kind: 'background' | 'promoted'; taskId: string }
> {
  options.signal.throwIfAborted();
  run = fuseOutput(run, parent?.commandLimits ?? defaultSessionPreferences);
  const program = hasDeadline('RUN_CODE_TIMEOUT');
  const admitted = (!program || options.background) && parent && canStartTask(parent);
  if (!admitted) {
    const backgroundUnavailable = parent ? 'capacity' : 'controller';
    const reason =
      program && !options.background
        ? 'foreground programs require explicit background:true for background work'
        : parent
          ? 'the session background job limit was reached. Use task_list and collect or stop an existing task before retrying'
          : 'no background controller is available. Use a session with background control or increase the foreground timeout before retrying';
    if (options.background)
      return {
        kind: 'foreground',
        outcome: {
          status: 'failed',
          backgroundUnavailable,
          errorCode: parent ? 'BACKGROUND_CAPACITY_EXCEEDED' : 'BACKGROUND_CONTROLLER_UNAVAILABLE',
          error: `The command was not started because ${reason}. Do not retry unchanged.`,
        },
      };
    using limit = deadline(options.signal, options.timeoutMs, 'BASH_TIMEOUT');
    let outcome: TaskOutcome;
    try {
      outcome = await withDeadline(limit, () =>
        run(command, { signal: limit.signal, onData: () => {} }),
      );
    } catch (error) {
      if (!timeoutOf(limit.signal, 'BASH_TIMEOUT')) throw error;
      outcome = { status: 'failed' };
    }
    if (limit.signal.aborted && !timeoutOf(limit.signal, 'BASH_TIMEOUT')) throw limit.signal.reason;
    return {
      kind: 'foreground',
      outcome: timeoutOf(limit.signal, 'BASH_TIMEOUT')
        ? {
            ...outcome,
            status: 'failed',
            timedOut: true,
            ...(!program && { backgroundUnavailable }),
            error: `The command exceeded ${options.timeoutMs / 1000}s and was stopped instead of moving to the background because ${reason}. Do not retry unchanged.`,
          }
        : outcome,
    };
  }
  using limit = options.background
    ? undefined
    : deadline(options.signal, options.timeoutMs, 'TASK_WAIT_TIMEOUT');
  const taskId = limit
    ? withDeadline(limit, () => startBash(parent, command, run, true))
    : startBash(parent, command, run);
  if (options.background) return { kind: 'background', taskId };
  const task = ownTask(parent.id, taskId);
  try {
    await waitTask(task, limit!);
    if (!task.outcome && task.started) {
      await task.flush?.();
      if (!task.outcome) options.signal.throwIfAborted();
    }
  } catch (error) {
    stopTask(taskId, 'session');
    await task.settled;
    tasks.delete(taskId);
    task.parent.publish();
    throw error;
  }
  if (task.outcome) {
    tasks.delete(taskId);
    task.parent.publish();
    return { kind: 'foreground', outcome: task.outcome };
  }
  if (!task.started) {
    stopTask(taskId, 'session');
    await task.settled;
    tasks.delete(taskId);
    task.parent.publish();
    return {
      kind: 'foreground',
      outcome: { status: 'failed', timedOut: true, error: 'Timed out during command preparation.' },
    };
  }
  task.attached = false;
  task.cursor = task.log ? statSync(task.log).size : 0;
  return { kind: 'promoted', taskId };
}

function readLog(log: string, offset: number | undefined, limit = OUTPUT_LIMIT) {
  const size = statSync(log).size;
  const start = Math.min(offset ?? Math.max(0, size - OUTPUT_LIMIT), size);
  const length = Math.min(limit, size - start);
  const buffer = Buffer.alloc(length);
  const fd = openSync(log, 'r');
  try {
    readSync(fd, buffer, 0, length, start);
  } finally {
    closeSync(fd);
  }
  return { text: buffer.toString(), start, end: start + length, size };
}

function ownTask(parentId: string, id: string): BackgroundTask {
  const task = tasks.get(id);
  if (task?.parent.id !== parentId) throw new Error(`No such background task: ${id}`);
  return task;
}

const text = (value: string) => ({
  content: [{ type: 'text' as const, text: value }],
  details: undefined,
});

export function taskControls(parent: TaskParent): ToolDefinition[] {
  return [
    {
      name: 'task_list',
      label: 'task_list',
      description:
        'List this session’s running and finished background tasks. notified means the completion notification was delivered. collected means task_output read the completed result, suppressing any undelivered notification. output_truncated describes the stored log, not the notification preview. Use read or grep with full_output_path. Use ls or find on its parent directory to inspect this session’s logs.',
      parameters: { type: 'object', properties: {} } as ToolDefinition['parameters'],
      async execute() {
        return text(
          JSON.stringify(
            [...tasks.values()]
              .filter((task) => task.parent.id === parent.id)
              .map((task) => ({
                taskId: task.id,
                kind: task.kind,
                label: task.label,
                notified: task.completion?.notified ?? false,
                collected: task.collected ?? false,
                ...(task.log
                  ? { full_output_path: task.log, output_truncated: task.outputTruncated ?? false }
                  : {}),
                status: task.outcome
                  ? statusText(task.outcome)
                  : task.stoppedBy
                    ? 'stopping'
                    : 'running',
              })),
          ),
        );
      },
    },
    {
      name: 'task_output',
      label: 'task_output',
      description:
        'Inspect a background command or subagent. Command output continues from the previous read. Pass offset to reread a byte range, or pass full_output_path to read or grep. Use ls or find on its parent directory to inspect this session’s logs. Set wait to await completion for a bounded time without cancelling the task on expiry. Reading a completed result sets collected to true and suppresses any undelivered notification. notified reports whether the completion notification was delivered. A timed-out wait does not collect the result. Completion otherwise sends a notification, so polling is unnecessary.',
      parameters: {
        type: 'object',
        properties: {
          taskId: { type: 'string' },
          offset: {
            type: 'integer',
            minimum: 0,
            description:
              'Byte offset to start reading from in the log. Omit to continue from the previous read.',
          },
          wait: {
            type: 'boolean',
            description: 'Wait for completion. A timed-out wait leaves the task running.',
          },
          timeout: {
            type: 'number',
            exclusiveMinimum: 0,
            description: 'Wait in seconds; default 30, capped at 600.',
          },
        },
        required: ['taskId'],
      } as unknown as ToolDefinition['parameters'],
      async execute(
        _id,
        params: { taskId: string; offset?: number; wait?: boolean; timeout?: number },
        signal,
      ) {
        const timeoutMs = clampTimeout(params.timeout, 30, 600) * 1000;
        const task = ownTask(parent.id, params.taskId);
        if (params.wait) {
          using limit = deadline(signal, timeoutMs, 'TASK_WAIT_TIMEOUT');
          await waitTask(task, limit);
        }
        const output =
          task.kind === 'bash' ? readLog(task.log!, params.offset ?? task.cursor) : undefined;
        if (output) task.cursor = output.end;
        if (task.outcome) {
          task.collected = true;
          if (task.completion) task.completion.collected = true;
        }
        const status = task.outcome
          ? statusText(task.outcome)
          : task.stoppedBy
            ? 'stopping'
            : 'running';
        return text(
          [
            `Status: ${status}`,
            `notified: ${task.completion?.notified ?? false}`,
            `collected: ${task.collected ?? false}`,
            ...(output
              ? [
                  `full_output_path: ${task.log}`,
                  `Output (bytes ${output.start}–${output.end} of ${output.size}):`,
                  output.text || '(no output)',
                  ...(task.outputTruncated
                    ? ['Output log exceeded 64 MiB and was truncated.']
                    : []),
                  `nextOffset: ${output.end}`,
                ]
              : task.outcome?.reply
                ? [`Final reply:\n${task.outcome.reply}`]
                : []),
          ].join('\n'),
        );
      },
    },
    {
      name: 'task_stop',
      label: 'task_stop',
      description:
        'Request cancellation of a background task. It remains stopping until its work exits.',
      parameters: {
        type: 'object',
        properties: { taskId: { type: 'string' } },
        required: ['taskId'],
      } as unknown as ToolDefinition['parameters'],
      async execute(_id, params: { taskId: string }) {
        const task = ownTask(parent.id, params.taskId);
        if (task.status !== 'running')
          return text(`The task has already finished: ${statusText(task.outcome!)}`);
        stopTask(task.id, 'model');
        return text(
          'Stop requested. The task is stopping; collect its final status with task_output.',
        );
      },
    },
  ];
}
