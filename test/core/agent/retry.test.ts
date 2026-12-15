import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import type { StoredLlmProvider } from '../../../src/core/agent/llm-config';
import { mockFrames, type MockOpenAiServer } from './mock-openai-server';

const root = mkdtempSync(join(tmpdir(), 'delion-retry-'));
const state = vi.hoisted(() => ({
  db: null as Database.Database | null,
  provider: null as StoredLlmProvider | null,
}));
vi.mock('electron', () => ({ app: { getPath: () => root }, shell: {} }));
vi.mock('../../../src/core/agent/providers', () => ({
  llmProviders: () => (state.provider ? [state.provider] : []),
  usableLlmProviders: () => (state.provider ? [state.provider] : []),
}));
vi.mock('../../../src/core/agent/environment', () => ({
  agentEnvironment: () => ({
    sessionOptions: async () => ({
      appendSystemPrompt: [],
      customTools: [],
      shellPath: process.env.SHELL ?? 'bash',
      skillPaths: [],
      globalSkillDirs: [],
      disabledSkills: new Set(),
      disabledTools: [],
    }),
  }),
}));

import { hostPorts } from '../../../src/core/ports';
import { newSession } from '../../../src/core/agent/session/commands';
import {
  askSession,
  OUTPUT_BUDGET_RETRIES,
  shutdownSessions,
} from '../../../src/core/agent/session/run';
import { preloadPi } from '../../../src/core/agent/session/store';
import { provideTestHostPorts } from '../host-mock';
import { askInput, reply, startMockModel, stopMockModel } from '../mock-model';

provideTestHostPorts({ database: () => state.db! });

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

it('模型请求失败自动重试时把重试状态推给界面，成功后清除', async () => {
  const id = (await newSession(null)).sessionId!;
  server.enqueue({ kind: 'status', status: 500 });
  server.enqueue(reply('恢复'));

  const chat = await askSession(id, askInput('继续'));

  const updates = vi
    .mocked(hostPorts().broadcaster.send)
    .mock.calls.filter(([channel]) => channel === 'agent:session-update')
    .map(([, payload]) => (payload as { chat: { retry?: { attempt: number } } }).chat.retry)
    .filter((retry) => retry !== undefined);
  expect(new Set(updates.map(({ attempt }) => attempt))).toEqual(new Set([1]));
  expect(chat.messages.at(-1)?.content).toBe('恢复');
  expect(chat.retry).toBeUndefined();
}, 30_000);

it('模型请求最终失败时，轮次记录保留错误信息', async () => {
  const id = (await newSession(null)).sessionId!;
  server.enqueue({ kind: 'status', status: 400 });

  await askSession(id, askInput('继续'));

  expect(
    hostPorts()
      .database()
      .prepare('SELECT state, error FROM agent_turns WHERE session_id=?')
      .get(id),
  ).toMatchObject({ state: 'failed', error: expect.any(String) });
}, 30_000);

it('限流响应带 Retry-After 时按服务端要求的时间等待后重试', async () => {
  const id = (await newSession(null)).sessionId!;
  const times: number[] = [];
  const stop = server.onRequest(() => times.push(Date.now()));
  server.enqueue({ kind: 'status', status: 429, headers: { 'retry-after': '1' } });
  server.enqueue(reply('等到了'));

  const chat = await askSession(id, askInput('继续'));
  stop();

  expect(chat.messages.at(-1)?.content).toBe('等到了');
  const waited = times[1]! - times[0]!;
  expect(waited).toBeGreaterThanOrEqual(950);
  expect(waited).toBeLessThan(1900);
}, 30_000);

it('服务端要求的等待超过设置的上限时，按上限等待后重试', async () => {
  const preferences = state.db!.prepare(
    "INSERT OR REPLACE INTO workspace_settings VALUES ('session-preferences', ?)",
  );
  preferences.run(JSON.stringify({ retryAfterLimit: 1 }));
  const id = (await newSession(null)).sessionId!;
  const times: number[] = [];
  const stop = server.onRequest(() => times.push(Date.now()));
  server.enqueue({ kind: 'status', status: 429, headers: { 'retry-after': '60' } });
  server.enqueue(reply('按上限重试'));

  const chat = await askSession(id, askInput('继续'));
  stop();
  preferences.run('{}');

  expect(chat.messages.at(-1)?.content).toBe('按上限重试');
  const waited = times[1]! - times[0]!;
  expect(waited).toBeGreaterThanOrEqual(950);
  expect(waited).toBeLessThan(1900);
}, 30_000);

it('同一调用反复得到相同结果时先提醒，第五次拦下并以失败结束本轮', async () => {
  const id = (await newSession(null)).sessionId!;
  const start = server.requests.length;
  for (let index = 0; index < 5; index += 1)
    server.enqueue({
      kind: 'sse',
      frames: [
        mockFrames.toolCallDelta({
          index: 0,
          id: `loop-${index}`,
          name: 'ls',
          arguments: '{"path":"."}',
        }),
        mockFrames.finishFrame('tool_calls'),
      ],
    });

  await askSession(id, askInput('列一下目录'));

  expect(server.requests).toHaveLength(start + 5);
  expect(JSON.stringify(server.requests[start + 2]?.body)).not.toContain('[runaway guard]');
  expect(JSON.stringify(server.requests[start + 3]?.body)).toContain('[runaway guard]');
  expect(
    hostPorts()
      .database()
      .prepare('SELECT state, error FROM agent_turns WHERE session_id=?')
      .get(id),
  ).toMatchObject({ state: 'failed', error: expect.stringContaining('ls 连续 5 次') });
}, 30_000);

it('推理耗尽输出预算而没有回答时，同一轮自动续跑', async () => {
  const id = (await newSession(null)).sessionId!;
  const start = server.requests.length;
  server.enqueue({
    kind: 'sse',
    frames: [
      mockFrames.reasoningDelta('还在想'),
      mockFrames.finishFrame('length'),
      mockFrames.usageFrame(10, 32_000),
    ],
  });
  server.enqueue(reply('答案'));

  const chat = await askSession(id, askInput('问题'));

  expect(server.requests).toHaveLength(start + 2);
  expect(JSON.stringify(server.requests[start + 1]?.body)).toContain('whole output budget');
  expect(chat.messages.at(-1)?.content).toBe('答案');
}, 30_000);

it('续写达到上限仍只有推理时，本轮以失败结束并说明原因', async () => {
  const id = (await newSession(null)).sessionId!;
  const start = server.requests.length;
  for (let index = 0; index <= OUTPUT_BUDGET_RETRIES; index += 1)
    server.enqueue({
      kind: 'sse',
      frames: [
        mockFrames.reasoningDelta('还在想'),
        mockFrames.finishFrame('length'),
        mockFrames.usageFrame(10, 32_000),
      ],
    });

  await askSession(id, askInput('问题'));

  expect(server.requests).toHaveLength(start + OUTPUT_BUDGET_RETRIES + 1);
  expect(
    hostPorts()
      .database()
      .prepare('SELECT state, error FROM agent_turns WHERE session_id=?')
      .get(id),
  ).toMatchObject({
    state: 'failed',
    error: expect.stringContaining('仍把输出额度全部用在推理上'),
  });
}, 30_000);
