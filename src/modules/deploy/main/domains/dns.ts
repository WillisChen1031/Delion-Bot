import { Resolver } from 'node:dns/promises';

export interface Answer {
  type: 'CNAME' | 'A' | 'AAAA';
  value: string;
}

const missing = new Set(['ENOTFOUND', 'ENODATA', 'ESERVFAIL', 'NOTFOUND', 'NODATA']);

async function ask(resolver: Resolver, name: string, type: Answer['type']): Promise<Answer[]> {
  try {
    const values =
      type === 'CNAME'
        ? await resolver.resolveCname(name)
        : type === 'A'
          ? await resolver.resolve4(name)
          : await resolver.resolve6(name);
    return values.map((value) => ({ type, value: value.replace(/\.$/, '').toLowerCase() }));
  } catch (error) {
    const code = (error as { code?: string }).code ?? '';
    if (missing.has(code)) return [];
    throw error;
  }
}

export async function lookupName(name: string, signal: AbortSignal): Promise<Answer[]> {
  const resolver = new Resolver({ timeout: 3_000, tries: 2 });
  const cancel = () => resolver.cancel();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const cname = await ask(resolver, name, 'CNAME');
    if (cname.length) return cname;
    const [v4, v6] = await Promise.all([ask(resolver, name, 'A'), ask(resolver, name, 'AAAA')]);
    return [...v4, ...v6];
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}
