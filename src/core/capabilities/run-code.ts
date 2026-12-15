import { on } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import type { NestedToolCallRecord } from '@earendil-works/pi-ai';
import { clampTimeout, deadline, timeoutOf, withDeadline } from '../agent/timeout';
import { hostPorts } from '../ports';
import { createProgramOutput } from './run-code-output';
import { TOOL_SEARCH_TOOL, type ToolDisclosure } from './tool-search';

const defaultSeconds = 120;
const defaultCalls = 100;
const maxRecordedCalls = 256;
const maxConcurrentToolCalls = 16;
const parallelTools = new Set(['read', 'grep', 'ls', 'find', 'web_fetch', 'web_search']);
export const directOnly: ReadonlySet<string> = new Set([
  'run_code',
  'ask_user',
  'exit_plan_mode',
  'get_goal',
  'update_goal',
  'task',
  'read_skill',
]);
const bindings = (tools: readonly { name: string }[]) =>
  tools.map(({ name }) => name).filter((name) => !directOnly.has(name));

const runCodePrompt = `## Programmatic tool calls
- Call the tools in the latest run_code catalog only inside run_code, even for a single operation. Call visible controls directly. Never nest run_code.
- Write an async JavaScript function body. Use await tools.NAME(args) with the listed JSON arguments. Omit args for tools with no required arguments. Object.keys(tools) lists the bindings currently available. Use Promise.all for independent reads, searches and web lookups (up to ${maxConcurrentToolCalls} at once). Other calls run alone in order. Await every call. Await dependent steps separately.
- Return only the evidence needed. Check pagination, search limits and command output_truncated. No Node APIs, network APIs, imports or console.
- store(key, value, description?) saves JSON for later programs in this live session (64 keys, 2 MiB total). load(key) returns a copy or undefined. load() lists keys and descriptions. Only a successful program commits stored values. Permission changes and session reloads clear them.
- Each call follows session permissions and approvals. Calls beyond the budget do not run and resolve to {isError:true, error:{code:"PTC_TOOL_CALL_LIMIT_EXCEEDED", message, toolCallId}}. Other tool failures throw an Error with toolName and message. Handle expected errors with try/catch. Respect denials. Stopping or timing out does not undo completed operations. Check effects before retrying.`;
const description = `Compose available file, web, session, task, Delion and MCP tools in isolated QuickJS. Return a string or JSON value. The budget is ${defaultCalls} calls per ${defaultSeconds} seconds of run_code timeout, rounded up and capped at ${maxRecordedCalls}. Failed calls count. Returns over 64 KiB include a preview and full_output_path for read or grep.`;
const signatures: Record<string, string> = {
  read: '{output, truncated, next} for text',
  ls: '{entries, limited}',
  session_search: 'array of {sessionId, title, updatedAt, running}',
  session_read: '{sessionId, title, turns, before?, ...}',
  task_list: 'array of tasks with taskId',
  find: '{matches, limited}',
  grep: '{matches, limited, skippedFiles?}',
  sandbox_command:
    '{exitCode, output, output_truncated?, full_output_path?} or a task ID if the schema allows background:true',
  web_search: '{query, provider, results}',
  web_fetch: '{title, text, nextOffset, truncated, document?, ...}',
  [TOOL_SEARCH_TOOL]: '{tools: [{name, server, description, parameters}], hint?}',
};

export function runCodeCatalog(tools: ToolDefinition[]) {
  const children = tools.filter(
    ({ name, exposure }) =>
      !directOnly.has(name) && exposure !== 'deferred' && exposure !== 'model-only',
  );
  return [
    'Current run_code tools. Use only these bindings inside run_code, even for one call. Each entry gives the JSON argument schema. Results are structured data, decoded JSON or plain text.',
    ...children.map(
      ({ name, description, parameters }) =>
        `tools[${JSON.stringify(name)}](args)${Object.hasOwn(signatures, name) ? ' → ' + signatures[name] : ''} — ${description}\nArgument schema: ${JSON.stringify(parameters)}`,
    ),
    ...(children.some(({ name }) => name === TOOL_SEARCH_TOOL)
      ? [
          `On-demand connector tools are not listed here or in Object.keys(tools). Load them with tools.${TOOL_SEARCH_TOOL}({query}), then call tools.NAME.`,
        ]
      : []),
    ...(children.some(({ name }) => name === 'read') && children.some(({ name }) => name === 'find')
      ? [
          'Example: const {matches, limited} = await tools.find({pattern:"*.md"}); const pages = await Promise.all(matches.slice(0,5).map(path => tools.read({path}))); store("docs", pages); return {titles: pages.map(p => p.output.split("\\n")[0]), limited};',
        ]
      : []),
  ].join('\n');
}

type SavedValues = Map<string, { json: string; description: string }>;
type Request = { requestId: number; name: string; args: string };
type WorkerMessage = { calls: Request[] } | { text: string; isError: boolean; saved?: SavedValues };

export function createRunCodeTool(
  session: string,
  disclosure: ToolDisclosure,
  loadScript?: (path: string, signal: AbortSignal) => Promise<string>,
): ToolDefinition {
  let saved: SavedValues = new Map();
  return {
    name: 'run_code',
    label: 'Run code',
    description: [
      description,
      runCodePrompt,
      loadScript &&
        'Provide exactly one of code or path. A saved script runs its default export with args (default null) and the tools and permissions available now.',
    ]
      .filter(Boolean)
      .join('\n'),
    exposure: 'model-only',
    executionMode: 'sequential',
    prepareLoadout: ({ registered }) => ({ hiddenDeclarations: bindings(registered) }),
    parameters: {
      type: 'object',
      properties: {
        code: { type: 'string', minLength: 1, maxLength: 32_768 },
        ...(loadScript && {
          path: {
            type: 'string',
            minLength: 1,
            description: 'Saved script path returned by save_run_code_script.',
          },
          args: {
            anyOf: ['object', 'array', 'string', 'number', 'boolean', 'null'].map((type) => ({
              type,
            })),
            description: 'JSON argument for the saved script.',
          },
        }),
        description: {
          type: 'string',
          maxLength: 160,
          description: "Briefly describe the task in the user's language.",
        },
        timeout: {
          type: 'number',
          exclusiveMinimum: 0,
          maximum: 600,
          description:
            'Whole program in seconds including tool calls but excluding approvals. Default 120, maximum 600.',
        },
      },
      required: loadScript ? [] : ['code'],
    } as ToolDefinition['parameters'],
    async execute(
      id,
      {
        code,
        path,
        args,
        timeout,
      }: { code?: string; path?: string; args?: unknown; timeout?: number },
      signal,
      onUpdate,
      context,
    ) {
      if (path !== undefined && !loadScript) throw new Error('Script execution is disabled.');
      if (Boolean(code?.trim()) === Boolean(path?.trim()))
        throw new Error('Provide exactly one of code or path.');
      if (args !== undefined && !path) throw new Error('Use args only with a saved script path.');
      const seconds = clampTimeout(timeout, defaultSeconds, 600);
      const maxCalls = Math.min(
        maxRecordedCalls,
        Math.ceil((seconds * defaultCalls) / defaultSeconds),
      );
      using limit = deadline(signal, seconds * 1000, 'RUN_CODE_TIMEOUT');
      limit.signal.throwIfAborted();
      const script =
        path && loadScript
          ? { source: await loadScript(path, limit.signal), args: JSON.stringify(args ?? null) }
          : undefined;
      limit.signal.throwIfAborted();
      const deferred = new Set(disclosure.deferred.map(({ name }) => name));
      const callable = bindings(context.tools);
      const names = callable.filter((name) => !deferred.has(name) || disclosure.loaded.has(name));
      const unloaded = callable.filter((name) => !names.includes(name));
      const worker = new Worker(hostPorts().paths.quickjsWorker(), {
        workerData: { code, script, names, unloaded, maxCalls, saved },
      });
      const stop = new AbortController();
      const cancellation = AbortSignal.any([limit.signal, stop.signal]);
      const programOutput = createProgramOutput(session, cancellation);
      const queue: Request[] = [];
      const active = new Set<Promise<void>>();
      let exclusive = false;
      let admitted = 0;
      const calls: NestedToolCallRecord[] = [];
      const previews: Record<string, string> = {};
      const update = () =>
        onUpdate?.({ content: [], details: { calls: [...calls], previews: { ...previews } } });
      const finish = (text: string, isError: boolean) => ({
        content: [{ type: 'text' as const, text }],
        details: { previews },
        isError,
      });
      const executeChild = async ({ requestId, name, args: json }: Request) => {
        const args = JSON.parse(json);
        if (!names.includes(name) && !unloaded.includes(name)) throw new Error('Tool unavailable.');
        if (!names.includes(name) && !disclosure.loaded.has(name)) {
          worker.postMessage({
            requestId,
            text: `Not loaded. Call tools.${TOOL_SEARCH_TOOL} with its name first.`,
            isError: true,
          });
          return;
        }
        if (!args || typeof args !== 'object' || Array.isArray(args))
          throw new Error('Expected a tool argument object.');
        const index = calls.length;
        const bytes = Buffer.byteLength(json);
        calls.push({
          id: `${id}/${index + 1}`,
          name,
          ...(bytes <= 8192 ? { arguments: args } : { argumentsBytes: bytes }),
          status: 'unfinished',
        });
        update();
        const { result, isError, toolCall, durationMs } = await withDeadline(limit, () =>
          context.executeTool(name, args, { signal: cancellation }),
        );
        cancellation.throwIfAborted();
        const text = result.content
          .flatMap((block) => (block.type === 'text' ? [block.text] : []))
          .join('\n');
        const requiresDirect =
          result.structuredContent === undefined &&
          (name === 'read' || !text) &&
          result.content.some((block) => block.type === 'image');
        const failed = isError || requiresDirect;
        const output = requiresDirect
          ? 'Image content cannot be processed as text in run_code.'
          : text;
        const value =
          !failed && result.structuredContent !== undefined
            ? JSON.stringify(result.structuredContent)
            : output;
        previews[toolCall.id] = await programOutput(output || value, name);
        cancellation.throwIfAborted();
        calls[index] = {
          ...calls[index]!,
          id: toolCall.id,
          status: failed ? 'error' : 'ok',
          durationMs,
          ...(failed && { error: output.slice(0, 500) }),
        };
        update();
        worker.postMessage({ requestId, text: value, isError: failed });
      };
      const pump = () => {
        while (
          !cancellation.aborted &&
          !exclusive &&
          queue.length &&
          active.size < maxConcurrentToolCalls
        ) {
          const sequential = !parallelTools.has(queue[0]!.name);
          if (sequential && active.size) return;
          exclusive = sequential;
          const task = executeChild(queue.shift()!)
            .catch((error: unknown) => stop.abort(error))
            .finally(() => {
              active.delete(task);
              exclusive = false;
              pump();
            });
          active.add(task);
        }
      };
      try {
        for await (const [message] of on(worker, 'message', {
          signal: cancellation,
          close: ['exit'],
        }) as AsyncIterable<[WorkerMessage]>) {
          cancellation.throwIfAborted();
          if ('text' in message) {
            const output = await programOutput(message.text);
            cancellation.throwIfAborted();
            if (message.saved) saved = message.saved;
            return finish(output, message.isError);
          }
          for (const call of message.calls) {
            if (admitted >= maxCalls)
              worker.postMessage({ requestId: call.requestId, refused: true });
            else {
              admitted++;
              queue.push(call);
            }
          }
          pump();
        }
        return finish('QuickJS worker stopped unexpectedly.', true);
      } catch (error) {
        if (timeoutOf(limit.signal, 'RUN_CODE_TIMEOUT'))
          return finish(
            `Program timed out after ${seconds}s. Check completed effects before retrying. Split the work or increase run_code timeout up to 600 seconds.`,
            true,
          );
        signal?.throwIfAborted();
        const reason = stop.signal.reason ?? error;
        return finish(reason instanceof Error ? reason.message : String(reason), true);
      } finally {
        stop.abort();
        queue.length = 0;
        await worker.terminate();
        if (active.size)
          await Promise.race([Promise.allSettled(active), delay(500, undefined, { ref: false })]);
      }
    },
  };
}
