import Database from 'better-sqlite3';
import { vi } from 'vitest';
import { hostPorts, type SqlDatabase } from '../../../../src/core/ports';
import { deploySchema } from '../../../../src/modules/deploy/data/schema';
import type { AdapterContext } from '../../../../src/modules/deploy/main/adapters/types';
import type { SiteFile } from '../../../../src/modules/deploy/main/site-files';

export interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: RequestInit['body'];
}

type Reply = (call: Call) => unknown;

interface Route {
  method: string;
  pattern: string | RegExp;
  reply: Reply;
}

export function respond(body: unknown, status = 200) {
  if (body instanceof Response) return body;
  return new Response(body === undefined ? null : JSON.stringify(body), { status });
}

const refusedHeaders: Record<string, string> = {
  connection: 'net::ERR_INVALID_ARGUMENT',
  'content-length': 'net::ERR_INVALID_ARGUMENT',
  cookie2: 'net::ERR_INVALID_ARGUMENT',
  host: 'net::ERR_INVALID_ARGUMENT',
  'keep-alive': 'net::ERR_INVALID_ARGUMENT',
  te: 'net::ERR_INVALID_ARGUMENT',
  trailer: 'net::ERR_INVALID_ARGUMENT',
  'transfer-encoding': 'net::ERR_INVALID_ARGUMENT',
  upgrade: 'net::ERR_INVALID_ARGUMENT',
  'proxy-authorization': 'net::ERR_INVALID_ARGUMENT',
  'proxy-connection': 'net::ERR_INVALID_ARGUMENT',
  origin: 'net::ERR_FAILED',
  referer: 'net::ERR_BLOCKED_BY_CLIENT',
};

export function fakePlatform() {
  const routes: Route[] = [];
  const calls: Call[] = [];
  const fetch = vi.mocked(hostPorts().network.fetch);
  fetch.mockReset();
  fetch.mockImplementation(async (input, init = {}) => {
    const url = String(input);
    const method = (init.method ?? 'GET').toUpperCase();
    const call: Call = {
      method,
      url,
      headers: Object.fromEntries(new Headers(init.headers).entries()),
      body: init.body,
    };
    const refused = Object.keys(call.headers).find((name) => refusedHeaders[name]);
    if (refused) throw new Error(refusedHeaders[refused]);
    calls.push(call);
    const index = routes.findIndex(
      (route) =>
        route.method === method &&
        (typeof route.pattern === 'string' ? url === route.pattern : route.pattern.test(url)),
    );
    if (index < 0) throw new Error(`unexpected request ${method} ${url}`);
    const [route] = routes.splice(index, 1);
    return respond(await route!.reply(call));
  });
  return {
    calls,
    on(method: string, pattern: string | RegExp, reply: unknown) {
      routes.push({
        method,
        pattern,
        reply: typeof reply === 'function' ? (reply as Reply) : () => reply,
      });
      return this;
    },
    pending: () => routes.map((route) => `${route.method} ${String(route.pattern)}`),
  };
}

export const context = (): AdapterContext & { stages: string[] } => {
  const stages: string[] = [];
  return {
    signal: new AbortController().signal,
    progress: (stage) => void stages.push(stage),
    pollMs: 0,
    stages,
  };
};

export const file = (path: string, content: string): SiteFile => ({
  path,
  size: Buffer.byteLength(content),
  content: Buffer.from(content),
});

export const jsonBody = (call: Call) => JSON.parse(String(call.body)) as Record<string, unknown>;

export function memoryDatabase(): SqlDatabase {
  const db = new Database(':memory:');
  db.exec('CREATE TABLE workspace_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const statement of deploySchema.tables) db.exec(statement);
  return db;
}
