import type { z } from 'zod';

export type CommandEffect =
  'read' | 'write' | 'restrictedWrite' | 'prepareTemporaryFiles' | 'releaseTemporaryFiles';

export interface CommandConfirmation {
  title: string;
  fields: { label: string; value: string }[];
}

export interface Command {
  effect: CommandEffect;
  description: string;
  schema: z.ZodType;
  execute(input: unknown, sessionId?: string): unknown;
  confirmation?: (input: unknown) => CommandConfirmation;
}

export interface BuiltinSkill {
  name: string;
  files: { path: string; content: string }[];
}

export interface CommandDomain {
  name: string;
  description: string;
  skill?: BuiltinSkill;
  commands: Record<string, Command>;
}

const domains: CommandDomain[] = [];
const standaloneSkills: BuiltinSkill[] = [];

export function registerBuiltinSkill(skill: BuiltinSkill): void {
  standaloneSkills.push(skill);
}

export function registerCommandDomain(domain: CommandDomain): void {
  domains.push(domain);
}

export function enabledCommandDomains(disabledSkills: ReadonlySet<string>): CommandDomain[] {
  return domains.filter((domain) => !domain.skill || !disabledSkills.has(domain.skill.name));
}

export function commandPrompt(disabledSkills: ReadonlySet<string>): string | null {
  const enabled = enabledCommandDomains(disabledSkills);
  if (enabled.length === 0) return null;
  return [
    '## Local Delion commands',
    'Call the delion tool with command help to inspect available commands and arguments.',
    ...enabled.map((domain) => `- ${domain.name}: ${domain.description}`),
  ].join('\n');
}

export function builtinSkills(): BuiltinSkill[] {
  return [
    ...domains.flatMap((domain) => (domain.skill ? [domain.skill] : [])),
    ...standaloneSkills,
  ];
}
