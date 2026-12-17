import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  approvalErrorCode,
  requestApproval,
  type ApprovalDenial,
  type ApprovalGrant,
} from '../../ports';
import type { GateDecision } from './permission-gates';

export const declinedByUser =
  ' The user declined it on the confirmation card, so this attempt is over. Tell the user it did not run, and do not call it again unless the user asks for it again.';

export const deniedMessage = (message: string, approval: ApprovalDenial, declined = '') => {
  const reason =
    approval.reason === 'cancelled'
      ? ' The approval was cancelled.'
      : approval.reason === 'unavailable'
        ? ' No approval channel is available.'
        : declined;
  return `${message}.${reason}${approval.note ? ` User note: ${approval.note}` : ''}`;
};

export async function approveNonPublicRead(session: string, url: URL, signal: AbortSignal) {
  const approval = await requestApproval({
    kind: 'tool',
    session,
    title: '读取非公开网络地址',
    fields: [{ label: '地址', value: url.toString() }],
    signal,
  });
  if (!approval.approved) throw new Error(deniedMessage('Network access not approved', approval));
  signal.throwIfAborted();
}

export interface ToolConfirmation {
  title: string;
  fields: { label: string; value: string }[];
  grant?: ApprovalGrant;
}

export function confirmTool(
  tool: ToolDefinition,
  session: string,
  describe: (input: unknown) => ToolConfirmation,
  declined = '',
): ToolDefinition {
  return {
    ...tool,
    async execute(id, input, signal, onUpdate, context) {
      const cancellation = signal ?? new AbortController().signal;
      if (cancellation.aborted)
        return denied('The operation did not run', { approved: false, reason: 'cancelled' });
      const args = structuredClone(input);
      const approval = await requestApproval({
        kind: 'tool',
        session,
        ...describe(args),
        signal: cancellation,
      });
      if (!approval.approved) return denied('The operation did not run', approval, declined);
      if (cancellation.aborted)
        return denied('The operation did not run', { approved: false, reason: 'cancelled' });
      return tool.execute(id, args, cancellation, onUpdate, context);
    },
  };
}

export function approveTool(
  tool: ToolDefinition,
  session: string,
  title: string,
  fields?: { label: string; value: string }[],
  grant?: (input: unknown) => ApprovalGrant,
): ToolDefinition {
  return confirmTool(tool, session, (args) => ({
    title,
    fields: [...(fields ?? []), { label: '参数', value: JSON.stringify(args ?? {}) }],
    ...(grant && { grant: grant(args) }),
  }));
}

export function gatedTools(
  decision: GateDecision,
  ...args: Parameters<typeof approveTool>
): ToolDefinition[] {
  if (decision === 'deny') return [];
  return [decision === 'ask' ? approveTool(...args) : args[0]];
}

const denied = (message: string, approval: ApprovalDenial, declined = '') => ({
  content: [{ type: 'text' as const, text: deniedMessage(message, approval, declined) }],
  details: { errorCode: approvalErrorCode(approval) },
  isError: true,
});
