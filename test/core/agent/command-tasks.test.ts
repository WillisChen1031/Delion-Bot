import { randomUUID } from 'node:crypto';
import { statSync } from 'node:fs';
import { afterEach, expect, it, vi } from 'vitest';
import {
  executeCommand,
  localBash,
  runningTasks,
  disposeSessionTasks,
  stopSessionCommands,
  stopTask,
  stopUserTask,
  taskControls,
  taskHistory,
  trackTask,
  type BashRunner,
  type TaskOutcome,
  type TaskParent,
} from '../../../src/core/agent/tasks';
import { loadPi } from '../../../src/core/agent/pi';
import { defaultSessionPreferences } from '../../../src/core/protocol/session-preferences';
import { provideTestHostPorts } from '../host-mock';
import { runWithDeadline } from '../../../src/core/agent/timeout';
import { hostPorts, requestApproval, type Approval } from '../../../src/core/ports';

provideTestHostPorts({});
const notices = vi.fn();
const owners: string[] = [];
const parent = (): TaskParent => {
  const id = randomUUID();
  owners.push(id);
  return {
    id,
    publish: () => {},
    deliver: async (...args) => {
      notices(...args);
    },
  };
};
const call = (owner: TaskParent, name: string, args: object, signal?: AbortSignal) =>
  taskControls(owner)
    .find((tool) => tool.name === name)!
    .execute('id', args, signal, undefined, undefined as never);
const text = (result: Awaited<ReturnType<typeof call>>) =>
  result.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('');

afterEach(async () => {
  await Promise.all(owners.splice(0).map(disposeSessionTasks));
  notices.mockClear();
  vi.useRealTimers();
  provideTestHostPorts({});
});

it('retains completed subagents in task history when a waiter collects the result without a notice', async () => {
  const owner = parent();
  const done = Promise.withResolvers<TaskOutcome>();
  const id = randomUUID();
  trackTask({ id, parent: owner, kind: 'subagent', label: 'Review', stop: () => {} }, done.promise);
  expect(taskHistory(owner.id)).toEqual([expect.objectContaining({ id, status: 'running' })]);
  const waiting = call(owner, 'task_output', { taskId: id, wait: true });
  done.resolve({ status: 'completed', reply: 'Reviewed' });
  const result = text(await waiting);
  expect(result).toContain('notified: false');
  expect(result).toContain('collected: true');
  expect(notices).not.toHaveBeenCalled();
  expect(runningTasks(owner.id)).toEqual([]);
  expect(taskHistory(owner.id)).toEqual([
    expect.objectContaining({
      id,
      kind: 'subagent',
      status: 'completed',
      finishedAt: expect.any(Number),
    }),
  ]);
  expect(taskHistory(parent().id)).toEqual([]);
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toMatchObject([
    { taskId: id, status: 'completed', notified: false, collected: true },
  ]);
});

it('returns the user stop reason to a model waiting for a subagent', async () => {
  const owner = parent();
  const done = Promise.withResolvers<TaskOutcome>();
  const id = randomUUID();
  trackTask(
    {
      id,
      parent: owner,
      kind: 'subagent',
      label: 'Review',
      stop: () => done.resolve({ status: 'stopped' }),
    },
    done.promise,
  );
  const waiting = call(owner, 'task_output', { taskId: id, wait: true });
  stopUserTask(owner.id, id);
  expect(text(await waiting)).toContain('The user stopped it manually');
  expect(notices).not.toHaveBeenCalled();
});

it('returns the user stop reason from an attached foreground command', async () => {
  const owner = parent();
  const started = Promise.withResolvers<void>();
  const done = Promise.withResolvers<TaskOutcome>();
  const execution = executeCommand(
    owner,
    'build',
    { timeoutMs: 1000, background: false, signal: new AbortController().signal },
    async (_command, options) => {
      options.onStart?.();
      options.signal.addEventListener('abort', () => done.resolve({ status: 'stopped' }), {
        once: true,
      });
      started.resolve();
      return done.promise;
    },
  );
  await started.promise;
  stopUserTask(owner.id, runningTasks(owner.id)[0]!.id);
  expect(await execution).toMatchObject({
    kind: 'foreground',
    outcome: { status: 'stopped', error: expect.stringContaining('The user stopped it manually') },
  });
  expect(notices).not.toHaveBeenCalled();
});

it('程序内的命令到期即停止，即便有后台容量也不移交', async () => {
  const owner = parent();
  const result = await runWithDeadline(undefined, 1000, 'RUN_CODE_TIMEOUT', (signal) =>
    executeCommand(
      owner,
      'build',
      { timeoutMs: 20, background: false, signal },
      async (_command, options) => {
        options.onStart?.();
        return new Promise((resolve) =>
          options.signal.addEventListener('abort', () => resolve({ status: 'stopped' })),
        );
      },
    ),
  );
  expect(result).toMatchObject({ kind: 'foreground', outcome: { timedOut: true } });
  expect(runningTasks(owner.id)).toEqual([]);
});

it('前台等待到期移交同一命令，输出增量读取，完成由等待者收集且不重复通知', async () => {
  const owner = parent();
  const controller = new AbortController();
  const done = Promise.withResolvers<TaskOutcome>();
  let options!: Parameters<BashRunner>[1];
  const run = vi.fn<BashRunner>(async (_command, value) => {
    options = value;
    value.onStart?.();
    value.onData(Buffer.from('before\n'));
    return done.promise;
  });
  const result = await executeCommand(
    owner,
    'build',
    { timeoutMs: 30, background: false, signal: controller.signal },
    run,
  );
  expect(result.kind).toBe('promoted');
  if (result.kind === 'foreground') throw new Error('Expected background ownership');
  const id = result.taskId;
  controller.abort();
  expect(options.signal.aborted).toBe(false);
  options.onData(Buffer.from('after\n'));
  const waiting = call(owner, 'task_output', { taskId: id, wait: true });
  done.resolve({ status: 'completed', exitCode: 0 });
  const output = text(await waiting);
  expect(output).toContain('after');
  expect(output).not.toContain('before');
  expect(run).toHaveBeenCalledTimes(1);
  expect(notices).not.toHaveBeenCalled();
  expect(runningTasks(owner.id)).toHaveLength(0);
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toMatchObject([
    { taskId: id, status: 'completed' },
  ]);
  expect(taskHistory(owner.id)).toEqual([
    expect.objectContaining({
      id,
      kind: 'bash',
      status: 'completed',
      finishedAt: expect.any(Number),
    }),
  ]);
  await expect(call(parent(), 'task_output', { taskId: id })).rejects.toThrow();
});

it('后台命令运行满 1 小时即停止并记为失败，照常通知模型原因', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const owner = parent();
  const result = await executeCommand(
    owner,
    'serve',
    { timeoutMs: 1000, background: true, signal: new AbortController().signal },
    async (_command, options) => {
      options.onStart?.();
      return new Promise((resolve) =>
        options.signal.addEventListener('abort', () => resolve({ status: 'stopped' })),
      );
    },
  );
  expect(result.kind).toBe('background');
  await vi.advanceTimersByTimeAsync(defaultSessionPreferences.backgroundTimeout * 60_000 - 1);
  expect(runningTasks(owner.id)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  const [notice, wake] = notices.mock.calls[0] as [{ text: string }, boolean];
  expect(wake).toBe(true);
  expect(notice.text).toContain('Status: failed: The command reached the 60-minute limit');
});

it('前台正常完成不留下后台任务或额外完成通知', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const owner = parent();
  await expect(
    executeCommand(
      owner,
      'check',
      { timeoutMs: 100, background: false, signal: new AbortController().signal },
      async () => ({ status: 'completed', exitCode: 0 }),
    ),
  ).resolves.toEqual({ kind: 'foreground', outcome: { status: 'completed', exitCode: 0 } });
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toEqual([]);
  expect(notices).not.toHaveBeenCalled();
});

it('取消前台等待会停止命令并等到清理结束', async () => {
  const owner = parent();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const cleaned = Promise.withResolvers<TaskOutcome>();
  let stopped = false;
  const pending = executeCommand(
    owner,
    'check',
    { timeoutMs: 1000, background: false, signal: controller.signal },
    async (_command, options) => {
      options.onStart?.();
      options.signal.addEventListener(
        'abort',
        () => {
          stopped = true;
        },
        { once: true },
      );
      started.resolve();
      return cleaned.promise;
    },
  );
  const rejected = expect(pending).rejects.toThrow();
  await started.promise;
  controller.abort(new Error('cancelled'));
  await vi.waitFor(() => expect(stopped).toBe(true));
  expect(runningTasks(owner.id)).toHaveLength(1);
  cleaned.resolve({ status: 'stopped' });
  await rejected;
  expect(runningTasks(owner.id)).toHaveLength(0);
  expect(notices).not.toHaveBeenCalled();
});

it('后台限时等待到期不取消任务，读取后撤销尚未送达的完成通知', async () => {
  const owner = parent();
  const done = Promise.withResolvers<TaskOutcome>();
  let signal: AbortSignal | undefined;
  const result = await executeCommand(
    owner,
    'server',
    { timeoutMs: 1, background: true, signal: new AbortController().signal },
    async (_command, options) => {
      signal = options.signal;
      return done.promise;
    },
  );
  if (result.kind === 'foreground') throw new Error('Expected background ownership');
  const timedOut = text(
    await call(owner, 'task_output', { taskId: result.taskId, wait: true, timeout: 0.01 }),
  );
  expect(timedOut).toContain('collected: false');
  expect(signal!.aborted).toBe(false);
  done.resolve({ status: 'completed' });
  await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toMatchObject([
    { taskId: result.taskId, status: 'completed', notified: false, collected: false },
  ]);
  const notice = notices.mock.calls[0]![0];
  await call(owner, 'task_output', { taskId: result.taskId });
  expect(notice.collected).toBe(true);
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toMatchObject([
    { taskId: result.taskId, status: 'completed', notified: false, collected: true },
  ]);
});

it('没有后台控制器时到期取消，准备阶段超时不会启动或移交命令', async () => {
  const outcome = await executeCommand(
    undefined,
    'check',
    { timeoutMs: 10, background: false, signal: new AbortController().signal },
    async (_command, options) => {
      await new Promise<void>((resolve) =>
        options.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { status: 'stopped' };
    },
  );
  expect(outcome).toMatchObject({
    kind: 'foreground',
    outcome: { status: 'failed', timedOut: true, error: expect.any(String) },
  });
  const owner = parent();
  const result = await executeCommand(
    owner,
    'prepare',
    { timeoutMs: 10, background: false, signal: new AbortController().signal },
    async (_command, options) => {
      await new Promise<void>((resolve) =>
        options.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { status: 'stopped' };
    },
  );
  expect(result).toMatchObject({
    kind: 'foreground',
    outcome: { status: 'failed', timedOut: true },
  });
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toEqual([]);
});

it('达到任务额度时前台退回取消期限，显式后台请求被拒绝且不启动', async () => {
  const owner = parent();
  const run: BashRunner = async (_command, options) => {
    await new Promise<void>((resolve) =>
      options.signal.addEventListener('abort', () => resolve(), { once: true }),
    );
    return { status: 'stopped' };
  };
  for (let index = 0; index < 10; index++)
    await executeCommand(
      owner,
      'background',
      { timeoutMs: 1, background: true, signal: new AbortController().signal },
      run,
    );
  const denied = vi.fn(run);
  await expect(
    executeCommand(
      owner,
      'denied',
      { timeoutMs: 1, background: true, signal: new AbortController().signal },
      denied,
    ),
  ).resolves.toMatchObject({
    kind: 'foreground',
    outcome: {
      status: 'failed',
      errorCode: 'BACKGROUND_CAPACITY_EXCEEDED',
      backgroundUnavailable: 'capacity',
    },
  });
  expect(denied).not.toHaveBeenCalled();
  await expect(
    executeCommand(
      owner,
      'foreground',
      { timeoutMs: 10, background: false, signal: new AbortController().signal },
      run,
    ),
  ).resolves.toMatchObject({
    kind: 'foreground',
    outcome: { status: 'failed', timedOut: true, backgroundUnavailable: 'capacity' },
  });
  expect(runningTasks(owner.id)).toHaveLength(10);
});

it('停止读取只取消等待，权限所有者撤销会取消其子会话的后台命令', async () => {
  const root = parent();
  const owner = { ...parent(), permissionOwner: root.id };
  let workerSignal: AbortSignal | undefined;
  const result = await executeCommand(
    owner,
    'background',
    { timeoutMs: 1, background: true, signal: new AbortController().signal },
    async (_command, options) => {
      workerSignal = options.signal;
      await new Promise<void>((resolve) =>
        options.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      return { status: 'stopped' };
    },
  );
  if (result.kind === 'foreground') throw new Error('Expected background ownership');
  const controller = new AbortController();
  const waiting = call(
    owner,
    'task_output',
    { taskId: result.taskId, wait: true },
    controller.signal,
  );
  const rejected = expect(waiting).rejects.toThrow();
  controller.abort(new Error('stop waiting'));
  await rejected;
  expect(workerSignal!.aborted).toBe(false);
  stopSessionCommands(root.id);
  await call(owner, 'task_output', { taskId: result.taskId, wait: true });
  expect(workerSignal!.aborted).toBe(true);
  expect(runningTasks(owner.id)).toHaveLength(0);
});

it('会话销毁等待正在停止的任务退出，随后移除记录且不再发布或投递', async () => {
  const publish = vi.fn();
  const owner = { ...parent(), publish };
  const done = Promise.withResolvers<TaskOutcome>();
  const result = await executeCommand(
    owner,
    'background',
    { timeoutMs: 1, background: true, signal: new AbortController().signal },
    async () => done.promise,
  );
  if (result.kind === 'foreground') throw new Error('Expected background ownership');
  stopTask(result.taskId, 'user');
  const disposing = disposeSessionTasks(owner.id);
  publish.mockClear();
  expect(runningTasks(owner.id)).toHaveLength(1);
  done.resolve({ status: 'stopped' });
  await disposing;
  expect(publish).not.toHaveBeenCalled();
  expect(notices).not.toHaveBeenCalled();
  expect(JSON.parse(text(await call(owner, 'task_list', {})))).toEqual([]);
});

it('命令内部等待审批不消耗前台期限，也不会因用户迟迟未答复而转后台或被杀', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });
  const approval = Promise.withResolvers<Approval>();
  const done = Promise.withResolvers<TaskOutcome>();
  const approve = vi.fn(async () => approval.promise);
  provideTestHostPorts({ desktop: { ...hostPorts().desktop, approve } });
  const owner = parent();
  let workerSignal: AbortSignal | undefined;
  const pending = executeCommand(
    owner,
    'command',
    { timeoutMs: 100, background: false, signal: new AbortController().signal },
    async (_command, options) => {
      workerSignal = options.signal;
      await requestApproval({
        kind: 'tool',
        session: owner.id,
        title: 'approve',
        fields: [],
        signal: options.signal,
      });
      options.onStart?.();
      return done.promise;
    },
  );
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  try {
    await vi.advanceTimersByTimeAsync(600_000);
    expect(approve).toHaveBeenCalledTimes(1);
    expect(settled).toBe(false);
    expect(workerSignal!.aborted).toBe(false);
  } finally {
    approval.resolve({ approved: true });
    done.resolve({ status: 'completed', exitCode: 0 });
  }
  await expect(pending).resolves.toMatchObject({
    kind: 'foreground',
    outcome: { status: 'completed' },
  });
});

const flood =
  (chunk: Buffer, pace: () => void = () => {}): BashRunner =>
  async (_command, options) => {
    options.onStart?.();
    while (!options.signal.aborted) {
      options.onData(chunk);
      pace();
      await Promise.resolve();
    }
    return { status: 'stopped' };
  };
const foreground = { timeoutMs: 60_000, background: false };

it('一秒内输出超过速率阈值时停止命令，以失败返回原因', async () => {
  const result = await executeCommand(
    undefined,
    'yes',
    { ...foreground, signal: new AbortController().signal },
    flood(Buffer.alloc(1024 * 1024)),
  );
  expect(result).toMatchObject({
    kind: 'foreground',
    outcome: {
      status: 'failed',
      errorCode: 'COMMAND_OUTPUT_LIMIT',
      error: expect.stringContaining('more than 4 MiB of output within one second'),
    },
  });
});

it('输出速度不高但总量超过阈值时停止命令，以失败返回原因', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  let written = 0;
  const chunk = Buffer.alloc(2 * 1024 * 1024);
  const result = await executeCommand(
    undefined,
    'tail -f',
    { ...foreground, signal: new AbortController().signal },
    flood(chunk, () => {
      written += chunk.length;
      vi.setSystemTime(Date.now() + 1000);
    }),
  );
  expect(written).toBe(defaultSessionPreferences.outputLimit * 1024 * 1024 + chunk.length);
  expect(result).toMatchObject({
    outcome: {
      status: 'failed',
      errorCode: 'COMMAND_OUTPUT_LIMIT',
      error: expect.stringMatching(/more than 64 MiB of output and/),
    },
  });
});

it('后台时长和输出总量按会话设置的阈值停止命令', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const owner: TaskParent = {
    ...parent(),
    commandLimits: { backgroundTimeout: 1, outputRateLimit: 64, outputLimit: 1 },
  };
  await executeCommand(
    owner,
    'serve',
    { timeoutMs: 1000, background: true, signal: new AbortController().signal },
    async (_command, options) => {
      options.onStart?.();
      return new Promise((resolve) =>
        options.signal.addEventListener('abort', () => resolve({ status: 'stopped' })),
      );
    },
  );
  await vi.advanceTimersByTimeAsync(59_999);
  expect(runningTasks(owner.id)).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  expect((notices.mock.calls[0] as [{ text: string }])[0].text).toContain(
    'Status: failed: The command reached the 1-minute limit',
  );
  await expect(
    executeCommand(
      owner,
      'cat big.log',
      { ...foreground, signal: new AbortController().signal },
      flood(Buffer.alloc(256 * 1024)),
    ),
  ).resolves.toMatchObject({
    outcome: {
      status: 'failed',
      errorCode: 'COMMAND_OUTPUT_LIMIT',
      error: expect.stringMatching(/more than 1 MiB of output and/),
    },
  });
});

it('输出少但耗时长的后台构建不受输出熔断影响', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const owner = parent();
  await executeCommand(
    owner,
    'build',
    { timeoutMs: 1000, background: true, signal: new AbortController().signal },
    async (_command, options) => {
      options.onStart?.();
      for (let minute = 0; minute < 50; minute += 1) {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        options.onData(Buffer.alloc(1024, 'x'));
      }
      return { status: 'completed', exitCode: 0 };
    },
  );
  await vi.advanceTimersByTimeAsync(50 * 60_000);
  await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1));
  expect((notices.mock.calls[0] as [{ text: string }])[0].text).toContain('Status: completed');
});

it.skipIf(process.platform === 'win32').each(['yes', 'cat /dev/zero'])(
  '%s 在阈值内被终止并说明原因，日志不再增长',
  async (command) => {
    const { createLocalBashOperations } = await loadPi();
    const owner = parent();
    await executeCommand(
      owner,
      command,
      { timeoutMs: 1000, background: true, signal: new AbortController().signal },
      localBash(createLocalBashOperations(), process.cwd()),
    );
    await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1), { timeout: 10_000 });
    const notice = (notices.mock.calls[0] as [{ text: string }])[0].text;
    expect(notice).toContain('Status: failed: The command wrote more than');
    const log = /full_output_path: (.+)/.exec(notice)![1]!;
    const size = statSync(log).size;
    expect(size).toBeLessThanOrEqual(defaultSessionPreferences.outputLimit * 1024 * 1024);
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(statSync(log).size).toBe(size);
  },
  15_000,
);
