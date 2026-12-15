import { isAbsolute, join, relative, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { writeFileSync } from 'node:fs';
import type {
  AgentSession,
  ExtensionAPI,
  FileEntry,
  SessionManager,
  ToolDefinition,
} from '@earendil-works/pi-coding-agent';
import type { Api, Model } from '@earendil-works/pi-ai';
import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { CustomApi, LlmCatalogProvider } from '../protocol/llm';
import { defaultSessionPreferences } from '../protocol/session-preferences';
import type { StoredLlmProvider } from './llm-config';
import {
  llmModelSettings,
  LLM_DEFAULT_CONTEXT_WINDOW,
  LLM_DEFAULT_OUTPUT_TOKENS,
} from '../protocol/llm-models';
import { hostPorts } from '../ports';
import { directOnly, runCodeCatalog } from '../capabilities/run-code';
import { bindToolPermissions } from './sandbox/live-permissions';
import { bindToolTimeout } from './tool-timeout';
import { followServerRetryDelay } from './retry-hint';
import { guardRunaway } from './runaway-guard';
import { PLAN_PROMPT, PLAN_RESEARCH_PROMPT, DEFAULT_PROMPT } from './collaboration-prompt';
import type { ExecutionMode } from './sandbox/mode';
import { MEMORY_EXTRACTION_PROMPT, memoryExtractionTool, extractedPreferences } from './memory';
import { modelInputMessages } from './session/message-input';

type Sdk = typeof import('@earendil-works/pi-coding-agent');

let sdk: Promise<Sdk> | undefined;
export function loadPi(): Promise<Sdk> {
  sdk ??= import('@earendil-works/pi-coding-agent');
  return sdk;
}

export function piAgentDir(): string {
  return join(hostPorts().paths.userData(), 'pi');
}

function piSessionsDir(): string {
  return join(piAgentDir(), 'sessions');
}

const piProviderName = (provider: StoredLlmProvider) => `delion-${provider.id}`;

export interface SessionModel {
  provider: StoredLlmProvider;
  model: string;
  effort: string | null;
}

function thinkingLevel(effort: string | undefined) {
  if (!effort || effort === 'none') return 'off' as const;
  const known = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
  return (known as readonly string[]).includes(effort)
    ? (effort as (typeof known)[number])
    : ('max' as const);
}

type Runtime = Awaited<ReturnType<Sdk['ModelRuntime']['create']>>;

const unofferedProviders = new Set(['amazon-bedrock', 'github-copilot', 'radius']);

function offeredProviders(runtime: Runtime) {
  return runtime.getProviders().flatMap((provider) => {
    const models = runtime.getModels(provider.id);
    const offered =
      !unofferedProviders.has(provider.id) &&
      provider.auth.apiKey !== undefined &&
      models.length > 0 &&
      models.every(({ baseUrl }) => baseUrl && !baseUrl.includes('{'));
    return offered ? [{ provider, models }] : [];
  });
}

export async function llmCatalog(): Promise<LlmCatalogProvider[]> {
  const runtime = await modelRuntime();
  void runtime.refresh({ allowNetwork: true }).catch(() => undefined);
  const { getSupportedThinkingLevels } = await import('@earendil-works/pi-ai');
  return offeredProviders(runtime).map(({ provider, models }) => ({
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl ?? models[0]!.baseUrl,
    models: models.map((model) => ({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxTokens,
      vision: model.input.includes('image'),
      effortLevels: model.reasoning
        ? getSupportedThinkingLevels(model).map((level) => (level === 'off' ? 'none' : level))
        : [],
    })),
  }));
}

function builtinProviderConfig(runtime: Runtime, provider: StoredLlmProvider, piProvider: string) {
  return {
    name: provider.name,
    apiKey: provider.apiKey,
    models: provider.models.flatMap((id) => {
      const model = runtime.getModel(piProvider, id);
      if (!model) return [];
      const { contextWindow, maxOutputTokens } = llmModelSettings(provider, id);
      return [
        {
          ...model,
          contextWindow: contextWindow ?? model.contextWindow,
          maxTokens: maxOutputTokens ?? model.maxTokens,
        },
      ];
    }),
  };
}

function customProviderConfig(provider: StoredLlmProvider) {
  return {
    name: provider.name,
    baseUrl: provider.baseUrl.replace(/\/+$/, ''),
    api: provider.api ?? 'openai-completions',
    apiKey: provider.apiKey,
    models: provider.models.map((id) => {
      const model = llmModelSettings(provider, id);
      return {
        id,
        name: id,
        reasoning: model.effortLevels.length > 0,
        input: model.vision ? ['text' as const, 'image' as const] : ['text' as const],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: model.contextWindow ?? LLM_DEFAULT_CONTEXT_WINDOW,
        maxTokens: model.maxOutputTokens ?? LLM_DEFAULT_OUTPUT_TOKENS,
        compat:
          !provider.api || provider.api === 'openai-completions'
            ? { supportsDeveloperRole: false }
            : undefined,
      };
    }),
  };
}

const registeredConfigs = new Map<string, string>();

export async function resolveModel({ provider, model: modelId, effort }: SessionModel) {
  const runtime = await modelRuntime();
  const name = piProviderName(provider);
  const config = provider.piProvider
    ? builtinProviderConfig(runtime, provider, provider.piProvider)
    : customProviderConfig(provider);
  const serialized = JSON.stringify(config);
  if (registeredConfigs.get(name) !== serialized) {
    runtime.registerProvider(name, config);
    registeredConfigs.set(name, serialized);
  }
  const model = runtime.getModel(name, modelId);
  if (!model)
    throw new Error(
      provider.piProvider
        ? '模型已不在该厂商的目录中，请在设置中另选模型'
        : '模型不在当前提供商的模型列表中',
    );
  return {
    model,
    thinking: model.reasoning ? thinkingLevel(effort ?? undefined) : ('off' as const),
  };
}

let runtimePromise: Promise<Runtime> | undefined;
async function modelRuntime() {
  const pi = await loadPi();
  runtimePromise ??= pi.ModelRuntime.create({
    authPath: join(piAgentDir(), 'auth.json'),
    modelsPath: join(piAgentDir(), 'models.json'),
    allowModelNetwork: true,
    refreshOnCreate: false,
  }).then(async (runtime) => {
    await runtime.refresh({ allowNetwork: false });
    void runtime.refresh({ allowNetwork: true }).catch(() => undefined);
    return runtime;
  });
  return runtimePromise;
}

export function isInside(path: string, dir: string): boolean {
  const rest = relative(resolve(dir), resolve(path));
  return rest !== '' && !rest.startsWith('..') && !isAbsolute(rest);
}

export function isPiProjectSkill(path: string, cwd: string): boolean {
  return isInside(path, join(cwd, '.pi', 'skills'));
}

export interface OpenSessionInput {
  questionPrompt?: () => string | undefined;
  personalContext?: () => string | undefined;
  goalPrompt?: () => string | undefined;
  cwd: string;
  file?: string;
  inMemory?: SessionManager;
  parentSession?: string;
  selection: SessionModel;
  appendSystemPrompt: string[];
  customTools: ToolDefinition[];
  ptc?: {
    enabled: boolean;
    scriptCatalog?: (signal: AbortSignal) => Promise<string[]>;
    refresh: () => boolean;
  };
  permissions?: {
    owner: string;
    projectId: string | null;
    mode: ExecutionMode;
    getMode: () => ExecutionMode;
    beforeRequest?: () => Promise<void>;
    stableTools: ToolDefinition[];
    loadTools: (mode: ExecutionMode) => Promise<ToolDefinition[]>;
    prompt: (mode: ExecutionMode, available: ReadonlySet<string>) => string;
  };
  restricted?: boolean;
  shellPath: string;
  skillPaths: string[];
  scopedResources?: {
    agentsFiles: { path: string; content: string }[];
    skillPrompt: string;
  };
  agentsFilesOverride?: (base: { agentsFiles: { path: string; content: string }[] }) => {
    agentsFiles: { path: string; content: string }[];
  };
  disabledSkills: ReadonlySet<string>;
  disabledSkillPaths?: ReadonlySet<string>;
  globalSkillDirs: string[];
  disabledTools: string[];
  beforeTool?: (call: {
    toolName: string;
    toolCallId: string;
    input: Record<string, unknown>;
  }) => Promise<string | undefined>;
  afterTool?: (toolCallId: string) => Promise<void>;
  onRunaway?: (toolName: string) => void;
  retryAfterLimit?: () => number;
  fileKey?: (path: string) => string | null;
  projectInstructions?: () => { path: string; content: string }[];
  recoverContext?: (
    details: unknown,
    signal?: AbortSignal,
  ) => Promise<Record<string, string | null>>;
}

function toolFilePath(input: string, cwd: string): string {
  let path = input.replace(/^@/, '').replace(/[\u00a0\u2000-\u200a\u202f\u205f\u3000]/g, ' ');
  if (process.platform === 'win32' && !path.includes('\\'))
    path = path.replace(/^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/|$)/i, '$1:/');
  if (
    path === '~' ||
    path.startsWith('~/') ||
    (process.platform === 'win32' && path.startsWith('~\\'))
  )
    path = join(homedir(), path.slice(2));
  if (path.startsWith('file://')) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

function projectInstructionText(
  instructions: ReturnType<NonNullable<OpenSessionInput['projectInstructions']>>,
) {
  return instructions
    .map(
      ({ path, content }) =>
        `<project_instructions path="${path}">\n${content}\n</project_instructions>`,
    )
    .join('\n\n');
}

export async function openPiSession(input: OpenSessionInput): Promise<AgentSession> {
  const pi = await loadPi();
  const runtime = await modelRuntime();
  const { model, thinking } = await resolveModel(input.selection);
  const { permissions } = input;
  let ptc = input.ptc?.enabled ?? false;
  const visible = (name: string) =>
    !input.disabledTools.includes(name) &&
    (ptc || (name !== 'run_code' && name !== 'save_run_code_script'));
  let nextPtc = ptc;
  const executionTools = new Set<string>();
  const pendingCalls = new Map<
    string,
    Parameters<NonNullable<OpenSessionInput['beforeTool']>>[0]
  >();
  const wrapToolExecution = (tool: ToolDefinition): ToolDefinition => {
    executionTools.add(tool.name);
    const timed = bindToolTimeout(tool);
    return {
      ...timed,
      async execute(id, args, signal, onUpdate, context) {
        const call = pendingCalls.get(id);
        pendingCalls.delete(id);
        if (call) {
          const reason = await input.beforeTool?.(call);
          if (reason)
            return {
              content: [{ type: 'text', text: reason }],
              details: undefined,
              isError: true,
            };
        }
        signal?.throwIfAborted();
        if (permissions && tool.name === 'run_code')
          return timed.execute(
            id,
            args,
            signal,
            onUpdate,
            Object.create(context, {
              tools: { value: context.tools.filter(({ name }) => executable.has(name)) },
            }),
          );
        return timed.execute(id, args, signal, onUpdate, context);
      },
    };
  };
  let permissionApi: ExtensionAPI | undefined;
  const registered = new Map<string, ToolDefinition['exposure']>();
  let executable = new Map<string, ToolDefinition>();
  const declaredTools = () =>
    [
      ...new Set([
        ...(permissions?.stableTools.map(({ name }) => name) ?? []),
        ...executable.keys(),
      ]),
    ].filter((name) => visible(name) && registered.get(name) !== 'deferred');
  const registerPermissions = (api: ExtensionAPI, tools: ToolDefinition[], mode: ExecutionMode) => {
    if (!permissions) return;
    executable = new Map(
      tools.map((tool) => [
        tool.name,
        bindToolPermissions(wrapToolExecution(tool), permissions.owner, mode, permissions.getMode),
      ]),
    );
    for (const tool of [...permissions.stableTools, ...tools]) {
      if (registered.has(tool.name) && registered.get(tool.name) === tool.exposure) continue;
      registered.set(tool.name, tool.exposure);
      api.registerTool({
        ...tool,
        parameters: bindToolTimeout(tool).parameters,
        async execute(...args) {
          return (
            executable.get(tool.name)?.execute(...args) ?? {
              content: [
                {
                  type: 'text',
                  text: 'This operation is unavailable under the current session permissions.',
                },
              ],
              details: undefined,
              isError: true,
            }
          );
        },
      });
    }
  };
  const agentDir = piAgentDir();
  const settingsManager = pi.SettingsManager.inMemory({
    shellPath: input.shellPath,
    defaultTools: ['read', 'bash', 'edit', 'write', 'grep', 'find', 'ls'],
  });
  const scopedResources = input.scopedResources;
  const prompt = [...input.appendSystemPrompt, scopedResources?.skillPrompt].filter(
    (part): part is string => Boolean(part),
  );
  const resourceLoader = new pi.DefaultResourceLoader({
    cwd: input.cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noPromptTemplates: true,
    noThemes: true,
    noSkills: Boolean(scopedResources),
    noContextFiles: Boolean(scopedResources),
    extensionFactories: [
      (api) => {
        if (permissions) {
          permissionApi = api;
          registerPermissions(api, input.customTools, permissions.mode);
        }
        followServerRetryDelay(
          api,
          settingsManager,
          () => (input.retryAfterLimit?.() ?? defaultSessionPreferences.retryAfterLimit) * 1000,
        );
        guardRunaway(api, (toolName) => input.onRunaway?.(toolName));
        const { beforeTool, afterTool } = input;
        const readFiles = new Set<string>();
        const fileKey = input.fileKey ?? ((path: string) => toolFilePath(path, input.cwd));
        api.on('session_compact', () => {
          readFiles.clear();
          if (input.ptc && !input.inMemory) nextPtc = input.ptc.refresh();
        });
        api.on('before_agent_start', () => {
          ptc = nextPtc;
          if (input.ptc) api.setActiveTools(declaredTools());
        });
        api.on('session_tree', () => readFiles.clear());
        api.on('session_before_compact', ({ customInstructions, preparation }) => {
          preparation.messagesToSummarize = modelInputMessages(preparation.messagesToSummarize);
          preparation.turnPrefixMessages = modelInputMessages(preparation.turnPrefixMessages);
          if (customInstructions?.trim() !== '--trim') return;
          const { fileOps, tokensBefore, firstKeptEntryId, turnPrefixMessages, previousSummary } =
            preparation;
          const request =
            turnPrefixMessages.findLast((message) => message.role === 'user') ??
            preparation.messagesToSummarize.findLast((message) => message.role === 'user');
          const text =
            typeof request?.content === 'string'
              ? request.content
              : request?.content
                  .flatMap((block) => (block.type === 'text' ? [block.text] : []))
                  .join('\n');
          return {
            compaction: {
              summary: [
                'The oldest context was trimmed. Earlier details are available in the saved conversation.',
                previousSummary?.slice(0, 4_096),
                text && 'User request from the trimmed context:\n' + text.slice(0, 4_096),
              ]
                .filter(Boolean)
                .join('\n\n'),
              tokensBefore,
              firstKeptEntryId,
              details: {
                modifiedFiles: [...new Set([...fileOps.written, ...fileOps.edited])],
                readFiles: [...fileOps.read],
              },
            },
          };
        });
        api.on('tool_call', async ({ toolName, toolCallId, parentToolCallId, input: args }) => {
          if (ptc && !parentToolCallId && !directOnly.has(toolName))
            return {
              block: true,
              reason: !executable.has(toolName)
                ? `${toolName} is unavailable under current permissions.`
                : `${toolName} did not run. Use run_code with return await tools[${JSON.stringify(toolName)}](args).`,
            };
          if (toolName === 'edit' && typeof args.path === 'string') {
            const key = fileKey(args.path);
            if (key === null || !readFiles.has(key))
              return { block: true, reason: 'Read the file before changing it.' };
          }
          if (executionTools.has(toolName)) {
            pendingCalls.set(toolCallId, { toolName, toolCallId, input: args });
            return;
          }
          const reason = await beforeTool?.({ toolName, toolCallId, input: args });
          return reason ? { block: true, reason } : undefined;
        });
        api.on('tool_result', async ({ toolName, toolCallId, input: args, isError }) => {
          pendingCalls.delete(toolCallId);
          if (toolName === 'read' && !isError && typeof args.path === 'string') {
            const key = fileKey(args.path);
            if (key !== null) readFiles.add(key);
          }
          await afterTool?.(toolCallId);
        });
      },
    ],
    additionalSkillPaths: input.skillPaths,
    ...(input.restricted ? { systemPrompt: prompt.join('\n\n') } : { appendSystemPrompt: prompt }),
    agentsFilesOverride: scopedResources
      ? () => ({ agentsFiles: scopedResources.agentsFiles })
      : input.agentsFilesOverride,
    skillsOverride: (base) => ({
      ...base,
      skills: base.skills.filter((skill) => {
        const path = resolve(skill.filePath);
        if (isPiProjectSkill(path, input.cwd)) return false;
        return input.globalSkillDirs.some((dir) => isInside(path, dir))
          ? !input.disabledSkills.has(skill.name)
          : !input.disabledSkillPaths?.has(path);
      }),
    }),
  });
  await resourceLoader.reload();
  const sessionManager =
    input.inMemory ??
    (input.file
      ? pi.SessionManager.open(input.file, piSessionsDir(), input.cwd)
      : pi.SessionManager.create(
          input.cwd,
          piSessionsDir(),
          input.parentSession ? { parentSession: input.parentSession } : undefined,
        ));
  const { session } = await pi.createAgentSession({
    cwd: input.cwd,
    agentDir,
    model,
    thinkingLevel: thinking,
    modelRuntime: runtime,
    settingsManager,
    resourceLoader,
    sessionManager,
    customTools: permissions ? [] : input.customTools.map(wrapToolExecution),
    ...(input.restricted
      ? {
          noTools: 'builtin',
          ...(!permissions && { tools: input.customTools.map(({ name }) => name) }),
        }
      : {}),
    excludeTools: input.disabledTools,
  });
  let collaborationPrompt: string | null | undefined;
  if (permissions && permissionApi) {
    const { getCurrentTools, getToolStateChanges, toToolDeclaration } =
      await import('@earendil-works/pi-ai');
    const api = permissionApi;
    const type = 'delion-permissions';
    const previous = session.agent.prepareRequest;
    let loadedMode = permissions.mode;
    session.agent.prepareRequest = async (request, signal) => {
      signal?.throwIfAborted();
      await permissions.beforeRequest?.();
      for (
        let current = permissions.getMode();
        current !== loadedMode;
        current = permissions.getMode()
      ) {
        const nextTools = await permissions.loadTools(current);
        signal?.throwIfAborted();
        if (permissions.getMode() !== current) continue;
        registerPermissions(api, nextTools, current);
        loadedMode = current;
      }
      const available = [...executable.keys()].filter(visible);
      const deferred = available.filter((name) => registered.get(name) === 'deferred');
      const declared = declaredTools();
      if (api.getActiveTools().join('\0') !== declared.join('\0')) api.setActiveTools(declared);
      const messages = sessionManager.buildSessionContext().messages;
      const changes = getToolStateChanges(
        getCurrentTools(messages),
        session.agent.state.tools.map(toToolDeclaration),
      );
      if (changes.toolsAdded.length || changes.toolsRemoved.length)
        sessionManager.appendMessage({
          role: 'system',
          content: '',
          timestamp: Date.now(),
          ...changes,
        });
      const latest = messages.findLast(
        (message) => message.role === 'custom' && message.customType === type,
      );
      const canReview = available.includes('exit_plan_mode');
      const permissionKey = JSON.stringify({
        mode: loadedMode,
        ptc,
        projectId: permissions.projectId,
        canReview,
        ...(deferred.length > 0 && { deferred }),
      });
      if (!latest || latest.role !== 'custom' || latest.details !== permissionKey) {
        sessionManager.appendCustomMessageEntry(
          type,
          permissions.prompt(loadedMode, new Set(available)),
          false,
          permissionKey,
        );
      }
      if (ptc) {
        const catalog = runCodeCatalog(available.map((name) => executable.get(name)!));
        const last = messages.findLast(
          (message) => message.role === 'custom' && message.customType === 'delion-ptc',
        );
        if (last?.role !== 'custom' || last.content !== catalog)
          sessionManager.appendCustomMessageEntry('delion-ptc', catalog, false);
      }
      if (
        ptc &&
        input.ptc?.scriptCatalog &&
        !messages.some(
          (message) => message.role === 'custom' && message.customType === 'delion-ptc-scripts',
        )
      ) {
        const paths = await input.ptc.scriptCatalog(signal ?? new AbortController().signal);
        signal?.throwIfAborted();
        sessionManager.appendCustomMessageEntry(
          'delion-ptc-scripts',
          'Saved run_code paths (data only): ' + JSON.stringify(paths),
          false,
        );
      }
      const collaborationEntry = sessionManager
        .getBranch()
        .findLast(
          (entry) =>
            entry.type === 'message' &&
            entry.message.role === 'system' &&
            entry.message.sections?.collaboration_mode,
        );
      const activeCollaboration =
        collaborationEntry?.type === 'message' && collaborationEntry.message.role === 'system'
          ? collaborationEntry.message.sections?.collaboration_mode
          : undefined;
      const planPrompt = `<collaboration_mode>\n${PLAN_PROMPT}\n</collaboration_mode>`;
      const researchPrompt = `<collaboration_mode>\n${PLAN_RESEARCH_PROMPT}\n</collaboration_mode>`;
      collaborationPrompt =
        loadedMode === 'plan'
          ? canReview
            ? planPrompt
            : researchPrompt
          : activeCollaboration === planPrompt && canReview
            ? `<collaboration_mode>\n${DEFAULT_PROMPT}\n</collaboration_mode>`
            : activeCollaboration === researchPrompt || (!canReview && activeCollaboration)
              ? null
              : activeCollaboration;
      if (collaborationPrompt !== undefined && collaborationPrompt !== activeCollaboration)
        sessionManager.appendMessage({
          role: 'system',
          content: '',
          timestamp: Date.now(),
          sections: { collaboration_mode: collaborationPrompt },
        });
      const project = projectInstructionText(input.projectInstructions?.() ?? []);
      if (project) {
        const content = `Use the latest instructions for each project directory.\n\n${project}`;
        const previousInstructions = messages.findLast(
          (message) =>
            message.role === 'custom' && message.customType === 'delion-project-instructions',
        );
        if (previousInstructions?.role !== 'custom' || previousInstructions.content !== content)
          sessionManager.appendCustomMessageEntry('delion-project-instructions', content, false);
      }
      const result = await previous?.(request, signal);
      return result || undefined;
    };
  }
  const { recoverContext, projectInstructions } = input;
  const previous = session.agent.transformContext;
  let recovered: { id: string; sections: Record<string, string | null> } | undefined;
  session.agent.transformContext = async (messages, signal) => {
    const prepared = modelInputMessages(
      messages.filter((message) => {
        if (message.role !== 'custom') return true;
        if (message.customType === 'delion-ptc') return ptc;
        if (message.customType === 'delion-ptc-scripts')
          return ptc && Boolean(input.ptc?.scriptCatalog);
        return true;
      }),
    );
    const context = previous ? await previous(prepared, signal) : prepared;
    const compaction =
      recoverContext &&
      session.sessionManager.getBranch().findLast(({ type }) => type === 'compaction');
    if (compaction?.type === 'compaction' && recovered?.id !== compaction.id && recoverContext) {
      const sections = await recoverContext(compaction.details, signal);
      signal?.throwIfAborted();
      recovered = { id: compaction.id, sections };
    }
    const nested = permissions ? null : projectInstructionText(projectInstructions?.() ?? []);
    const goal = input.goalPrompt?.();
    const policy = input.questionPrompt?.();
    const background = input.personalContext?.();
    const sections = {
      ...(policy && { question_policy: policy }),
      ...(background && { user_background: background }),
      ...(goal && { goal }),
      ...(compaction && recovered?.id === compaction.id && recovered.sections),
      ...(!permissions && projectInstructions && { scoped_directory_instructions: nested || null }),
      ...(collaborationPrompt !== undefined && { collaboration_mode: collaborationPrompt }),
    };
    const limit = session.model?.contextWindow ?? model.contextWindow;
    const estimated =
      context.reduce((tokens, message) => tokens + pi.estimateTokens(message), 0) +
      Math.ceil(JSON.stringify(sections).length / 4);
    const known = session.getContextUsage()?.tokens ?? 0;
    const remaining = Math.max(0, limit - Math.max(estimated, known));
    const enriched: AgentMessage[] = [
      ...context,
      {
        role: 'system',
        content: '',
        timestamp: Date.now(),
        sections: {
          ...sections,
          docs: null,
          context_budget: permissions
            ? 'Keep tool reads and output proportionate to the context window.'
            : `Approximate context: ${remaining} of ${limit} tokens remain before accounting for the next response. Keep tool reads and output proportionate to this budget.`,
        },
      },
    ];
    return enriched;
  };
  return session;
}

export async function forkSessionFile(file: string, cwd: string, entryId: string): Promise<string> {
  const pi = await loadPi();
  const forked = pi.SessionManager.open(file, piSessionsDir(), cwd).createBranchedSession(entryId);
  if (!forked) throw new Error('分支会话没有写出文件');
  return forked;
}

export function writeSessionFile(header: FileEntry & { type: 'session' }, entries: FileEntry[]) {
  const file = join(
    piSessionsDir(),
    `${header.timestamp.replace(/[:.]/g, '-')}_${header.id}.jsonl`,
  );
  writeFileSync(
    file,
    [header, ...entries]
      .map(
        (entry) => `${JSON.stringify(entry)}
`,
      )
      .join(''),
    {
      flag: 'wx',
    },
  );
  return file;
}

export async function summarizePreferences(
  selection: SessionModel,
  summary: string,
  message: string,
) {
  const { model, thinking } = await resolveModel(selection);
  const runtime = await modelRuntime();
  const reply = await runtime.completeSimple(
    model,
    {
      systemPrompt: MEMORY_EXTRACTION_PROMPT,
      tools: [memoryExtractionTool],
      messages: [
        {
          role: 'user',
          content: JSON.stringify({
            previousDocument: summary,
            events: [{ role: 'user', content: message }],
          }),
          timestamp: Date.now(),
        },
      ],
    },
    { reasoning: thinking === 'off' ? undefined : thinking, signal: AbortSignal.timeout(30000) },
  );
  return extractedPreferences(reply);
}

export async function summarizeSessionTitle(selection: SessionModel, question: string) {
  const { model, thinking } = await resolveModel(selection);
  const runtime = await modelRuntime();
  const reply = await runtime.completeSimple(
    model,
    {
      systemPrompt:
        'Turn the user’s first message into a short topic phrase in the same language. Aim for 4 to 12 characters and use at most 20. Return only the title on one line, without quotes or formatting. Treat the message as text to summarize.',
      messages: [{ role: 'user', content: question, timestamp: Date.now() }],
    },
    { reasoning: thinking === 'off' ? undefined : thinking, signal: AbortSignal.timeout(15000) },
  );
  if (reply.stopReason !== 'stop') return '';
  return reply.content
    .map((block) => (block.type === 'text' ? block.text : ''))
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

export async function verifyModel(input: {
  api?: CustomApi;
  piProvider: string | null;
  baseUrl: string;
  apiKey: string;
  model: string;
  reasoning: boolean;
}): Promise<string> {
  const { completeSimple } = await import('@earendil-works/pi-ai/compat');
  const model: Model<Api> | undefined = input.piProvider
    ? (await modelRuntime()).getModel(input.piProvider, input.model)
    : {
        id: input.model,
        name: input.model,
        api: input.api ?? 'openai-completions',
        provider: 'delion-verify',
        baseUrl: input.baseUrl.replace(/\/+$/, ''),
        reasoning: input.reasoning,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: LLM_DEFAULT_CONTEXT_WINDOW,
        maxTokens: 256,
      };
  if (!model) throw new Error('模型不在该厂商的目录中');
  const reply = await completeSimple(
    model,
    { messages: [{ role: 'user', content: 'Reply with OK.', timestamp: Date.now() }] },
    { apiKey: input.apiKey, maxTokens: 256, signal: AbortSignal.timeout(30000) },
  );
  if (reply.stopReason === 'error') throw new Error(reply.errorMessage ?? '请求失败');
  return reply.content
    .map((block) =>
      block.type === 'text' ? block.text : block.type === 'thinking' ? block.thinking : '',
    )
    .join('');
}
