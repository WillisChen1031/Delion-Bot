import { appendFileSync, mkdirSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';

interface Message {
  role?: string;
  content?: unknown;
}

interface Tool {
  name?: string;
  function?: { name?: string; description?: string };
}

interface Body {
  messages?: Message[];
  tools?: Tool[];
}

type Frame = Record<string, unknown>;

const port = Number(process.env.MOCK_PORT ?? 18765);
const logFile = process.env.MOCK_LOG ?? '/tmp/delion-site-harness/mock-model.log';
const bodiesFile = process.env.MOCK_BODIES ?? join(dirname(logFile), 'model-requests.jsonl');
const fakeCases = process.env.MOCK_FAKE_CASES === '1';
mkdirSync(dirname(logFile), { recursive: true });

const log = (entry: Record<string, unknown>) =>
  appendFileSync(logFile, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`);

const text = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .map((part: unknown) =>
            part && typeof part === 'object' && 'text' in part ? String(part.text) : '',
          )
          .join('')
      : '';

const frame = (delta: Frame, finish?: string): Frame => ({
  choices: [{ index: 0, delta, ...(finish ? { finish_reason: finish } : {}) }],
});

let sequence = 0;
const say = (message: string): Frame[] => [frame({ content: message }), frame({}, 'stop')];
const call = (name: string, args: unknown): Frame[] => [
  frame({
    tool_calls: [
      {
        index: 0,
        id: `call_${++sequence}`,
        type: 'function',
        function: { name, arguments: JSON.stringify(args) },
      },
    ],
  }),
  frame({}, 'tool_calls'),
];

const providers = new Set(['cloudflare', 'netlify', 'vercel', 'edgeone', 'edgeone-china']);
const codePattern =
  /#(READY|SKILL|TOOLS|LIST|NEW|UPDATE|DELETE|DOMAINS|BIND|DOMAINSTATUS)\b([^\n]*)/;
const reviewMarker = 'Review the current code changes';

const findSites = `const findSites = (value) => !value || typeof value !== 'object' ? null : Array.isArray(value.sites) ? value.sites : Object.values(value).map(findSites).find(Boolean) ?? null;`;
const listSites = `const raw = await tools.delion({ command: 'site_list', input: {} }); let data = raw; if (typeof raw === 'string') { try { data = JSON.parse(raw); } catch { data = null; } } ${findSites} const sites = findSites(data) ?? [];`;
const pickSite = (provider: string | undefined, name: string) =>
  `const site = sites.find((item) => item.name === ${JSON.stringify(name)} && (${JSON.stringify(provider ?? '')} === '' || item.provider === ${JSON.stringify(provider ?? '')}));`;

function plan(body: Body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const tools = (Array.isArray(body.tools) ? body.tools : []).map(
    (tool) => tool.function?.name ?? tool.name ?? '',
  );
  const all = JSON.stringify(messages);
  if (!tools.length) return { code: 'none', frames: say('网站发布测试') };
  let start = -1;
  let code = '';
  let args: string[] = [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index]?.role !== 'user') continue;
    const match = codePattern.exec(text(messages[index]?.content));
    if (match) {
      start = index;
      code = match[1]!;
      args = match[2]!.trim().split(/\s+/).filter(Boolean);
      break;
    }
  }
  if (!code && fakeCases && all.includes(reviewMarker)) {
    start = messages.findLastIndex((message) => message.role === 'user');
    code = 'REVIEW';
  }
  const after = start < 0 ? [] : messages.slice(start + 1);
  const step = after.filter((message) => message.role === 'assistant').length;
  const lastTool = after.findLast((message) => message.role === 'tool');
  const last = lastTool ? text(lastTool.content) : '';
  const runCode = (body.tools ?? []).find(
    (tool) => (tool.function?.name ?? tool.name) === 'run_code',
  );
  const runCodeText = JSON.stringify(runCode ?? {});
  const offered = {
    tools,
    runCodeOffersSiteDeploy: /tools\[\\?"site_deploy\\?"\]/.test(all + runCodeText),
    runCodeOffersDelion: /tools\[\\?"delion\\?"\]/.test(all + runCodeText),
    skillListed: all.includes('deploy-site'),
  };
  log({ code, step, ...offered, lastTool: last.slice(0, 800) });
  const finish = (label: string) =>
    say(`#${code} ${label}。工具结果：${last.slice(0, 1500) || '（无）'}`);
  const program = (source: string) => {
    if (!tools.includes('run_code'))
      return say(`#${code} 没有 run_code 可用，本轮提供的工具：${tools.join(', ') || '无'}`);
    return call('run_code', { code: source });
  };
  const provider = (value: string | undefined) =>
    value && providers.has(value) ? value : undefined;
  if (code && step > 0 && code !== 'SKILL') return { code, frames: finish('结束') };

  switch (code) {
    case 'READY':
      return { code, frames: say('#READY 会话已建立，可以放入测试目录。') };
    case 'TOOLS':
      return {
        code,
        frames: say(
          `#TOOLS 本轮工具：${tools.join(', ')}。run_code 里有 site_deploy：${offered.runCodeOffersSiteDeploy ? '是' : '否'}。run_code 里有 delion：${offered.runCodeOffersDelion ? '是' : '否'}。提示里有 deploy-site 技能：${offered.skillListed ? '是' : '否'}。`,
        ),
      };
    case 'SKILL':
      if (step === 0) return { code, frames: call('read_skill', { name: 'deploy-site' }) };
      return {
        code,
        frames: say(
          `#SKILL 提示里${offered.skillListed ? '有' : '没有'} deploy-site 技能。技能内容：${last.slice(0, 3000)}`,
        ),
      };
    case 'LIST':
      return { code, frames: program(`${listSites} return data;`) };
    case 'NEW': {
      const [target, name, directory, spa] = args;
      if (!name)
        return { code, frames: say('#NEW 用法：#NEW <平台或 default> <项目名> [目录] [spa]') };
      const input = {
        path: directory ?? 'live-site',
        projectName: name,
        ...(provider(target) ? { provider: provider(target) } : {}),
        ...(spa === 'spa' ? { spa: true } : {}),
      };
      return { code, frames: program(`return await tools.site_deploy(${JSON.stringify(input)});`) };
    }
    case 'UPDATE': {
      const [target, name, directory] = args;
      if (!name) return { code, frames: say('#UPDATE 用法：#UPDATE <平台或 any> <项目名> [目录]') };
      return {
        code,
        frames: program(
          `${listSites} ${pickSite(provider(target), name)} if (!site) return { error: 'site_list 里没有这个网站', name: ${JSON.stringify(name)}, sites }; return await tools.site_deploy({ path: ${JSON.stringify(directory ?? 'live-site-v2')}, projectName: ${JSON.stringify(name)}, siteId: site.siteId });`,
        ),
      };
    }
    case 'DELETE': {
      const [target, name] = args;
      if (!fakeCases)
        return { code, frames: say('#DELETE 这个测试模型没有打开删除，请在「网站」页面里删除。') };
      if (!name) return { code, frames: say('#DELETE 用法：#DELETE <平台或 any> <项目名>') };
      return {
        code,
        frames: program(
          `${listSites} ${pickSite(provider(target), name)} if (!site) return { error: 'site_list 里没有这个网站', name: ${JSON.stringify(name)}, sites }; return await tools.delion({ command: 'site_delete', input: { siteId: site.siteId } });`,
        ),
      };
    }
    case 'DOMAINS':
    case 'DOMAINSTATUS':
    case 'BIND': {
      const [target, name, domain] = args;
      if (!name || (code === 'BIND' && !domain))
        return {
          code,
          frames: say(
            `#${code} 用法：#${code} <平台或 any> <项目名>${code === 'BIND' ? ' <域名，或子域名 主域名>' : ''}`,
          ),
        };
      const command = {
        DOMAINS: 'site_domain_options',
        DOMAINSTATUS: 'site_domain_status',
        BIND: 'site_domain_bind',
      }[code];
      const lookup = `${listSites} ${pickSite(provider(target), name)} if (!site) return { error: 'site_list 里没有这个网站', name: ${JSON.stringify(name)}, sites };`;
      if (code !== 'BIND')
        return {
          code,
          frames: program(
            `${lookup} return await tools.delion({ command: '${command}', input: { siteId: site.siteId } });`,
          ),
        };
      const apex = args[3] ?? domain!.split('.').slice(1).join('.');
      const subdomain = args[3] ? domain! : domain!.split('.')[0];
      const chosen = JSON.stringify({ apex, subdomain });
      return {
        code,
        frames: program(
          `${lookup} const input = { siteId: site.siteId, ...${chosen} }; const checked = await tools.delion({ command: 'site_domain_check', input }); const conflicts = checked?.data?.conflicts ?? checked?.conflicts ?? []; if (checked?.error || checked?.data?.ok === false || conflicts.some((item) => item.blocking)) return { check: checked }; return { check: checked, bind: await tools.delion({ command: 'site_domain_bind', input }) };`,
        ),
      };
    }
    case 'REVIEW':
      return {
        code,
        frames: program(
          `return await tools.site_deploy({ path: 'site', projectName: 'delion-review-test', provider: 'netlify' });`,
        ),
      };
    default:
      return { code, frames: say('收到。') };
  }
}

createServer((request, response) => {
  const chunks: Buffer[] = [];
  request.on('data', (chunk: Buffer) => chunks.push(chunk));
  request.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    if (request.method === 'GET') {
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [{ id: 'mock-model', object: 'model' }] }));
      return;
    }
    let body: Body = {};
    try {
      body = JSON.parse(raw) as Body;
    } catch {
      body = {};
    }
    appendFileSync(bodiesFile, `${raw.replaceAll('\n', ' ')}\n`);
    const { frames } = plan(body);
    response.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    for (const data of frames) response.write(`data: ${JSON.stringify(data)}\n\n`);
    response.write(
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`,
    );
    response.write('data: [DONE]\n\n');
    response.end();
  });
}).listen(port, '127.0.0.1', () => {
  console.log(`MOCK_BASE_URL=http://127.0.0.1:${port}/v1`);
  console.log(`Log: ${logFile}`);
  console.log(`Fake-only cases (model deletion, review probe): ${fakeCases ? 'on' : 'off'}`);
});
