import type { CommandEffect } from '../../capabilities/commands';
import type { PermissionMode } from '../../protocol/agent';

export type GateDecision = 'never' | 'ask' | 'deny';

const modeRules = {
  askInApprovalMode: { plan: 'never', approval: 'ask', 'auto-approval': 'never', full: 'never' },
  workspaceWrite: { plan: 'deny', approval: 'ask', 'auto-approval': 'never', full: 'never' },
  restrictedWrite: { plan: 'deny', approval: 'ask', 'auto-approval': 'ask', full: 'never' },
  appWrite: { plan: 'deny', approval: 'ask', 'auto-approval': 'never', full: 'never' },
  connectorWrite: { plan: 'deny', approval: 'ask', 'auto-approval': 'never', full: 'never' },
  outsidePlan: { plan: 'deny', approval: 'never', 'auto-approval': 'never', full: 'never' },
  direct: { plan: 'never', approval: 'never', 'auto-approval': 'never', full: 'never' },
  fullOnly: { plan: 'deny', approval: 'deny', 'auto-approval': 'deny', full: 'never' },
  askUnlessFull: { plan: 'ask', approval: 'ask', 'auto-approval': 'ask', full: 'never' },
  nonPublicWebFetch: { plan: 'ask', approval: 'ask', 'auto-approval': 'never', full: 'never' },
} as const satisfies Record<string, Record<PermissionMode, GateDecision>>;

const commandEffects = {
  help: modeRules.direct,
  read: modeRules.askInApprovalMode,
  write: modeRules.appWrite,
  restrictedWrite: modeRules.restrictedWrite,
  prepareTemporaryFiles: modeRules.workspaceWrite,
  releaseTemporaryFiles: modeRules.direct,
} satisfies Record<CommandEffect | 'help', Record<PermissionMode, GateDecision>>;

const reviewReadOnlyTools = new Set([
  'read',
  'ls',
  'find',
  'grep',
  'read_skill',
  'command',
  'run_code',
  'task',
  'task_list',
  'task_output',
  'task_stop',
  'ask_user',
]);

export const webRouting = {
  plan: 'public',
  approval: 'default',
  'auto-approval': 'public',
  full: 'default',
} as const satisfies Record<PermissionMode, 'public' | 'default'>;

export const permissionGates = {
  command(
    mode: PermissionMode,
    escalating: boolean,
    review?: { readOnly: boolean; allowedCommand: boolean; background: boolean },
  ) {
    if (review?.readOnly && (review.background || escalating || !review.allowedCommand))
      return 'deny';
    return escalating ? 'ask' : modeRules.askInApprovalMode[mode];
  },
  reviewTool(toolName: string) {
    return reviewReadOnlyTools.has(toolName) ? 'never' : 'deny';
  },
  documentAttachment: modeRules.outsidePlan,
  sessionReference: modeRules.outsidePlan,
  subagent: modeRules.askInApprovalMode,
  webSearch: modeRules.askInApprovalMode,
  webFetch: modeRules.askInApprovalMode,
  nonPublicWebFetch: modeRules.nonPublicWebFetch,
  siteDeploy: modeRules.restrictedWrite,
  file(
    mode: PermissionMode,
    {
      action,
      remote,
      external,
    }: {
      action: 'write' | 'edit' | 'mkdir' | 'delete';
      remote: boolean;
      external?: boolean;
    },
  ) {
    return (
      remote || external || action === 'delete'
        ? modeRules.restrictedWrite
        : modeRules.workspaceWrite
    )[mode];
  },
  download(mode: PermissionMode, remote: boolean) {
    return (remote ? modeRules.restrictedWrite : modeRules.workspaceWrite)[mode];
  },
  sessionRead(mode: PermissionMode, project: boolean) {
    return (project ? modeRules.direct : modeRules.askUnlessFull)[mode];
  },
  connector(mode: PermissionMode, readOnly: boolean) {
    return (readOnly ? modeRules.askInApprovalMode : modeRules.connectorWrite)[mode];
  },
  domainCommand(mode: PermissionMode, effect: CommandEffect | 'help' | undefined) {
    return (effect ? commandEffects[effect] : modeRules.fullOnly)[mode];
  },
} as const;
