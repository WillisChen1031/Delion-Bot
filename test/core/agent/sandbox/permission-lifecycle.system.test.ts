import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { StoredLlmProvider } from '../../../../src/core/agent/llm-config';
import { mockFrames, type MockOpenAiServer, type RecordedRequest } from '../mock-openai-server';

const root = tempRoot('delion-permission-lifecycle-');
const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  provider: null as StoredLlmProvider | null,
  disabled: ['run_code', 'save_run_code_script'],
  mcpToolDefinitions: vi.fn().mockResolvedValue([]),
}));
vi.mock('electron', () => ({
  app: { getPath: () => root, isPackaged: false, getAppPath: () => root },
}));
vi.mock('../../../../src/core/agent/providers', () => ({
  llmProviders: () => (state.provider ? [state.provider] : []),
  usableLlmProviders: () => (state.provider ? [state.provider] : []),
}));
vi.mock('../../../../src/core/capabilities/skills', () => ({
  builtinSkillsDirectory: () => join(root, 'skills'),
  ensureBuiltinSkills: () => {},
  effectiveDisabledSkills: () => new Set<string>(),
  globalSkillDirectories: () => [join(root, 'skills')],
  listGlobalSkills: () => [],
  readDisabledSkillPaths: () => new Set<string>(),
}));
vi.mock('../../../../src/core/capabilities/mcp', () => ({
  mcpToolDefinitions: state.mcpToolDefinitions,
  executeMcpTool: vi.fn(),
}));
vi.mock('../../../../src/core/capabilities/command-dispatch', () => ({}));
vi.mock('../../../../src/core/capabilities/tools', () => ({
  readDisabledTools: () => new Set(state.disabled),
}));
vi.mock('node-pty', () => ({ spawn: vi.fn() }));

import { live, sessionRunning } from '../../../../src/core/agent/session/live';
import {
  PLAN_PROMPT,
  PLAN_RESEARCH_PROMPT,
  DEFAULT_PROMPT,
} from '../../../../src/core/agent/collaboration-prompt';
import {
  archiveProjectSessions,
  moveSession,
  setSessionPermissionMode,
  newSession,
  runLocalSessionCommand,
  updateSessionVisibility,
} from '../../../../src/core/agent/session/commands';
import {
  askSession,
  cancelRun,
  runSubagent,
  shutdownSessions,
} from '../../../../src/core/agent/session/run';
import { askSidechat, openSidechat, closeSidechat } from '../../../../src/core/agent/sidechat';
import {
  chatSessionDirectory,
  chatShareDirectory,
  preloadPi,
  readPermissionMode,
  writePermissionMode,
  insertSubagentSession,
} from '../../../../src/core/agent/session/store';
import { runningTasks } from '../../../../src/core/agent/tasks';
import { localSandboxHelper } from '../../../../src/core/agent/sandbox/confine';
import { locateBash } from '../../../../src/modules/terminal';
import { hostPorts, type Approval, type ApprovalRequest } from '../../../../src/core/ports';
import { provideTestHostPorts } from '../../host-mock';
import { canCreateRestrictedProcess, tempRoot } from '../../host';
import { askInput as input, reply, startMockModel, stopMockModel } from '../../mock-model';

const confirmFullAccess =
  vi.fn<(request: Extract<ApprovalRequest, { kind: 'full' }>) => Promise<boolean>>();
const approveFileChange =
  vi.fn<(request: Extract<ApprovalRequest, { kind: 'file' }>) => Promise<Approval>>();
const approvePlan =
  vi.fn<(request: Extract<ApprovalRequest, { kind: 'plan' }>) => Promise<Approval>>();
const approveCommand = vi.fn<() => Promise<Approval>>(async () => ({
  approved: false,
  reason: 'rejected',
}));
provideTestHostPorts({
  database: () => state.db!,
  desktop: {
    ...hostPorts().desktop,
    approve: async (request) => {
      if (request.kind === 'full')
        return (await confirmFullAccess(request))
          ? { approved: true }
          : { approved: false, reason: 'rejected' };
      if (request.kind === 'file') return approveFileChange(request);
      if (request.kind === 'plan') return approvePlan(request);
      if (request.kind === 'command') return approveCommand();
      return { approved: false, reason: 'rejected' };
    },
  },
  paths: {
    userData: () => join(root, 'user'),
    storage: () => join(root, 'storage'),
    home: () => root,
    temp: () => join(root, 'tmp'),
    documents: () => root,
    bash: locateBash,
  },
  projects: {
    ...hostPorts().projects,
    find: (id) =>
      id === 'workspace-project' ? { name: '课题', path: join(root, 'project') } : null,
  },
});

const backgroundBash = (command: string) => ({
  kind: 'sse' as const,
  frames: [
    mockFrames.toolCallDelta({
      index: 0,
      id: `call-${command.length}`,
      name: 'run_code',
      arguments: JSON.stringify({
        code: 'return tools.sandbox_command(' + JSON.stringify({ command, background: true }) + ')',
      }),
    }),
    mockFrames.finishFrame('tool_calls'),
  ],
});

let server: MockOpenAiServer;

beforeAll(async () => {
  const mock = await startMockModel();
  server = mock.server;
  state.provider = mock.provider;
  state.db = mock.db;
  await preloadPi();
});

afterAll(async () => {
  await shutdownSessions(1000);
  await stopMockModel({ server, db: state.db }, root);
});

async function requestTool(id: string, name: string, args: object) {
  const callId = 'call-' + server.requests.length;
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({ index: 0, id: callId, name, arguments: JSON.stringify(args) }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue(reply('完成'));
  await askSession(id, input(callId));
  const request = server.requests.at(-1)!.body as {
    messages: { role: string; content: string | { text: string }[] }[];
    tools: { function: { name: string } }[];
  };
  const output = request.messages.findLast((message) => message.role === 'tool')?.content;
  if (typeof output !== 'string') throw new Error('Expected a text tool result');
  return {
    names: request.tools.map((item) => item.function.name),
    text: request.messages
      .flatMap(({ content }) =>
        Array.isArray(content) ? content.map((block) => block.text) : [content],
      )
      .join('\n'),
    output,
  };
}

it('PTC 隐藏并拒绝直接调用，重载保持原模式，压缩后采用新设置', async () => {
  state.disabled = ['save_run_code_script'];
  const id = (await newSession(null)).sessionId!;
  state.disabled = ['run_code', 'save_run_code_script'];
  const denied = await requestTool(id, 'write', { path: 'blocked.txt', content: 'no' });
  expect(denied.names.sort()).toEqual([
    'ask_user',
    'exit_plan_mode',
    'get_goal',
    'read_skill',
    'run_code',
    'task',
    'update_goal',
  ]);
  expect(denied.output).toContain('run_code');
  expect(existsSync(join(chatSessionDirectory(id), 'blocked.txt'))).toBe(false);
  await runLocalSessionCommand(id, 'reload', '');
  const current = await requestTool(id, 'run_code', { code: 'return Object.keys(tools)' });
  const names = JSON.parse(current.output) as string[];
  expect(
    [...current.text.matchAll(/^tools\["([^"]+)"\]/gm)].map((match) => match[1]!).sort(),
  ).toEqual(names.sort());
  const session = live.get(id)!.session;
  vi.spyOn(session.settingsManager, 'getCompactionKeepRecentTokens').mockReturnValue(1);
  await session.compact('--trim');
  const native = await requestTool(id, 'write', { path: 'after.txt', content: 'yes' });
  expect(native.names).not.toContain('run_code');
  expect(readFileSync(join(chatSessionDirectory(id), 'after.txt'), 'utf8')).toBe('yes');
});

it('保存的脚本经审批后跨会话复用，使用调用时的工具和权限', async ({ onTestFinished }) => {
  state.disabled = [];
  onTestFinished(() => {
    state.disabled = ['run_code', 'save_run_code_script'];
  });
  const id = (await newSession(null)).sessionId!;
  const content =
    'export default async function(args) { return [args.label, typeof tools.write, typeof tools.save_run_code_script, (await tools.ls()).entries.filter(name=>name.endsWith(".txt"))] }';
  const code =
    'return tools.save_run_code_script(' +
    JSON.stringify({ scope: 'user', name: 'list', content }) +
    ')';
  approveFileChange.mockResolvedValueOnce({ approved: true });
  const saved = await requestTool(id, 'run_code', { code });
  const path = join(root, 'storage', 'ptc', 'list.js').replaceAll('\\', '/');
  expect(saved.output).toEqual(JSON.stringify({ path, scope: 'user' }));
  expect(readFileSync(path, 'utf8')).toBe(content);
  approveFileChange.mockResolvedValueOnce({ approved: true });
  await requestTool(id, 'run_code', {
    code: code.replace('return [args.label', 'return [args.other'),
  });
  expect(readFileSync(path, 'utf8')).toBe(content);
  const invalid = await requestTool(id, 'run_code', {
    path: path.replace('list.js', '../list.js'),
  });
  expect(invalid.output).toContain('save_run_code_script');
  const next = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(next, 'plan');
  writeFileSync(join(chatSessionDirectory(next), 'sample.txt'), 'new');
  const result = await requestTool(next, 'run_code', { path, args: { label: 'current' } });
  expect(result.output).toBe('["current","undefined","undefined",["sample.txt"]]');
  expect(result.text).toContain('Saved run_code paths');
  state.disabled = ['save_run_code_script'];
  await runLocalSessionCommand(next, 'reload', '');
  const disabled = await requestTool(next, 'run_code', { path, args: { label: 'blocked' } });
  expect(disabled.output).not.toContain('sample.txt');
});

it('程序内的工具沿用审批，只有筛选结果进入下一轮，回复保留子调用记录', async () => {
  state.disabled = ['save_run_code_script'];
  const id = (await newSession(null)).sessionId!;
  state.disabled = ['run_code', 'save_run_code_script'];
  await setSessionPermissionMode(id, 'approval');
  const directory = chatSessionDirectory(id);
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, 'sample.txt'), 'selected\nintermediate-only');
  const canRun = process.platform !== 'win32' || canCreateRestrictedProcess(localSandboxHelper());
  approveCommand.mockResolvedValueOnce({ approved: true });
  const code = `
    const [text, found] = await Promise.all([
      tools.read({path: 'sample.txt'}), tools.grep({pattern: 'selected', path: 'sample.txt'})
    ]);
    const command = await tools.sandbox_command({command: 'echo permitted'}).catch(() => null);
    try { await tools.sandbox_command({command: 'echo forbidden'}); }
    catch (error) {
      return [text.output.split('\\n')[0], found.matches.length, command?.output.trim(), error.toolName];
    }
  `;
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'program',
        name: 'run_code',
        arguments: JSON.stringify({ code }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue(reply('完成'));
  const chat = await askSession(id, input('筛选'));
  const request = server.requests.at(-1)!.body as {
    messages: { role: string; content: unknown }[];
  };
  expect(request.messages.filter((message) => message.role === 'tool')).toMatchObject([
    { content: JSON.stringify(['selected', 1, canRun ? 'permitted' : null, 'sandbox_command']) },
  ]);
  expect(JSON.stringify(request)).not.toContain('intermediate-only');
  expect(approveCommand).toHaveBeenCalledTimes(2);
  expect(chat.messages.at(-1)?.toolResults).toMatchObject([
    {
      name: 'run_code',
      output: {
        details: {
          previews: { 'program/1': expect.stringContaining('intermediate-only') },
          calls: [
            { name: 'read', status: 'ok' },
            { name: 'grep', status: 'ok' },
            canRun
              ? { name: 'sandbox_command', status: 'ok' }
              : {
                  name: 'sandbox_command',
                  status: 'error',
                  error: expect.stringContaining('"exitCode":127'),
                },
            { name: 'sandbox_command', status: 'error' },
          ],
        },
      },
    },
  ]);
});

it('程序按当前权限列出工具，切换权限后清空暂存并允许读取后编辑', async () => {
  state.disabled = ['save_run_code_script'];
  const id = (await newSession(null)).sessionId!;
  state.disabled = ['run_code', 'save_run_code_script'];
  const program = async (callId: string, code: string) => {
    server.enqueue({
      kind: 'sse',
      frames: [
        mockFrames.toolCallDelta({
          index: 0,
          id: callId,
          name: 'run_code',
          arguments: JSON.stringify({ code }),
        }),
        mockFrames.finishFrame('tool_calls'),
      ],
    });
    server.enqueue(reply('完成'));
    await askSession(id, input(callId));
    const request = server.requests.at(-1)!.body as {
      messages: { role: string; content: unknown }[];
    };
    return request.messages.findLast((message) => message.role === 'tool')?.content;
  };
  await setSessionPermissionMode(id, 'plan');
  expect(
    await program(
      'inspect',
      `store('key', 1); return [typeof tools.write, typeof tools.ls, typeof tools.task_list]`,
    ),
  ).toBe('["undefined","function","function"]');
  state.mcpToolDefinitions.mockResolvedValueOnce([
    {
      function: {
        name: 'mcp_demo',
        description: 'Sample data',
        parameters: { type: 'object', properties: {} },
      },
      source: { name: 'demo' },
      approvalKey: 'demo',
      execute: async () => ({
        ok: true,
        result: { text: 'source-only', structured: { label: 'after' } },
      }),
    },
  ]);
  await setSessionPermissionMode(id, 'auto-approval');
  expect(
    await program(
      'change',
      `
        const path = 'sample.txt';
        await tools.write({path, content: 'before'});
        const {output} = await tools.read({path});
        const {label} = await tools.mcp_demo();
        await tools.edit({path, oldText: output, newText: label});
        const {matches} = await tools.find({pattern: 'sample.txt'});
        return [load(), matches.length];
      `,
    ),
  ).toBe('[{},1]');
  expect(readFileSync(join(chatSessionDirectory(id), 'sample.txt'), 'utf8')).toBe('after');
  const preview = await program('large', `return 'a'.repeat(40000)+'middle'+'b'.repeat(40000)`);
  const path = /full_output_path: (.+)\]$/.exec(String(preview))![1]!;
  expect(
    await program(
      'recover',
      `const page=await tools.read({path:${JSON.stringify(path)}});return page.output.slice(40000,40006);`,
    ),
  ).toBe('middle');
});

it('连接器工具过多时按需搜索调用，审批与拒绝沿用原链路', async () => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'approval');
  const execute = vi.fn(async () => ({
    ok: true,
    result: { text: 'demo-result', structured: { label: 'loaded' } },
  }));
  state.mcpToolDefinitions.mockResolvedValue(
    Array.from({ length: 70 }, (_, index) => ({
      function: {
        name: `mcp_demo_item${index}`,
        description: `Sample record ${index}`,
        parameters: { type: 'object', properties: { id: { type: 'string' } } },
      },
      source: { name: 'demo' },
      approvalKey: `demo-${index}`,
      readOnly: true,
      execute,
    })),
  );
  const call = (callId: string, name: string, args: unknown) => ({
    kind: 'sse' as const,
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: callId,
        name,
        arguments: JSON.stringify(args),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  const requests: RecordedRequest[] = [];
  const stop = server.onRequest((request) => requests.push(request));
  try {
    server.enqueue(call('early', 'mcp_invoke', { tool_name: 'mcp_demo_item7', arguments: {} }));
    server.enqueue(call('search', 'tool_search', { query: 'mcp_demo_item7' }));
    server.enqueue(call('denied', 'mcp_invoke', { tool_name: 'mcp_demo_item7', arguments: {} }));
    server.enqueue(reply('完成'));
    await askSession(id, input('查找示例记录'));
    const bodies = requests.map(
      ({ body }) =>
        body as {
          tools: { function: { name: string } }[];
          messages: { role: string; content: unknown }[];
        },
    );
    const names = bodies[0]!.tools.map(({ function: { name } }) => name);
    expect(names).toEqual(expect.arrayContaining(['tool_search', 'mcp_invoke']));
    expect(names.filter((name) => name.startsWith('mcp_demo'))).toEqual([]);
    expect(JSON.stringify(bodies[0]!.messages)).toContain('- demo: 70 tools (mcp_demo_item0');
    expect(
      bodies
        .slice(1)
        .every(({ tools }) => JSON.stringify(tools) === JSON.stringify(bodies[0]!.tools)),
    ).toBe(true);
    const results = bodies.at(-1)!.messages.filter((message) => message.role === 'tool');
    expect(JSON.stringify(results[0])).toContain('has not been loaded');
    expect(JSON.stringify(results[1])).toContain('\\"name\\":\\"mcp_demo_item7\\"');
    expect(JSON.stringify(results[2])).toContain('The operation did not run.');
    expect(execute).not.toHaveBeenCalled();

    await setSessionPermissionMode(id, 'auto-approval');
    server.enqueue(
      call('allowed', 'mcp_invoke', { tool_name: 'mcp_demo_item7', arguments: { id: 'b' } }),
    );
    server.enqueue(reply('完成'));
    const direct = await askSession(id, input('继续'));
    expect(JSON.stringify(requests.at(-1)!.body)).toContain('demo-result');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(direct.messages.at(-1)?.toolResults?.map(({ name }) => name)).toEqual([
      'mcp_demo_item7',
    ]);

    state.disabled = ['save_run_code_script'];
    const ptc = (await newSession(null)).sessionId!;
    state.disabled = ['run_code', 'save_run_code_script'];
    await setSessionPermissionMode(ptc, 'auto-approval');
    server.enqueue(
      call('program', 'run_code', {
        code: `
          const hidden = await tools.mcp_demo_item8().catch((error) => error.message);
          await tools.tool_search({query: 'mcp_demo_item8'});
          const {label} = await tools.mcp_demo_item8({id: 'a'});
          return [hidden, label, Object.keys(tools).includes('mcp_demo_item9')];
        `,
      }),
    );
    server.enqueue(reply('完成'));
    const chat = await askSession(ptc, input('查找示例记录'));
    const last = requests.at(-1)!.body as {
      tools: { function: { name: string } }[];
      messages: { role: string; content: unknown }[];
    };
    const declared = last.tools.map(({ function: { name } }) => name);
    expect(declared).toContain('run_code');
    expect(declared.filter((name) => name.startsWith('mcp_') || name === 'tool_search')).toEqual(
      [],
    );
    const context = JSON.stringify(last.messages);
    expect(context).toContain('- demo: 70 tools (mcp_demo_item0');
    expect(context).toContain('Inside run_code, call tools.tool_search');
    expect(context).toContain('tools[\\"tool_search\\"]');
    expect(context).not.toContain('tools[\\"mcp_demo_item0\\"]');
    expect(last.messages.filter((message) => message.role === 'tool').at(-1)?.content).toBe(
      JSON.stringify([
        'mcp_demo_item8: Not loaded. Call tools.tool_search with its name first.',
        'loaded',
        false,
      ]),
    );
    expect(execute).toHaveBeenCalledTimes(2);
    expect(chat.messages.at(-1)?.toolResults?.map(({ name }) => name)).toEqual(['run_code']);
    const stray = await requestTool(ptc, 'mcp_invoke', {
      tool_name: 'mcp_demo_item8',
      arguments: {},
    });
    expect(stray.output).toBe('Tool mcp_invoke not found');
    expect(execute).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    state.mcpToolDefinitions.mockResolvedValue([]);
  }
});

it('完全访问在宿主明确确认后才生效', async () => {
  const parent = (await newSession(null)).sessionId!;
  state
    .db!.prepare('INSERT INTO workspace_settings VALUES (?, ?)')
    .run(`session-permission:${parent}`, 'full');
  expect(readPermissionMode(parent)).toBe('plan');
  confirmFullAccess.mockResolvedValueOnce(false);
  expect((await setSessionPermissionMode(parent, 'full')).permissionMode).toBe('plan');
  expect(readPermissionMode(parent)).toBe('plan');

  let confirm!: (allow: boolean) => void;
  confirmFullAccess.mockReturnValueOnce(new Promise((resolve) => (confirm = resolve)));
  const pending = setSessionPermissionMode(parent, 'full');
  expect(readPermissionMode(parent)).toBe('plan');
  confirm(true);
  expect((await pending).permissionMode).toBe('full');
  expect(confirmFullAccess).toHaveBeenLastCalledWith({
    kind: 'full',
    session: parent,
    signal: expect.any(AbortSignal),
  });
  await setSessionPermissionMode(parent, 'plan');
  confirmFullAccess.mockReturnValueOnce(new Promise((resolve) => (confirm = resolve)));
  const revoked = setSessionPermissionMode(parent, 'full');
  await setSessionPermissionMode(parent, 'approval');
  confirm(true);
  expect((await revoked).permissionMode).toBe('approval');
});

it('受限模型收到真实目录，现有消息中的宿主路径保持不变', async () => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'auto-approval');
  const privacy = chatSessionDirectory(id);
  const share = chatShareDirectory(id);
  const requests: RecordedRequest[] = [];
  const stop = server.onRequest((request) => requests.push(request));
  try {
    server.enqueue(reply('我看到了两个目录。'));
    await askSession(
      id,
      input(`核对 ${join(privacy, 'draft.txt')} 与 ${join(share, 'deliverable.txt')}`),
    );
    const context = JSON.stringify(requests.at(-1)?.body);
    const request = requests.at(-1)!.body as { messages: { role: string; content: string }[] };
    expect(request.messages[0]?.content).not.toContain(DEFAULT_PROMPT);
    expect(context).toContain(`${chatSessionDirectory(id).replaceAll('\\', '/')}`);
    expect(context).toContain(`${chatShareDirectory(id).replaceAll('\\', '/')}`);
    expect(context).not.toContain(`${join(root, 'project').replaceAll('\\', '/')}`);
    expect(context).toContain('Mode: automatic approval');
    expect(context).toContain(JSON.stringify(privacy).slice(1, -1));
    expect(context).toContain(JSON.stringify(share).slice(1, -1));
    expect(context).not.toContain('Pi documentation');
    expect(context).not.toContain('"name":"bash"');
  } finally {
    stop();
  }
});

it('聊天移入项目后使用项目提示，并追加当前项目的权限说明', async () => {
  const projectId = 'workspace-project';
  mkdirSync(join(root, 'project'));
  state
    .db!.prepare(
      `INSERT INTO workspace_entries (id, name, kind, local_path, updated_at)
       VALUES (?, '课题', 'project', ?, ?)`,
    )
    .run(projectId, join(root, 'project'), new Date().toISOString());
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'auto-approval');
  server.enqueue(reply('聊天准备就绪。'));
  await askSession(id, input('准备开始'));

  moveSession(id, projectId);
  server.enqueue(reply('项目准备就绪。'));
  await askSession(id, input('继续'));

  const request = server.requests.at(-1)!.body as {
    messages: { role: string; content: unknown }[];
    tools: unknown[];
  };
  const system = JSON.stringify(request.messages.filter(({ role }) => role === 'system'));
  expect(system).toContain('## Project workspace');
  expect(system).toContain(join(root, 'project').replaceAll('\\', '/'));
  expect(system).not.toMatch(/\/(share|privacy)\b/);
  const permission = JSON.stringify(
    request.messages.findLast(({ content }) =>
      JSON.stringify(content).includes('## Current permissions'),
    ),
  );
  expect(permission).toContain('Mode: automatic approval');
  expect(permission).toContain(`Working directory: ${join(root, 'project').replaceAll('\\', '/')}`);
  expect(permission).not.toMatch(/\/(share|privacy)\b/);
  expect(JSON.stringify(request.tools)).not.toMatch(/\/(share|privacy)\b/);
});

it('降权时停止完全访问的后台命令，保留正在回答的会话', async () => {
  state.disabled = ['save_run_code_script'];
  const id = (await newSession(null)).sessionId!;
  state.disabled = ['run_code', 'save_run_code_script'];
  writePermissionMode(id, 'full');
  const marker = 'delion-perm-sleep-marker';
  server.enqueue(backgroundBash(`sleep 20; echo ${marker}`));
  server.enqueue(reply('后台已起', 1500));
  const run = askSession(id, input('跑后台'));
  await vi.waitFor(() => expect(runningTasks(id)).toHaveLength(1), { timeout: 10_000 });
  const entry = live.get(id);
  expect((await setSessionPermissionMode(id, 'plan')).permissionMode).toBe('plan');
  expect(live.get(id)).toBe(entry);
  expect(sessionRunning(id)).toBe(true);
  await run;
  await vi.waitFor(() => expect(runningTasks(id)).toEqual([]), { timeout: 10_000 });
  if (process.platform !== 'win32') {
    const ps = spawnSync('ps', ['-eo', 'args='], { encoding: 'utf8' });
    expect(ps.stdout).not.toContain(marker);
  }
}, 30_000);

it('运行中和回合间切换权限时更新模式指令，并维持对话和工具表', async () => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'approval');
  const start = server.requests.length;
  const requests = () =>
    server.requests
      .slice(start)
      .map(
        ({ body }) => body as { messages: { role: string; content: unknown }[]; tools: unknown[] },
      );
  let approvalSignal: AbortSignal | undefined;
  approveFileChange.mockImplementationOnce(({ signal }) => {
    approvalSignal = signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ approved: true }), { once: true }),
    );
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'pending-write',
        name: 'write',
        arguments: JSON.stringify({
          path: `${chatShareDirectory(id).replaceAll('\\', '/')}/pending.txt`,
          content: 'pending',
        }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue(reply('当前只读'));
  const run = askSession(id, input('写入文件'));
  await vi.waitFor(() => expect(approvalSignal).toBeDefined());
  const entry = live.get(id);
  expect((await setSessionPermissionMode(id, 'plan')).permissionMode).toBe('plan');
  expect(approvalSignal?.aborted).toBe(true);
  await run;
  expect(existsSync(join(chatShareDirectory(id), 'pending.txt'))).toBe(false);
  expect(live.get(id)).toBe(entry);

  const [first, second] = requests();
  expect(first!.messages[0]?.content).not.toContain(DEFAULT_PROMPT);
  expect(JSON.stringify(first!.messages)).toContain('Mode: request approval');
  expect(second!.messages.slice(1, first!.messages.length)).toEqual(first!.messages.slice(1));
  expect(second!.tools).toEqual(first!.tools);
  expect(JSON.stringify(second!.messages.slice(first!.messages.length))).toContain('Mode: plan');

  await setSessionPermissionMode(id, 'auto-approval');
  server.enqueue(reply('当前自动批准'));
  await askSession(id, input('查看状态'));
  const third = requests().at(-1)!;
  expect(third.messages[0]?.content).toContain(
    `<collaboration_mode>\n${DEFAULT_PROMPT}\n</collaboration_mode>`,
  );
  expect(live.get(id)).toBe(entry);
  expect(third.messages.slice(1, second!.messages.length)).toEqual(second!.messages.slice(1));
  expect(third.tools).toEqual(second!.tools);
  expect(JSON.stringify(third.messages.slice(second!.messages.length))).toContain(
    'Mode: automatic approval',
  );
  await setSessionPermissionMode(id, 'approval');
  server.enqueue(reply('当前请求批准'));
  await askSession(id, input('查看权限'));
  expect(requests().at(-1)!.messages[0]).toEqual(third.messages[0]);
}, 30_000);

it.each(['subagent', 'sidechat'] as const)(
  '%s 继承计划权限，只接收探索提示并返回结果',
  async (kind) => {
    const id = (await newSession(null)).sessionId!;
    await setSessionPermissionMode(id, 'plan');
    server.enqueue(reply('Planning'));
    await askSession(id, input('Plan a change'));
    const start = server.requests.length;
    const target = `${kind}-research.txt`;
    server.enqueue({
      kind: 'sse',
      frames: [
        mockFrames.toolCallDelta({
          index: 0,
          id: `${kind}-write`,
          name: 'write',
          arguments: JSON.stringify({
            path: `${chatShareDirectory(id).replaceAll('\\', '/')}/${target}`,
            content: 'blocked',
          }),
        }),
        mockFrames.finishFrame('tool_calls'),
      ],
    });
    server.enqueue(reply('Research findings'));
    if (kind === 'subagent') {
      const child = insertSubagentSession(id, 'Research', chatSessionDirectory(id));
      const result = await runSubagent(child, 'Inspect the change', undefined, () => {});
      expect(result.reply).toBe('Research findings');
    } else {
      await openSidechat(id);
      await askSidechat(id, input('Inspect the change'));
    }
    expect(readPermissionMode(id)).toBe('plan');
    expect(existsSync(join(chatShareDirectory(id), target))).toBe(false);
    const request = server.requests[start]!.body as {
      messages: { role: string; content: string }[];
      tools: { function: { name: string } }[];
    };
    expect(request.messages[0]?.content).toContain(PLAN_RESEARCH_PROMPT);
    expect(request.messages[0]?.content).not.toContain(PLAN_PROMPT);
    expect(request.messages[0]?.content).not.toContain('## Asking the user');
    const tools = request.tools.map(({ function: tool }) => tool.name);
    expect(tools).not.toContain('exit_plan_mode');
    expect(tools).not.toContain('ask_user');
    const permissions = request.messages.findLast(({ content }) =>
      JSON.stringify(content).includes('## Current permissions'),
    );
    expect(permissions).toBeDefined();
    expect(JSON.stringify(permissions?.content)).not.toContain('exit_plan_mode');
    if (kind === 'sidechat') {
      await setSessionPermissionMode(id, 'approval');
      server.enqueue(reply('Analysis complete'));
      await askSidechat(id, input('Summarize the findings'));
      const resumed = server.requests.at(-1)!.body as { messages: { content: string }[] };
      expect(resumed.messages[0]?.content).not.toContain(PLAN_RESEARCH_PROMPT);
      expect(resumed.messages[0]?.content).not.toContain(DEFAULT_PROMPT);
      await closeSidechat(id);
      server.enqueue(reply('Main session resumed'));
      await askSession(id, input('Continue the main session'));
      await openSidechat(id);
      server.enqueue(reply('Another side answer'));
      await askSidechat(id, input('One more question'));
      const reopened = server.requests.at(-1)!.body as { messages: { content: string }[] };
      expect(reopened.messages[0]?.content).not.toContain(DEFAULT_PROMPT);
      await closeSidechat(id);
    }
  },
);

it.each([
  ['归档会话', (id: string) => updateSessionVisibility(id, { archived: true })],
  ['批量归档', () => archiveProjectSessions(null)],
] as const)('%s取消正在等待批准的写入', async (_label, archive) => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'approval');
  const destination = join(chatShareDirectory(id), 'archived.txt');
  let approvalSignal: AbortSignal | undefined;
  approveFileChange.mockImplementationOnce(({ signal }) => {
    approvalSignal = signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ approved: true }), { once: true }),
    );
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'archive-write',
        name: 'write',
        arguments: JSON.stringify({
          path: `${chatShareDirectory(id).replaceAll('\\', '/')}/archived.txt`,
          content: 'pending',
        }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  const run = askSession(id, input('写入测试文件'));
  await vi.waitFor(() => expect(approvalSignal).toBeDefined());
  archive(id);
  await run;
  expect(approvalSignal?.aborted).toBe(true);
  expect(existsSync(destination)).toBe(false);
  await expect(askSession(id, input('再次写入'))).rejects.toThrow('请先恢复已归档的会话');
});

it('计划批准从下一步进入自动批准，同批写入仍被拒绝，删除仍需批准', async () => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'plan');
  const start = server.requests.length;
  approvePlan.mockImplementationOnce(async () => {
    expect(readPermissionMode(id)).toBe('plan');
    return { approved: true };
  });
  const writes = approveFileChange.mock.calls.length;
  approveFileChange.mockImplementationOnce(async ({ action }) => {
    expect(readPermissionMode(id)).toBe('auto-approval');
    expect(action).toBe('delete');
    expect(existsSync(join(chatShareDirectory(id), 'approved.txt'))).toBe(true);
    return { approved: false, reason: 'rejected' };
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'review',
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan: '# Plan\nInspect and update the report.' }),
      }),
      mockFrames.toolCallDelta({
        index: 1,
        id: 'premature',
        name: 'write',
        arguments: JSON.stringify({
          path: `${chatShareDirectory(id).replaceAll('\\', '/')}/premature.txt`,
          content: 'blocked',
        }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'approved-step',
        name: 'write',
        arguments: JSON.stringify({
          path: `${chatShareDirectory(id).replaceAll('\\', '/')}/approved.txt`,
          content: 'done',
        }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'delete-step',
        name: 'delete',
        arguments: JSON.stringify({
          path: `${chatShareDirectory(id).replaceAll('\\', '/')}/approved.txt`,
        }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue(reply('Done'));
  await askSession(id, input('Plan the change'));
  expect(readPermissionMode(id)).toBe('auto-approval');
  expect(existsSync(join(chatShareDirectory(id), 'premature.txt'))).toBe(false);
  expect(existsSync(join(chatShareDirectory(id), 'approved.txt'))).toBe(true);
  expect(approveFileChange.mock.calls.length).toBe(writes + 1);
  const requests = server.requests
    .slice(start)
    .map(
      ({ body }) => body as { tools: unknown[]; messages: { role: string; content: unknown }[] },
    );
  expect(requests[1]!.tools).toEqual(requests[0]!.tools);
  expect(requests[0]!.messages[0]?.content).toContain(
    `<collaboration_mode>\n${PLAN_PROMPT}\n</collaboration_mode>`,
  );
  expect(requests[1]!.messages[0]?.content).toContain(
    `<collaboration_mode>\n${DEFAULT_PROMPT}\n</collaboration_mode>`,
  );
  expect(requests[2]!.messages[0]?.content).toContain(
    `<collaboration_mode>\n${DEFAULT_PROMPT}\n</collaboration_mode>`,
  );
});

it('继续规划的意见返回模型，且口头同意不切换权限', async () => {
  const id = (await newSession(null)).sessionId!;
  await setSessionPermissionMode(id, 'plan');
  approvePlan.mockResolvedValueOnce({
    approved: false,
    reason: 'rejected',
    note: 'Include validation',
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'revise-review',
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan: '# Plan\nUpdate the report.' }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  server.enqueue(reply('I will add validation.'));
  await askSession(id, input('Yes, go ahead'));
  expect(readPermissionMode(id)).toBe('plan');
  expect(JSON.stringify(server.requests.at(-1)!.body)).toContain('Include validation');
});

it('取消计划审核保持模式，斜杠命令可显式进入和退出', async () => {
  const id = (await newSession(null)).sessionId!;
  await runLocalSessionCommand(id, 'plan', '');
  expect(readPermissionMode(id)).toBe('plan');
  let reviewSignal: AbortSignal | undefined;
  approvePlan.mockImplementationOnce(({ signal }) => {
    reviewSignal = signal;
    return new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve({ approved: true }), { once: true }),
    );
  });
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.toolCallDelta({
        index: 0,
        id: 'cancel-review',
        name: 'exit_plan_mode',
        arguments: JSON.stringify({ plan: '# Plan\nUpdate the report.' }),
      }),
      mockFrames.finishFrame('tool_calls'),
    ],
  });
  const run = askSession(id, input('Plan a change'));
  await vi.waitFor(() => expect(reviewSignal).toBeDefined());
  cancelRun(id);
  await run;
  expect(readPermissionMode(id)).toBe('plan');
  await runLocalSessionCommand(id, 'plan', 'off');
  expect(readPermissionMode(id)).toBe('auto-approval');
  server.enqueue(reply('I will inspect the report.'));
  await runLocalSessionCommand(id, 'plan', 'Inspect the report');
  expect(readPermissionMode(id)).toBe('plan');
});

it('/permission 切换权限，完全访问仍须确认', async () => {
  const id = (await newSession(null)).sessionId!;
  const lastReply = async (args: string) =>
    (await runLocalSessionCommand(id, 'permission', args)).at(-1)!.reply;
  expect(await lastReply('')).toContain('自动批准');
  await lastReply('approval');
  expect(readPermissionMode(id)).toBe('approval');
  confirmFullAccess.mockResolvedValueOnce(false);
  expect(await lastReply('full')).toContain('未切换');
  expect(readPermissionMode(id)).toBe('approval');
  expect(await lastReply('admin')).toContain('用法');
  expect(readPermissionMode(id)).toBe('approval');
});
