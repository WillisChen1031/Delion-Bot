import { z } from 'zod';
import type { CommandConfirmation, CommandEffect } from './commands';

export const uuid = z.string().uuid();
export const query = z.string().max(500).default('');
export const offset = z.number().int().min(0).default(0);
export const limit = z.number().int().min(1).max(100).default(30);
export const name = z.string().trim().min(1).max(200);

export function page<T>(items: T[], start: number, count: number) {
  return {
    items: items.slice(start, start + count),
    total: items.length,
    nextOffset: start + count < items.length ? start + count : null,
  };
}

export function tool<T extends z.ZodType>(
  effect: CommandEffect,
  description: string,
  schema: T,
  execute: (input: z.output<T>, sessionId?: string) => unknown,
  confirmation?: (input: z.output<T>) => CommandConfirmation,
) {
  return {
    effect,
    description,
    schema,
    execute: (input: unknown, sessionId?: string) => execute(schema.parse(input), sessionId),
    ...(confirmation && {
      confirmation: (input: unknown) => confirmation(schema.parse(input)),
    }),
  };
}

export function match(value: string, keyword: string) {
  return value.toLocaleLowerCase().includes(keyword.toLocaleLowerCase());
}

export type ToolErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_CONFIGURED'
  | 'AUTH_EXPIRED'
  | 'NOT_FOUND'
  | 'VERSION_CONFLICT'
  | 'RATE_LIMITED'
  | 'NETWORK_ERROR'
  | 'UPSTREAM_ERROR'
  | 'OPERATION_FAILED';

export class ToolError extends Error {
  constructor(
    public code: ToolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

export function toolError(code: ToolErrorCode, message: string): ToolError {
  return new ToolError(code, message);
}

export function freshness(kind: 'cached' | 'realtime', syncedAt?: string | null) {
  return { kind, ...(syncedAt ? { syncedAt } : {}) };
}

export function coverage(scope: string, complete: boolean, warnings?: string[]) {
  return { scope, complete, ...(warnings?.length ? { warnings } : {}) };
}
