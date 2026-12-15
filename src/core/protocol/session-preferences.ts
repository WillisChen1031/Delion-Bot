import { z } from 'zod';

const modelChoice = z
  .object({ providerId: z.string().min(1), model: z.string().min(1) })
  .nullable();

export const personalizationSchema = z.object({
  about: z.string().trim().max(2000),
  useMemory: z.boolean(),
  autoMemory: z.boolean(),
  memoryModel: modelChoice,
  summary: z.string().trim().max(2000),
});
export type Personalization = z.infer<typeof personalizationSchema>;

const questionPolicy = z.enum(['block', 'skip', 'auto']);
export const sessionPreferencesSchema = z.object({
  defaultModel: modelChoice,
  shell: z.enum(['auto', 'cmd', 'powershell', 'bash', 'sh']),
  questionPolicy,
  goalQuestionPolicy: questionPolicy,
  planQuestionPolicy: questionPolicy,
  nativeDelete: z.boolean(),
  permission: z.enum(['plan', 'approval', 'auto-approval']),
  generateTitle: z.boolean(),
  goalRounds: z.int().min(1).max(256),
  backgroundLimit: z.int().min(1).max(10),
  subagentLimit: z.int().min(1).max(16),
  stopSubagents: z.boolean(),
  stopCommands: z.boolean(),
  backgroundTimeout: z.int().min(1).max(1440),
  outputRateLimit: z.int().min(1).max(64),
  outputLimit: z.int().min(1).max(1024),
  notifyProgress: z.boolean(),
  retries: z.int().min(0).max(10),
  retryDelay: z.int().min(1).max(60),
  retryAfterLimit: z.int().min(1).max(600),
  autoCompact: z.boolean(),
  keepRecentTokens: z.int().min(1000).max(100000),
  reviewMode: z.enum(['inline', 'subagent']),
  reviewRules: z.string().trim().max(2000),
});

export type SessionPreferences = z.infer<typeof sessionPreferencesSchema>;

export const defaultSessionPreferences: SessionPreferences = {
  defaultModel: null,
  shell: 'auto',
  questionPolicy: 'auto',
  goalQuestionPolicy: 'skip',
  planQuestionPolicy: 'block',
  nativeDelete: false,
  permission: 'auto-approval',
  generateTitle: true,
  goalRounds: 256,
  backgroundLimit: 10,
  subagentLimit: 4,
  stopSubagents: true,
  stopCommands: true,
  backgroundTimeout: 60,
  outputRateLimit: 4,
  outputLimit: 64,
  notifyProgress: true,
  retries: 3,
  retryDelay: 2,
  retryAfterLimit: 120,
  autoCompact: true,
  keepRecentTokens: 20000,
  reviewMode: 'inline',
  reviewRules: '',
};
