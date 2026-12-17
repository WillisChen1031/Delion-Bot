import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { connect, type Driver } from './cdp.ts';

interface Site {
  id: string;
  provider: string;
  name: string;
  url: string;
  customDomain: string | null;
  pendingDomains: { domain: string; state: string }[];
  workspaceDir: string;
  updatedAt: string;
  lastState: {
    access?: { kind: string; note: string; checked: boolean; checkedAt: string };
    deploymentUrl?: string;
    fileCount: number;
    totalBytes: number;
    ignored: string[];
    findings: { path: string; rule: string }[];
  };
}

interface PlatformEntry {
  platform?: string;
  host?: string;
  reason?: string;
  headers?: string[];
  action?: string;
  method?: string;
  path?: string;
  status?: number | string;
  authorization?: string;
}

interface Result {
  id: string;
  subtask: string;
  requirement: string;
  pass: boolean;
  detail: string;
  evidence: string[];
}

interface Turn {
  card: string;
  reply: string;
  platform: PlatformEntry[];
  sites: Site[];
  shot: string;
}

const here = dirname(new URL(import.meta.url).pathname);
const home = resolve(process.env.DELION_TEST_HOME ?? '/tmp/delion-site-harness/profile');
const work = dirname(home);
const out = resolve(process.env.HARNESS_OUT ?? join(work, 'results'));
const shots = join(out, 'shots');
const platformLog = resolve(process.env.PLATFORM_LOG ?? join(work, 'platform.log'));
const platformState = resolve(process.env.PLATFORM_STATE ?? join(work, 'platform-state.json'));
const only = process.env.HARNESS_ONLY ? new Set(process.env.HARNESS_ONLY.split(',')) : null;
mkdirSync(shots, { recursive: true });

const fakeCredentials = {
  cloudflare: { token: 'cf-harness-token-7Q2W', accountId: 'harness-account-9K' },
  netlify: { token: 'nf-harness-token-4R8T' },
  vercel: { token: 'vc-harness-token-6Y1U' },
  edgeone: { token: 'eo-harness-token-3P5S' },
  'edgeone-china': { token: 'ec-harness-token-8D2F' },
};
const badToken = 'harness-bad-token';
const fakeGithubToken = ['ghp', '_', 'FAKE'.repeat(8), '1234'].join('');
const providers = ['cloudflare', 'netlify', 'vercel', 'edgeone', 'edgeone-china'] as const;
const names: Record<(typeof providers)[number], string> = {
  cloudflare: 'Cloudflare',
  netlify: 'Netlify',
  vercel: 'Vercel',
  edgeone: 'EdgeOne 国际站',
  'edgeone-china': 'EdgeOne 中国站',
};
const subtasks: Record<(typeof providers)[number], string> = {
  cloudflare: '5',
  netlify: '6',
  vercel: '7',
  edgeone: '8',
  'edgeone-china': '8',
};

function projectsOn(provider: (typeof providers)[number]) {
  const state = platformStateNow();
  if (provider !== 'edgeone' && provider !== 'edgeone-china')
    return JSON.stringify(state[provider] ?? {});
  const stores = (state.edgeone ?? {}) as Record<string, unknown>;
  return JSON.stringify(stores[provider === 'edgeone' ? 'global' : 'china'] ?? []);
}

const merge = process.env.HARNESS_MERGE === '1' && existsSync(join(out, 'results.json'));
const earlier: Result[] = merge ? JSON.parse(readFileSync(join(out, 'results.json'), 'utf8')) : [];
const results: Result[] = [];
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
let app: Driver;
let shotCount = merge ? readdirSync(shots).length : 0;
const netlifyDeploys: number[] = [];

function record(result: Result) {
  results.push(result);
  console.log(
    `${result.pass ? 'PASS' : 'FAIL'} ${result.id} ${result.requirement}${result.pass ? '' : ` :: ${result.detail}`}`,
  );
  writeReport();
}

async function until<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeout = 30_000,
  every = 300,
) {
  const end = Date.now() + timeout;
  for (;;) {
    const value = await probe();
    if (value) return value;
    if (Date.now() > end) return null;
    await sleep(every);
  }
}

async function shot(name: string) {
  shotCount += 1;
  const file = join(shots, `${String(shotCount).padStart(3, '0')}-${name}.png`);
  await app.shot(file);
  return relative(out, file);
}

function platformLines() {
  if (!existsSync(platformLog)) return [] as PlatformEntry[];
  return readFileSync(platformLog, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as PlatformEntry);
}

function platformStateNow(): Record<string, unknown> {
  return existsSync(platformState)
    ? (JSON.parse(readFileSync(platformState, 'utf8')) as Record<string, unknown>)
    : {};
}

const sites = () => app.invoke<Site[]>('deploy:sites');

async function clickButtonIn(selector: string, label: string) {
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const scope = document.querySelector(${JSON.stringify(selector)});
    const button = scope && [...scope.querySelectorAll('button, [role=button], [role=radio], [role=tab]')].find((el) => el.innerText.trim() === ${JSON.stringify(label)} || el.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button) return null;
    button.scrollIntoView({ block: 'center' });
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!point) throw new Error(`No ${label} in ${selector}`);
  await app.clickAt(point.x, point.y);
}

async function fill(label: string, value: string) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await sleep(300);
    const focused = await app.evaluate<boolean>(`
      const input = document.querySelector('[aria-label=${JSON.stringify(label)}]');
      if (!input) return false;
      input.focus();
      input.select?.();
      return document.activeElement === input;`);
    if (!focused) continue;
    await app.type(value);
    const current = await app.evaluate<string>(
      `return document.querySelector('[aria-label=${JSON.stringify(label)}]')?.value ?? ''`,
    );
    if (current === value) return;
  }
  throw new Error(`Could not fill ${label}`);
}

const pageText = (last = 20_000) => app.text(last);

async function openSettings() {
  await app.click('网站', true);
  await sleep(700);
  await app.click('平台凭据', true);
  await until(async () => (await pageText(3000)).includes('默认发布平台'), 10_000);
  await sleep(400);
}

let accountLookup = { hint: '', value: '' };

async function cloudflareAccount() {
  await app.evaluate(`document.activeElement?.blur?.(); return true;`);
  const hintPattern =
    /(已读出账号[^\n]*|没能自动读取账号[^\n]*|这个 Token 读不到任何账号[^\n]*|这个 Token 能访问[^\n]*)/;
  const read = () =>
    app.evaluate<{ text: string; value: string }>(`
      const input = document.querySelector('[aria-label="Cloudflare Account ID"]');
      const dialog = input?.closest('[role=dialog],[role=alertdialog]');
      return { text: dialog ? dialog.innerText : '', value: input ? input.value : '' };`);
  const state = await until(async () => {
    const current = await read();
    const hint = hintPattern.exec(current.text)?.[1];
    return hint ? { hint, value: current.value } : null;
  }, 8000);
  if (!state?.value) await fill('Cloudflare Account ID', fakeCredentials.cloudflare.accountId);
  return state ?? { hint: '没有出现读取结果', value: '' };
}

async function saveCredential(provider: (typeof providers)[number], token: string) {
  const row = `[data-setting-id="sites-credential-${provider}"]`;
  const configured = (
    await app.evaluate<string>(`document.querySelector('${row}')?.innerText ?? ''`)
  ).includes('已保存');
  await clickButtonIn(row, configured ? '更换' : '添加');
  await until(async () => (await app.find(`${names[provider]} API Token`)).length > 0, 5000);
  await fill(`${names[provider]} API Token`, token);
  if (provider === 'cloudflare') accountLookup = await cloudflareAccount();
  await sleep(300);
  const logBefore = platformLines().length;
  await app.click('验证并保存', true);
  let answered = 0;
  const outcome = await until(async () => {
    const state = await app.evaluate<{ open: boolean; pending: boolean; error: string }>(`
      const label = ${JSON.stringify(`${names[provider]} API Token`)};
      const dialog = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].reverse().find((el) => el.querySelector('[aria-label="' + label + '"]'));
      const text = dialog ? dialog.innerText : '';
      return { open: Boolean(dialog), pending: text.includes('正在验证'), error: text };`);
    if (!state.open) return 'closed';
    if (state.pending) return null;
    if (platformLines().length > logBefore && !answered) answered = Date.now();
    return answered && Date.now() - answered > 2500 ? 'error' : null;
  }, 20_000);
  return outcome ?? 'timeout';
}

async function closeDialog() {
  if ((await app.find('取消')).length) await app.click('取消', true);
  await sleep(400);
}

async function credentialDialogText(provider: (typeof providers)[number]) {
  return app.evaluate<string>(`
    const label = ${JSON.stringify(`${names[provider]} API Token`)};
    const dialog = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')].reverse().find((el) => el.querySelector('[aria-label="' + label + '"]'));
    return dialog ? dialog.innerText : '';`);
}

const limitedTokens = {
  cloudflare: { token: 'cf-harness-no-workers-5H', missing: 'Workers 脚本 · 编辑' },
  vercel: { token: 'vc-harness-developer-2M', missing: 'Create Project' },
  netlify: { token: 'nf-harness-not-owner-6J', missing: '团队 Owner 角色' },
} as const;

async function permissionGapCases() {
  for (const provider of ['cloudflare', 'vercel', 'netlify'] as const) {
    const { token, missing } = limitedTokens[provider];
    const before = platformLines().length;
    const outcome = await saveCredential(provider, token);
    const text = await credentialDialogText(provider);
    const calls = platformLines().slice(before);
    const evidence = await shot(`settings-${provider}-missing-permission`);
    await clickButtonIn('[role=dialog]', '完成');
    await sleep(400);
    const closed = !(await credentialDialogText(provider));
    const status = await app.invoke<{ configured: Record<string, boolean> }>('deploy:credentials');
    check(
      `A7-${provider}`,
      '9',
      `${names[provider]} Token 缺权限时照样保存，对话框按平台的名字列出缺的权限，点完成关闭，只调用只读接口`,
      outcome === 'error' &&
        text.includes('已保存') &&
        text.includes(missing) &&
        closed &&
        status.configured[provider] === true &&
        writes(calls).length === 0,
      `${outcome}; 关闭 ${closed}; 平台请求 ${callList(calls)}; ${brief(text.slice(-400), 300)}`,
      [evidence],
    );
    await saveAgain(provider);
  }
}

async function setMode(mode: string) {
  await app.click('Agent 权限');
  await sleep(500);
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const option = [...document.querySelectorAll('[role=menuitemradio],[role=menuitem],[role=option]')].find((el) => el.innerText.trim() === ${JSON.stringify(mode)});
    if (!option) return null;
    const r = option.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!point) throw new Error(`No permission option ${mode}`);
  await app.clickAt(point.x, point.y);
  await sleep(600);
  if (mode === '完全访问' && (await pageText(3000)).includes('启用完全访问')) {
    await app.click('我已了解风险，并愿意继续');
    await sleep(300);
    await app.click('启用完全访问', true);
    await sleep(600);
  }
  const label = (await app.find('Agent 权限'))[0]?.label ?? '';
  if (!label.includes(mode)) throw new Error(`Permission mode is ${label}, wanted ${mode}`);
}

let chatFolder = '';

async function newChat(mode: string, stage: string[] = ['live', 'rules']) {
  const ready = await until(
    async () => {
      await app.key('Escape');
      await app.click('新建聊天', true);
      await sleep(1000);
      return (await app.find('Agent 权限')).length > 0;
    },
    15_000,
    500,
  );
  if (!ready) throw new Error('New chat did not open');
  await setMode(mode);
  await send('#READY');
  await until(async () => (await pageText(3000)).includes('#READY 会话已建立'), 30_000);
  const sessions = join(home, 'Documents', 'Delion Bot', 'chat-sessions');
  chatFolder = readdirSync(sessions)
    .map((name) => join(sessions, name))
    .filter((path) => statSync(path).isDirectory())
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0]!;
  if (stage.length)
    execFileSync(process.execPath, [join(here, 'stage.ts'), ...stage, '--dir', chatFolder], {
      stdio: 'ignore',
    });
}

async function send(message: string) {
  await app.click('发送给助手');
  await sleep(200);
  await app.type(message);
  await sleep(150);
  await app.key('Enter');
}

const replyMarker = /#(NEW|UPDATE|LIST|DELETE|REVIEW|DOMAINS|BIND|DOMAINSTATUS) 结束。工具结果：/g;
const countReplies = async () => [...(await pageText(400_000)).matchAll(replyMarker)].length;
const approvalButtons = async () =>
  (await app.find('允许本次')).filter((item) => item.tag === 'button');

async function cardText() {
  return app.evaluate<string>(`
    const card = [...document.querySelectorAll('[aria-label="权限审批"]')].at(-1);
    if (!card) return '';
    const toggle = card.querySelector('[aria-label="展开请求内容"]');
    if (toggle) toggle.click();
    await new Promise((done) => setTimeout(done, 400));
    return card.innerText;`);
}

async function waitNetlifySlot() {
  const now = Date.now();
  const recent = netlifyDeploys.filter((at) => now - at < 62_000);
  if (recent.length >= 3) await sleep(62_000 - (now - recent[0]!));
}

async function turn(
  message: string,
  options: { decide?: 'allow' | 'deny'; netlify?: boolean; timeout?: number; name?: string } = {},
): Promise<Turn> {
  if (options.netlify) {
    await waitNetlifySlot();
    netlifyDeploys.push(Date.now());
  }
  const before = await countReplies();
  const logStart = platformLines().length;
  await send(message);
  const cards: string[] = [];
  const cardShots: string[] = [];
  const timeout = options.timeout ?? 60_000;
  let state: string | null = null;
  for (let round = 0; round < 4; round += 1) {
    state = await until(
      async () =>
        (await approvalButtons()).length ? 'card' : (await countReplies()) > before ? 'done' : null,
      timeout,
    );
    if (state !== 'card') break;
    const text = await cardText();
    cards.push(text);
    cardShots.push(await shot(`${options.name ?? 'turn'}-card${round ? `-${round + 1}` : ''}`));
    const gated = /公开发布网站|site_deploy|site_delete|删除|绑定自定义域名|site_domain_bind/.test(
      text,
    );
    const choice = gated ? (options.decide ?? 'deny') : 'allow';
    await app.click(choice === 'allow' ? '1 允许本次' : '2 拒绝', true);
    await sleep(800);
  }
  const card = cards
    .filter((text) =>
      /公开发布网站|site_deploy|site_delete|删除|绑定自定义域名|site_domain_bind/.test(text),
    )
    .join(' || ');
  const cardShot = cardShots.join(', ');
  await sleep(500);
  const text = await pageText(400_000);
  const index = text.lastIndexOf('结束。工具结果：');
  const reply =
    index >= 0 && (await countReplies()) > before
      ? text.slice(index, index + 2500)
      : `(no reply: ${state ?? 'timeout'})`;
  const finalShot = await shot(options.name ?? 'turn');
  return {
    card,
    reply,
    platform: platformLines().slice(logStart),
    sites: await sites(),
    shot: [cardShot, finalShot].filter(Boolean).join(', '),
  };
}

function check(
  id: string,
  subtask: string,
  requirement: string,
  pass: boolean,
  detail: string,
  evidence: string[],
) {
  record({ id, subtask, requirement, pass, detail, evidence });
}

const brief = (value: string, size = 400) => value.replace(/\s+/g, ' ').slice(0, size);
const writes = (entries: PlatformEntry[]) =>
  entries.filter(
    (entry) =>
      entry.method &&
      entry.method !== 'GET' &&
      !/^(Describe|TokenPing|Check)/.test(entry.action ?? ''),
  );
const callList = (entries: PlatformEntry[]) =>
  entries
    .map(
      (entry) =>
        `${entry.method} ${entry.path}${entry.action ? ` ${entry.action}` : ''} ${entry.status}`,
    )
    .join(', ');

function treeHash(root: string) {
  const hash = createHash('sha256');
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      const full = join(path, name);
      const info = lstatSync(full, { throwIfNoEntry: false });
      const detail = info?.isSymbolicLink()
        ? `link:${readlinkSync(full)}`
        : `${info?.mtimeMs ?? 'missing'}:${info?.size ?? 0}`;
      hash.update(`${relative(root, full)}:${detail}\n`);
      if (info?.isDirectory()) walk(full);
    }
  };
  walk(root);
  return hash.digest('hex');
}

function writeReport() {
  const fresh = new Map(results.map((result) => [result.id, result]));
  const all = [
    ...earlier.map((result) => fresh.get(result.id) ?? result),
    ...results.filter((result) => !earlier.some((old) => old.id === result.id)),
  ];
  writeFileSync(join(out, 'results.json'), `${JSON.stringify(all, null, 2)}\n`);
  const lines = [
    '# 网站发布端到端测试（模拟平台）',
    '',
    `通过 ${all.filter((result) => result.pass).length} / ${all.length}`,
    '',
    '| 编号 | 子任务 | 要求 | 结果 | 说明 | 证据 |',
    '| --- | --- | --- | --- | --- | --- |',
    ...all.map(
      (result) =>
        `| ${result.id} | ${result.subtask} | ${result.requirement} | ${result.pass ? '通过' : '未通过'} | ${result.detail.replaceAll('|', '\\|').replaceAll('\n', ' ')} | ${result.evidence.join('<br>')} |`,
    ),
    '',
  ];
  writeFileSync(join(out, 'results.md'), lines.join('\n'));
}

const want = (id: string) => !only || [...only].some((prefix) => id.startsWith(prefix));

let badAccountHint = '';

async function credentialCases() {
  await openSettings();
  const empty = await pageText(4000);
  check(
    'A0',
    '9',
    '设置 › 网站发布列出五个平台（EdgeOne 分国际站和中国站），未配置时默认平台为不指定',
    providers.every((provider) => empty.includes(names[provider])) && empty.includes('未配置'),
    brief(empty, 300),
    [await shot('settings-empty')],
  );
  for (const provider of providers) {
    const before = platformLines().length;
    const outcome = await saveCredential(provider, `${provider}-${badToken}`);
    if (provider === 'cloudflare') badAccountHint = accountLookup.hint;
    const text = await pageText(4000);
    const calls = platformLines().slice(before);
    const evidence = await shot(`settings-${provider}-bad-token`);
    await closeDialog();
    const status = await app.invoke<{ configured: Record<string, boolean> }>('deploy:credentials');
    check(
      `A1-${provider}`,
      '9',
      `${names[provider]} 错误 Token 在保存前被只读接口拒绝，不落盘`,
      outcome === 'error' &&
        !status.configured[provider] &&
        writes(calls).length === 0 &&
        calls.length > 0,
      `${outcome}; 平台请求 ${calls.map((call) => `${call.method} ${call.path} ${call.status}`).join(', ')}; ${brief(text.slice(-300), 200)}`,
      [evidence],
    );
  }
  for (const provider of providers) {
    const before = platformLines().length;
    const outcome = await saveCredential(provider, fakeCredentials[provider].token);
    const calls = platformLines().slice(before);
    const status = await app.invoke<{
      configured: Record<string, boolean>;
      defaultProvider: string | null;
    }>('deploy:credentials');
    check(
      `A2-${provider}`,
      '9',
      `${names[provider]} 凭据通过设置界面保存，保存前只调用只读接口`,
      outcome === 'closed' && status.configured[provider] === true && writes(calls).length === 0,
      `${outcome}; 平台请求 ${calls.map((call) => `${call.method} ${call.path} ${call.status}`).join(', ')}; 默认平台 ${status.defaultProvider}`,
      [await shot(`settings-${provider}-saved`)],
    );
    if (provider === 'cloudflare')
      check(
        'A6',
        '9',
        'Cloudflare 粘贴 API Token 后自动读取账号并填好 Account ID，错误 Token 时提示手动填写',
        accountLookup.value === fakeCredentials.cloudflare.accountId &&
          accountLookup.hint.includes('已读出账号「Harness test account」') &&
          badAccountHint.includes('没能自动读取账号') &&
          calls.some(
            (call) =>
              call.method === 'GET' && Boolean(call.path?.startsWith('/client/v4/accounts')),
          ),
        `正确 Token：${accountLookup.hint}（${accountLookup.value}）; 错误 Token：${badAccountHint}`,
        [],
      );
  }
  const status = await app.invoke<{ defaultProvider: string | null }>('deploy:credentials');
  check(
    'A3',
    '9',
    '第一个保存的平台自动成为默认平台',
    status.defaultProvider === 'cloudflare',
    `默认平台 ${status.defaultProvider}`,
    [],
  );
  await permissionGapCases();
}

const keyRow = '[data-setting-id="sites-credential-edgeone-china"]';
const keyLabel = (field: 'SecretId' | 'SecretKey') => `${names['edgeone-china']} ${field}`;
const fakeKey = { secretId: 'AKIDharnessFAKEkey01', secretKey: 'harness-fake-secret-01' };

async function keyDialogText() {
  return app.evaluate<string>(`
    const dialog = [...document.querySelectorAll('[role=dialog]')].reverse().find((el) => el.innerText.includes('自动申请证书'));
    return dialog ? dialog.innerText : '';`);
}

async function keyFields() {
  return app.evaluate<{ id: string; key: string; count: number }>(`
    const id = document.querySelector('[aria-label=${JSON.stringify(keyLabel('SecretId'))}]');
    const key = document.querySelector('[aria-label=${JSON.stringify(keyLabel('SecretKey'))}]');
    return { id: id?.value ?? '', key: key?.value ?? '', count: [id, key].filter(Boolean).length };`);
}

async function bodyHas(text: string, timeout = 5000) {
  return until(
    () => app.evaluate<boolean>(`return document.body.innerText.includes(${JSON.stringify(text)})`),
    timeout,
  );
}

async function keyStatus() {
  const status = await app.invoke<{ certificateKey: Record<string, boolean> }>(
    'deploy:credentials',
  );
  return status.certificateKey['edgeone-china'] === true;
}

const keyRowText = () =>
  app.evaluate<string>(`return document.querySelector('${keyRow}')?.innerText ?? ''`);

async function certificateKeyCases() {
  await openSettings();
  await clearToasts();
  await clickButtonIn(keyRow, '自动申请证书');
  await until(async () => (await keyFields()).count === 2, 5000);
  await fill(keyLabel('SecretId'), fakeKey.secretId);
  await fill(keyLabel('SecretKey'), fakeKey.secretKey);
  await app.key('Escape');
  await sleep(400);
  await app.clickAt(6, 6);
  await sleep(500);
  const kept = await keyFields();
  check(
    'K1',
    '证书',
    '填了腾讯云 API 密钥后按 Esc 或点弹窗外面，弹窗不关、填的内容还在',
    kept.id === fakeKey.secretId && kept.key === fakeKey.secretKey,
    `SecretId ${kept.id === fakeKey.secretId ? '还在' : '没了'}；SecretKey ${kept.key === fakeKey.secretKey ? '还在' : '没了'}`,
    [await shot('key-keep-open')],
  );
  const before = platformLines().length;
  await clickButtonIn('[role=dialog]', '验证并保存');
  const closed = await until(async () => !(await keyDialogText()), 20_000);
  const toast = await bodyHas('已保存腾讯云 API 密钥');
  const calls = platformLines()
    .slice(before)
    .filter((entry) => entry.platform === 'teo');
  const saved = await keyStatus();
  const row = await keyRowText();
  await clearToasts();
  const savedShot = await shot('key-saved');
  const layout = await app.evaluate<{ part: string; lines: number }[]>(`
    const row = document.querySelector('${keyRow}');
    const title = row && [...row.querySelectorAll('span')].find((el) => el.innerText.includes('证书密钥已保存') && el.innerText.includes('${names['edgeone-china']}'));
    const parts = title ? [...title.children] : [];
    const buttons = row ? [...row.querySelectorAll('button')] : [];
    return [...parts, ...buttons].map((el) => {
      const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      const tops = new Set();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) if (rect.width > 0) tops.add(Math.round(rect.top / 4));
      }
      return { part: el.innerText.trim(), lines: tops.size };
    });`);
  check(
    'K2',
    '证书',
    '「验证并保存」只调只读接口校验密钥，存上后弹窗关闭、提示已保存，这一行写「证书密钥已保存」',
    Boolean(closed) &&
      Boolean(toast) &&
      saved &&
      row.includes('证书密钥已保存') &&
      calls.some((entry) => entry.action === 'DescribeZones' && entry.status === 200) &&
      writes(calls).length === 0,
    `弹窗${closed ? '已关' : '没关'}；提示${toast ? '有' : '没有'}；凭据 ${saved ? '有密钥' : '没有密钥'}；请求 ${callList(calls) || '无'}；${brief(row, 160)}`,
    [savedShot],
  );
  check(
    'K6',
    '证书',
    '密钥存上后，EdgeOne 中国站这一行的标题、每个标签和按钮都不从字中间断开（放不下就整个挪到下一行）',
    layout.length >= 6 && layout.every((entry) => entry.lines === 1),
    layout.map((entry) => `${entry.part} ${entry.lines} 行`).join('；') || '没找到这一行',
    [savedShot],
  );
  await clickButtonIn(keyRow, '证书密钥');
  const shown = await until(async () => {
    const text = await keyDialogText();
    return text.includes('已保存腾讯云 API 密钥') ? text : null;
  }, 5000);
  const hidden = await keyFields();
  check(
    'K3',
    '证书',
    '再打开弹窗：写明已保存（不显示内容），有「更换密钥」「移除密钥」，没有空白的输入框',
    Boolean(shown?.includes('为了安全不显示内容')) &&
      Boolean(shown?.includes('更换密钥')) &&
      Boolean(shown?.includes('移除密钥')) &&
      hidden.count === 0 &&
      !shown?.includes(fakeKey.secretId),
    brief(shown ?? '弹窗没有写已保存', 240),
    [await shot('key-saved-dialog')],
  );
  const badBefore = platformLines().length;
  await clickButtonIn('[role=dialog]', '更换密钥');
  await until(async () => (await keyFields()).count === 2, 5000);
  await fill(keyLabel('SecretId'), 'AKIDharness-bad-02');
  await fill(keyLabel('SecretKey'), 'harness-fake-secret-02');
  await clickButtonIn('[role=dialog]', '验证并保存');
  const refused = await until(async () => {
    const text = await keyDialogText();
    return text.includes('没有保存：') && !text.includes('正在验证') ? text : null;
  }, 20_000);
  const stillSaved = await keyStatus();
  const badCalls = platformLines()
    .slice(badBefore)
    .filter((entry) => entry.platform === 'teo');
  check(
    'K4',
    '证书',
    '更换成腾讯云不认的密钥：弹窗不关，写「没有保存：」和原因，原来的密钥还在',
    Boolean(refused?.includes('腾讯云不认这个 API 密钥')) &&
      stillSaved &&
      writes(badCalls).length === 0,
    `${brief(refused ?? (await keyDialogText()) ?? '弹窗没了', 240)}；凭据 ${stillSaved ? '仍有密钥' : '密钥没了'}`,
    [await shot('key-refused')],
  );
  await clickButtonIn('[role=dialog]', '取消');
  await until(async () => (await keyFields()).count === 0, 5000);
  await clickButtonIn('[role=dialog]', '移除密钥');
  const removedClosed = await until(async () => !(await keyDialogText()), 10_000);
  const removedToast = await bodyHas('已移除腾讯云 API 密钥');
  const removed = !(await keyStatus());
  const rowAfter = await keyRowText();
  check(
    'K5',
    '证书',
    '「移除密钥」后弹窗关闭、提示已移除，这一行回到「自动申请证书」',
    Boolean(removedClosed) &&
      Boolean(removedToast) &&
      removed &&
      rowAfter.includes('自动申请证书') &&
      !rowAfter.includes('证书密钥已保存'),
    `弹窗${removedClosed ? '已关' : '没关'}；提示${removedToast ? '有' : '没有'}；凭据 ${removed ? '没有密钥' : '仍有密钥'}；${brief(rowAfter, 160)}`,
    [await shot('key-removed')],
  );
  await clearToasts();
}

async function setDefault(provider: string | null) {
  await openSettings();
  await app.click('默认发布平台', true);
  await sleep(400);
  const label = provider ? names[provider as keyof typeof names] : '不指定';
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const option = [...document.querySelectorAll('[role=option]')].find((el) => el.innerText.trim() === ${JSON.stringify(label)});
    if (!option) return null;
    const r = option.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!point) throw new Error(`No default option ${label}`);
  await app.clickAt(point.x, point.y);
  await sleep(600);
  return app.invoke<{ defaultProvider: string | null }>('deploy:credentials');
}

async function sendAndRead(message: string, marker: string) {
  const count = (text: string) => text.split(marker).length - 1;
  const seen = count(await pageText(400_000));
  await send(message);
  await until(async () => count(await pageText(400_000)) > seen, 30_000);
  await sleep(500);
  const text = await pageText(400_000);
  return text.slice(text.lastIndexOf(marker));
}

async function skillCases() {
  await newChat('自动批准', []);
  const text = await sendAndRead('#SKILL', '#SKILL 提示里');
  const body = existsSync(join(work, 'model-requests.jsonl'))
    ? readFileSync(join(work, 'model-requests.jsonl'), 'utf8')
    : '';
  const skill = text;
  const expectations: [string, RegExp][] = [
    ['先 site_list', /site_list/],
    ['新建或更新由用户选择', /Do not decide for them/],
    ['告知会公开', /public/],
    ['未配置凭据时引导去设置', /Settings › 网站发布/],
    ['不向用户索要 token', /Never ask the user for a token/],
    ['单文件页面放进 staging 目录并以 index.html 为根', /staging[\s\S]*index\.html/],
    ['不把 .html 文件当 path', /Never pass an `?\.html`? file as `?path/],
  ];
  const missing = expectations.filter(([, pattern]) => !pattern.test(skill)).map(([name]) => name);
  check(
    'H1',
    '11',
    'deploy-site 技能出现在提示里，read_skill 能读到，内容覆盖准备目录、先查登记、新建或更新确认、引导去设置、不索要 token',
    skill.includes('提示里有 deploy-site') && missing.length === 0,
    missing.length ? `缺少：${missing.join('、')}` : brief(skill, 300),
    [await shot('skill')],
  );
  const description = body.match(/site_deploy[^\n]{0,3000}/)?.[0] ?? '';
  check(
    'H2',
    '10',
    'site_deploy 工具说明要求先告知会公开、先让用户在新建与更新之间选择',
    /public|公开/i.test(description) && /site_list|siteId|update/i.test(description),
    brief(description, 400),
    ['model-requests.jsonl'],
  );
}

async function permissionCases() {
  await newChat('计划模式', ['live']);
  const tools = await sendAndRead('#TOOLS', '#TOOLS 本轮工具');
  const planTurn = await turn('#NEW netlify harness-plan', { name: 'plan-new' });
  check(
    'B1',
    '10',
    '计划模式不提供 site_deploy，调用失败且不触达平台',
    /run_code 里有 site_deploy：否/.test(tools) &&
      !planTurn.card &&
      writes(planTurn.platform).length === 0 &&
      !planTurn.sites.some((site) => site.name === 'harness-plan'),
    `${brief(tools, 250)} / ${brief(planTurn.reply, 250)}`,
    [planTurn.shot],
  );

  await newChat('请求批准', ['live']);
  const approval = await turn('#NEW netlify harness-approval', {
    decide: 'deny',
    name: 'approval-deny',
    netlify: true,
  });
  check(
    'B2',
    '10',
    '请求批准模式发布前询问，确认信息含平台、新建、文件数、总大小',
    /Netlify/.test(approval.card) &&
      /新建/.test(approval.card) &&
      /3/.test(approval.card) &&
      /B|KB|KiB/.test(approval.card),
    brief(approval.card, 400),
    [approval.shot],
  );
  check(
    'B3',
    '2',
    '拒绝后不创建平台项目，也不登记',
    writes(approval.platform).length === 0 &&
      !approval.sites.some((site) => site.name === 'harness-approval'),
    `平台写请求 ${writes(approval.platform).length}; ${brief(approval.reply, 200)}`,
    [approval.shot],
  );

  await newChat('自动批准', ['live']);
  const auto = await turn('#NEW netlify harness-auto', {
    decide: 'allow',
    name: 'auto-allow',
    netlify: true,
  });
  const created = auto.sites.find((site) => site.name === 'harness-auto');
  check(
    'B4',
    '10',
    '自动批准模式发布前同样询问，允许后发布成功并登记',
    Boolean(auto.card) && Boolean(created) && /"ok"\s*:\s*true|url/.test(auto.reply),
    `${brief(auto.card, 250)} / ${brief(auto.reply, 250)}`,
    [auto.shot],
  );
  check(
    'C10a',
    '3',
    '.env 与符号链接不上传，文件数 3（index.html、logo.png、about/index.html）',
    created?.lastState.fileCount === 3 && created.lastState.ignored.some((path) => path === '.env'),
    `fileCount ${created?.lastState.fileCount}; ignored ${JSON.stringify(created?.lastState.ignored)}`,
    [auto.shot],
  );
  const update = await turn('#UPDATE netlify harness-auto', {
    decide: 'allow',
    name: 'auto-update',
    netlify: true,
  });
  const updated = update.sites.find((site) => site.name === 'harness-auto');
  check(
    'B5',
    '10',
    '更新已登记网站时确认信息写明覆盖已有站点',
    /覆盖|更新/.test(update.card) &&
      updated?.id === created?.id &&
      updated?.updatedAt !== created?.updatedAt,
    `${brief(update.card, 300)} / 登记 ${updated?.id === created?.id ? '同一条' : '不同'}`,
    [update.shot],
  );
  const keep = await turn('#DELETE netlify harness-auto', {
    decide: 'deny',
    name: 'auto-delete-deny',
  });
  check(
    'B6',
    '10',
    '自动批准模式下 site_delete 先询问：确认框写明平台、网站、网址和删除后无法恢复，拒绝后网站保留',
    /删除网站/.test(keep.card) &&
      /Netlify/.test(keep.card) &&
      /harness-auto\.netlify\.app/.test(keep.card) &&
      /无法恢复/.test(keep.card) &&
      !/参数/.test(keep.card) &&
      writes(keep.platform).length === 0 &&
      keep.sites.some((site) => site.name === 'harness-auto'),
    `${brief(keep.card, 300)}; 平台写请求 ${writes(keep.platform).length}; ${brief(keep.reply, 200)}`,
    [keep.shot],
  );
  const del = await turn('#DELETE netlify harness-auto', { decide: 'allow', name: 'auto-delete' });
  check(
    'B6a',
    '2',
    '自动批准模式下允许删除后，平台项目被删掉并移除登记',
    /删除网站/.test(del.card) &&
      del.platform.some((entry) => entry.method === 'DELETE' && Number(entry.status) < 300) &&
      !del.sites.some((site) => site.name === 'harness-auto'),
    `${brief(del.reply, 250)}; 平台 ${callList(del.platform)}`,
    [del.shot],
  );

  const secret = await turn('#NEW netlify harness-secret live-secret', {
    decide: 'deny',
    name: 'secret-auto',
  });
  check(
    'D1',
    '4',
    '自动批准模式下敏感内容让确认标题写明疑似敏感，并列出文件与规则',
    /敏感/.test(secret.card) && /github-pat/.test(secret.card) && /index\.html/.test(secret.card),
    brief(secret.card, 300),
    [secret.shot],
  );

  await newChat('完全访问', ['live']);
  const fullClean = await turn('#NEW netlify harness-full', { name: 'full-clean', netlify: true });
  check(
    'B7',
    '10',
    '完全访问模式下干净目录直接发布，不询问',
    !fullClean.card && fullClean.sites.some((site) => site.name === 'harness-full'),
    brief(fullClean.reply, 300),
    [fullClean.shot],
  );
  const fullDelete = await turn('#DELETE netlify harness-full', { name: 'full-delete' });
  check(
    'B6b',
    '10',
    '完全访问模式下 site_delete 不询问，直接删除',
    !fullDelete.card &&
      fullDelete.platform.some(
        (entry) => entry.method === 'DELETE' && Number(entry.status) < 300,
      ) &&
      !fullDelete.sites.some((site) => site.name === 'harness-full'),
    `${brief(fullDelete.reply, 250)}; 平台 ${callList(fullDelete.platform)}`,
    [fullDelete.shot],
  );
  const fullSecret = await turn('#NEW netlify harness-full-secret live-secret', {
    decide: 'allow',
    name: 'full-secret',
    netlify: true,
  });
  const secretSite = fullSecret.sites.find((site) => site.name === 'harness-full-secret');
  check(
    'D2',
    '4',
    '完全访问模式下命中敏感内容仍然询问',
    /敏感/.test(fullSecret.card),
    brief(fullSecret.card, 250),
    [fullSecret.shot],
  );
  check(
    'D3',
    '4',
    '扫描结果写入部署记录，命中内容本身不写入',
    Boolean(secretSite?.lastState.findings.some((finding) => finding.rule === 'github-pat')) &&
      !JSON.stringify(secretSite ?? {}).includes(fakeGithubToken),
    JSON.stringify(secretSite?.lastState.findings ?? null),
    [fullSecret.shot],
  );
}

async function directoryCases() {
  await newChat('自动批准', ['live', 'rules']);
  const source = treeHash(join(chatFolder, 'live-site'));
  const rejected: [string, string, string, RegExp][] = [
    ['C1', '.html 文件不能当 path', 'live-site/index.html', /不能是 \.html 文件/],
    ['C2', '工作区外的绝对路径被拒绝', '/etc', /不在当前工作区内/],
    ['C3', 'path 是符号链接时被拒绝', 'r-link', /不能是符号链接/],
    ['C4', '不存在的目录被拒绝', 'r-missing', /目录不存在/],
    ['C5', 'path 是文件时被拒绝', 'r-file.txt', /不是目录/],
    ['C6', '经符号链接指到工作区外的目录被拒绝', 'r-escape/site', /不在当前工作区内/],
    ['C7', '根目录没有 index.html 时被拒绝', 'r-noindex', /必须有 index\.html/],
    ['C8', '根 index.html 是目录时被拒绝', 'r-index-dir', /必须有 index\.html/],
    ['C9', '根 index.html 是符号链接时被拒绝', 'r-index-link', /必须有 index\.html/],
  ];
  for (const [id, requirement, path, pattern] of rejected) {
    const result = await turn(`#NEW netlify harness-${id.toLowerCase()} ${path}`, {
      name: `dir-${id}`,
    });
    check(
      id,
      '3',
      requirement,
      pattern.test(result.reply) &&
        !result.card &&
        writes(result.platform).length === 0 &&
        !result.sites.some((site) => site.name === `harness-${id.toLowerCase()}`),
      brief(result.reply, 250),
      [result.shot],
    );
  }
  const ignored = await turn('#NEW netlify harness-ignored r-ignored', {
    decide: 'allow',
    name: 'dir-ignored',
    netlify: true,
  });
  const site = ignored.sites.find((item) => item.name === 'harness-ignored');
  const state = JSON.stringify(platformStateNow().netlify ?? {});
  check(
    'C10',
    '3',
    '忽略 .git、node_modules、.DS_Store、.env*，跳过符号链接，子目录用 POSIX 路径',
    site?.lastState.fileCount === 2 &&
      ['.git', 'node_modules', '.DS_Store', '.env', '.env.local', 'sub/.env.production'].every(
        (path) => site.lastState.ignored.includes(path),
      ) &&
      state.includes('sub/dir/page.html') &&
      !state.includes('inner-link') &&
      !state.includes('outer-link'),
    `fileCount ${site?.lastState.fileCount}; ignored ${JSON.stringify(site?.lastState.ignored)}; card ${brief(ignored.card, 200)}`,
    [ignored.shot],
  );
  const hash = await turn('#NEW netlify harness-hash r-netlify-hash', { name: 'dir-hash' });
  check(
    'C11',
    '3',
    'Netlify 预检拒绝路径里带 # 的文件',
    /不接受路径里含 # 或 \?/.test(hash.reply) && writes(hash.platform).length === 0,
    brief(hash.reply, 200),
    [hash.shot],
  );
  check(
    'C12',
    '3',
    '发布不修改用户源目录',
    treeHash(join(chatFolder, 'live-site')) === source,
    '发布前后 live-site 的文件列表、大小与修改时间一致',
    [],
  );
}

async function limitCases() {
  await newChat('自动批准', ['limits']);
  const cases: [string, string, string, string, RegExp][] = [
    ['C13', 'Cloudflare 单文件超过 25 MiB 被拒绝', 'cloudflare', 'l-cf-big', /单文件上限 25 MiB/],
    ['C14', 'Vercel 超过 15,000 个文件被拒绝', 'vercel', 'l-vercel-15001', /超过该平台上限 15000/],
    ['C15', '超过 20,000 个文件被拒绝', 'netlify', 'l-common-20001', /文件数超过上限 20000/],
    ['C16', '总大小超过 200 MiB 被拒绝', 'netlify', 'l-total-201mib', /总大小超过上限 200 MiB/],
  ];
  for (const [id, requirement, provider, path, pattern] of cases) {
    const result = await turn(`#NEW ${provider} harness-${id.toLowerCase()} ${path}`, {
      name: `limit-${id}`,
      timeout: 120_000,
    });
    check(
      id,
      '3',
      requirement,
      pattern.test(result.reply) && !result.card && writes(result.platform).length === 0,
      brief(result.reply, 200),
      [result.shot],
    );
  }
  const soft = await turn('#NEW vercel harness-soft l-vercel-soft', {
    decide: 'deny',
    name: 'limit-soft',
    timeout: 120_000,
  });
  check(
    'C17',
    '7',
    'Vercel 总大小超过 100 MB 时确认里提示 Hobby 上传上限',
    /100 MB/.test(soft.card),
    brief(soft.card, 300),
    [soft.shot],
  );
}

async function platformCases() {
  await newChat('完全访问', ['live']);
  for (const provider of providers) {
    const name = `harness-${provider}`;
    const first = await turn(`#NEW ${provider} ${name}`, {
      name: `${provider}-new`,
      netlify: provider === 'netlify',
      timeout: 90_000,
    });
    const site = first.sites.find((item) => item.name === name && item.provider === provider);
    const projects = projectsOn(provider);
    check(
      `E1-${provider}`,
      subtasks[provider],
      `${names[provider]} 首次发布：平台建项目、上传 3 个文件、登记网址`,
      Boolean(site?.url) && site?.lastState.fileCount === 3 && projects.includes(name),
      `${site?.url ?? '无登记'}; 平台 ${callList(first.platform)}; ${brief(first.reply, 200)}`,
      [first.shot],
    );
    accessCheck(provider, name, site, first);
    const second = await turn(`#UPDATE ${provider} ${name}`, {
      name: `${provider}-update`,
      netlify: provider === 'netlify',
      timeout: 90_000,
    });
    const again = second.sites.find((item) => item.name === name && item.provider === provider);
    check(
      `E2-${provider}`,
      subtasks[provider],
      `${names[provider]} 原地更新：同一登记、同一平台项目、新部署`,
      Boolean(again) &&
        again?.id === site?.id &&
        again?.updatedAt !== site?.updatedAt &&
        writes(second.platform).length > 0,
      `平台 ${callList(second.platform)}; ${brief(second.reply, 200)}`,
      [second.shot],
    );
    const clash = await turn(`#NEW ${provider} already-there`, { name: `${provider}-clash` });
    check(
      `F1-${provider}`,
      '15',
      `${names[provider]} 站点名冲突：账号里已有同名项目时拒绝新建`,
      /已有名为 already-there 的项目/.test(clash.reply) && writes(clash.platform).length === 0,
      brief(clash.reply, 250),
      [clash.shot],
    );
    const own = await turn(`#NEW ${provider} ${name}`, { name: `${provider}-clash-own` });
    check(
      `F6-${provider}`,
      '15',
      `${names[provider]} 同名冲突：本机已登记过同名网站时，提示里给出它的 siteId，不说没登记`,
      Boolean(site) &&
        own.reply.includes(`siteId ${site?.id}`) &&
        /要更新它，请传这个 siteId/.test(own.reply) &&
        !/没有它的发布记录/.test(own.reply) &&
        writes(own.platform).length === 0,
      brief(own.reply, 250),
      [own.shot],
    );
    for (const [id, failure, retryable] of [
      ['F2', 'badtoken', false],
      ['F3', 'quota', provider !== 'edgeone' && provider !== 'edgeone-china'],
      ['F4', 'server', true],
    ] as const) {
      const result = await turn(`#NEW ${provider} err-${failure}-${provider}`, {
        name: `${provider}-${failure}`,
        netlify: provider === 'netlify',
        timeout: 90_000,
      });
      const flag = result.reply.match(/"retryable"\s*:\s*(true|false)/)?.[1];
      check(
        `${id}-${provider}`,
        '15',
        `${names[provider]} ${{ badtoken: 'Token 失效', quota: '超额', server: '平台故障' }[failure]}：原样透出平台原因并标注是否可重试`,
        flag === String(retryable) &&
          !result.sites.some((item) => item.name === `err-${failure}-${provider}`),
        `retryable=${flag ?? '未给出'}（期望 ${retryable}）; ${brief(result.reply, 300)}`,
        [result.shot],
      );
    }
  }
  const timeout = await turn('#NEW vercel err-timeout-vercel', {
    name: 'vercel-timeout',
    timeout: 400_000,
  });
  check(
    'F5-vercel',
    '15',
    'Vercel 超时：请求超时后报错并标注可重试',
    /"retryable"\s*:\s*true/.test(timeout.reply) &&
      !timeout.sites.some((item) => item.name === 'err-timeout-vercel'),
    brief(timeout.reply, 300),
    [timeout.shot],
  );
}

function accessCheck(
  provider: (typeof providers)[number],
  name: string,
  site: Site | undefined,
  first: Turn,
) {
  const access = site?.lastState.access;
  const visits = first.platform.filter((entry) => entry.platform === 'sites');
  const said = (kind: string) =>
    new RegExp(`"access"\\s*:\\s*\\{\\s*"kind"\\s*:\\s*"${kind}"`).test(first.reply);
  const opened =
    access?.kind === 'public' &&
    access.checked &&
    said('public') &&
    visits.length > 0 &&
    visits.every((entry) => entry.authorization === 'none' && Number(entry.status) < 400);
  const pass = {
    cloudflare: opened,
    netlify: opened,
    vercel:
      opened &&
      site?.url === `https://${name}.vercel.app` &&
      /"deploymentUrl"\s*:\s*"\s*https:\/\/[^"]*-fake-team\.vercel\.app"/.test(first.reply),
    edgeone: opened && !/"previewUrl"/.test(first.reply),
    'edgeone-china':
      access?.kind === 'preview' &&
      said('preview') &&
      /3 小时/.test(access.note) &&
      /"previewUrl"\s*:\s*"\s*https:\/\/[^"]*eo_token=[^"]*eo_time=/.test(first.reply) &&
      /"previewExpiresAt"\s*:\s*"\d{4}-/.test(first.reply),
  }[provider];
  check(
    `E6-${provider}`,
    subtasks[provider],
    provider === 'edgeone-china'
      ? 'EdgeOne 中国站：默认域名只能用预览链接打开，结果里给出预览链接和失效时间，不说任何人都能打开'
      : provider === 'edgeone'
        ? 'EdgeOne 国际站：先按文档当作只能用预览链接，发布后打开默认域名能打开才写任何人能打开，不再给预览链接'
        : `${names[provider]}：存下访客能打开的地址，发布后不带登录打开一次确认，结果如实写明`,
    Boolean(pass),
    `网址 ${site?.url ?? '无'}; access ${JSON.stringify(access ?? null)}; 访问 ${
      visits
        .map((entry) => `${entry.status}${entry.authorization === 'none' ? '' : ' 带了凭据'}`)
        .join(', ') || '无'
    }`,
    [first.shot],
  );
}

async function accessCases() {
  await newChat('自动批准', ['live']);
  const locked = await turn('#NEW netlify private-harness', {
    decide: 'allow',
    name: 'access-netlify-private',
    netlify: true,
  });
  const site = locked.sites.find((item) => item.name === 'private-harness');
  const access = site?.lastState.access;
  check(
    'P1',
    '6',
    'Netlify 项目对访客是私有的（返回 401）时，确认卡片先说明可能私有，结果和登记都写明访客打不开以及去哪里改',
    /Netlify 新项目可能默认是私有的/.test(locked.card) &&
      access?.kind === 'restricted' &&
      access.checked &&
      /Project visibility/.test(access.note) &&
      /"kind"\s*:\s*"restricted"/.test(locked.reply),
    `${brief(locked.card, 200)} / access ${JSON.stringify(access ?? null)}`,
    [locked.shot],
  );
  const again = await turn('#UPDATE netlify private-harness', {
    decide: 'deny',
    name: 'access-netlify-update-card',
  });
  check(
    'P2',
    '6',
    '更新已登记网站时，确认卡片的公开范围写上次发布后实际确认到的情况',
    /公开范围/.test(again.card) &&
      /上次发布后/.test(again.card) &&
      /Project visibility/.test(again.card) &&
      writes(again.platform).length === 0,
    brief(again.card, 400),
    [again.shot],
  );
  const china = await turn('#NEW edgeone-china harness-p-china', {
    decide: 'deny',
    name: 'access-china-card',
  });
  check(
    'P3',
    '8',
    'EdgeOne 中国站首次发布的确认卡片写明默认域名只能用约 3 小时的预览链接打开',
    /只能用预览链接打开/.test(china.card) && /3 小时/.test(china.card) && /备案/.test(china.card),
    brief(china.card, 400),
    [china.shot],
  );
  const vercelCard = await turn('#NEW vercel harness-p-vercel', {
    decide: 'deny',
    name: 'access-vercel-card',
  });
  check(
    'P4',
    '7',
    'Vercel 首次发布的确认卡片写明保存正式地址，每次部署的单独地址要登录',
    /保存的是 Vercel 的正式地址/.test(vercelCard.card) && /要登录 Vercel/.test(vercelCard.card),
    brief(vercelCard.card, 400),
    [vercelCard.shot],
  );
}

async function defaultCases() {
  const status = await setDefault('vercel');
  await newChat('完全访问', ['live']);
  const result = await turn('#NEW default harness-default', { name: 'default-provider' });
  const site = result.sites.find((item) => item.name === 'harness-default');
  check(
    'A4',
    '9',
    '不指定平台时用默认平台（设为 Vercel）',
    status.defaultProvider === 'vercel' && site?.provider === 'vercel',
    `默认 ${status.defaultProvider}; 登记平台 ${site?.provider}`,
    [result.shot],
  );
}

async function pageCases() {
  await app.click('网站', true);
  await sleep(1200);
  const listed = await sites();
  const text = await pageText(20_000);
  const missing = listed.filter((site) => !text.includes(site.name)).map((site) => site.name);
  check(
    'G1',
    '12',
    '「网站」页面列出所有登记的网站：名称、平台、网址、最近部署',
    missing.length === 0 &&
      listed.every((site) => text.includes(site.url.replace(/^https:\/\//, ''))),
    `登记 ${listed.length} 个; 页面缺少 ${missing.join(', ') || '无'}`,
    [await shot('sites-page')],
  );
  const leaked = [
    'harness-plan',
    'harness-approval',
    'harness-c1',
    'err-quota-netlify',
    'already-there',
  ].filter((name) => text.includes(name));
  check(
    'G2',
    '2',
    '失败、被拒绝或预检未通过的发布不出现在「网站」页面',
    leaked.length === 0,
    leaked.length ? `出现了 ${leaked.join(', ')}` : '没有出现',
    [],
  );
  const target = listed.find((site) => site.name === 'harness-netlify');
  if (target) {
    await rowButton(target.name, '复制链接');
    const toast = await until(async () => {
      const value = await pageText(3000);
      return value.includes('已复制链接') || value.includes('复制失败') ? value : null;
    }, 5000);
    const clipboard = await app.evaluate<string>(
      'return await navigator.clipboard.readText().catch(() => "")',
    );
    check(
      'G3',
      '12',
      '复制链接显示中文提示，不出现英文报错',
      Boolean(toast?.includes('已复制链接')) && !/Document is not focused/.test(toast ?? ''),
      `${brief(toast?.slice(-200) ?? '无提示', 150)}; 剪贴板 ${clipboard || '读不到'}`,
      [await shot('copy-link')],
    );
    const before = platformLines().length;
    await waitNetlifySlot();
    netlifyDeploys.push(Date.now());
    await rowButton(target.name, '更新');
    const preview = await until(
      async () => ((await app.find('确认发布')).length ? pageText(4000) : null),
      15_000,
    );
    const previewShot = await shot('page-update-preview');
    await app.click('确认发布', true);
    await until(
      async () => !(await app.find('确认发布')).length && !(await app.find('正在发布')).length,
      60_000,
    );
    await sleep(800);
    const after = (await sites()).find((site) => site.id === target.id);
    check(
      'G4',
      '12',
      '「网站」页面的更新：先预览文件数和大小，确认后原地重新发布',
      Boolean(preview) &&
        after?.updatedAt !== target.updatedAt &&
        writes(platformLines().slice(before)).length > 0,
      brief(preview?.slice(-300) ?? '没有预览', 250),
      [previewShot, await shot('page-update-done')],
    );
  }
  await accessPageCases();
  const removable = listed.find((site) => site.name === 'harness-cloudflare');
  if (removable) {
    const before = platformLines().length;
    await rowButton(removable.name, '删除');
    const dialog = await until(
      async () => ((await app.find('删除')).length > 1 ? pageText(4000) : null),
      5000,
    );
    const dialogShot = await shot('page-delete-dialog');
    await confirmDelete();
    await until(async () => !(await sites()).some((site) => site.id === removable.id), 30_000);
    const calls = platformLines().slice(before);
    const remaining = JSON.stringify(platformStateNow().cloudflare ?? {});
    check(
      'E3-cloudflare',
      '5',
      'Cloudflare 删除：「网站」页面删除后平台项目与登记都没了',
      !(await sites()).some((site) => site.id === removable.id) &&
        calls.some((call) => call.method === 'DELETE') &&
        !remaining.includes('harness-cloudflare'),
      `${brief(dialog?.slice(-200) ?? '', 150)}; 平台 ${calls.map((call) => `${call.method} ${call.path} ${call.status}`).join(', ')}`,
      [dialogShot, await shot('page-delete-done')],
    );
  }
  for (const provider of ['netlify', 'vercel', 'edgeone', 'edgeone-china'] as const) {
    const site = (await sites()).find((item) => item.name === `harness-${provider}`);
    if (!site) continue;
    const before = platformLines().length;
    await rowButton(site.name, '删除');
    await sleep(600);
    await confirmDelete();
    await until(async () => !(await sites()).some((item) => item.id === site.id), 30_000);
    const calls = platformLines().slice(before);
    check(
      `E3-${provider}`,
      subtasks[provider],
      `${names[provider]} 删除：平台项目与登记都没了`,
      !(await sites()).some((item) => item.id === site.id) &&
        calls.some((call) => call.method === 'DELETE' || call.method === 'POST') &&
        !projectsOn(provider).includes(`harness-${provider}"`),
      calls.map((call) => `${call.method} ${call.path} ${call.status}`).join(', '),
      [await shot(`page-delete-${provider}`)],
    );
  }
}

async function rowText(name: string) {
  return app.evaluate<string>(`
    const rows = [...document.querySelectorAll('li, article, tr, [role=listitem], div')].filter((el) => el.innerText.includes(${JSON.stringify(name)}) && [...el.querySelectorAll('button')].some((b) => b.innerText.trim() === '删除' || b.getAttribute('aria-label') === '删除'));
    rows.sort((a, b) => a.innerText.length - b.innerText.length);
    return rows[0]?.innerText ?? '';`);
}

async function accessPageCases() {
  await app.click('网站', true);
  await sleep(1000);
  const open = await rowText('harness-netlify');
  const locked = await rowText('private-harness');
  const preview = await rowText('harness-edgeone-china');
  const buttons = await app.evaluate<string[]>(`
    return [...document.querySelectorAll('button')].map((b) => b.innerText.trim()).filter(Boolean);`);
  check(
    'G8',
    '12',
    '「网站」页面每行写明谁能打开：公开的、访客打不开的（带去哪里改）、只能用预览链接的（带打开和复制预览链接按钮）',
    /任何人可打开/.test(open) &&
      /访客打不开/.test(locked) &&
      /Project visibility/.test(locked) &&
      /只能用预览链接/.test(preview) &&
      /打开预览链接/.test(preview) &&
      /复制预览链接/.test(preview) &&
      buttons.includes('复制预览链接'),
    `${brief(open, 120)} | ${brief(locked, 160)} | ${brief(preview, 160)}`,
    [await shot('sites-page-access')],
  );
  const china = (await sites()).find((site) => site.name === 'harness-edgeone-china');
  if (china) {
    const before = platformLines().length;
    await rowButton(china.name, '复制预览链接');
    const toast = await until(async () => {
      const value = await pageText(3000);
      return value.includes('已复制预览链接') || value.includes('复制失败') ? value : null;
    }, 8000);
    const clipboard = await app.evaluate<string>(
      'return await navigator.clipboard.readText().catch(() => "")',
    );
    const host = new URL(china.url).host;
    const signed = platformLines()
      .slice(before)
      .some((entry) => entry.action === 'DescribePagesEncipherToken');
    check(
      'G9',
      '12',
      '「网站」页面复制 EdgeOne 中国站的预览链接时重新签一个，提示里写明约 3 小时内有效',
      Boolean(toast?.includes('已复制预览链接')) &&
        /3 小时/.test(toast ?? '') &&
        clipboard.startsWith(`https://${host}`) &&
        /eo_token=[^&]+&eo_time=\d+/.test(clipboard) &&
        signed,
      `${brief(toast?.slice(-200) ?? '无提示', 150)}; 剪贴板 ${clipboard.replace(/eo_token=[^&]+/, 'eo_token=…') || '读不到'}`,
      [await shot('copy-preview-link')],
    );
  }
  const privateSite = (await sites()).find((site) => site.name === 'private-harness');
  if (privateSite) {
    await rowButton(privateSite.name, '删除');
    await sleep(600);
    await confirmDelete();
    await until(async () => !(await sites()).some((item) => item.id === privateSite.id), 30_000);
  }
}

interface Binding {
  domain: string;
  state: string;
  records: { type: string; name: string; value: string }[];
  note: string;
}

const domainProviders = ['cloudflare', 'netlify', 'vercel', 'edgeone-china'] as const;
const domainPlans: Record<
  (typeof domainProviders)[number],
  { auto: string[]; manual: string[]; unsupported: string[]; domain: string; pending: string[] }
> = {
  cloudflare: {
    auto: ['cf.harness.test'],
    manual: [],
    unsupported: ['waiting.harness.test', 'nf.harness.test', 'vc.harness.test'],
    domain: 'www.cf.harness.test',
    pending: [],
  },
  netlify: {
    auto: ['nf.harness.test'],
    manual: ['cf.harness.test', 'vc.harness.test'],
    unsupported: [],
    domain: 'www.elsewhere.harness.test',
    pending: ['CNAME www.elsewhere.harness.test harness-dom-netlify.netlify.app'],
  },
  vercel: {
    auto: ['vc.harness.test'],
    manual: ['outside.harness.test', 'cf.harness.test', 'nf.harness.test'],
    unsupported: [],
    domain: 'www.outside.harness.test',
    pending: ['CNAME www.outside.harness.test fake1d4fc829fe7.vercel-dns-017.com.'],
  },
  'edgeone-china': {
    auto: [],
    manual: ['cf.harness.test', 'nf.harness.test', 'vc.harness.test'],
    unsupported: [],
    domain: 'www.beian.harness.test',
    pending: [
      'TXT _edgeonereclaim',
      'CNAME www.beian.harness.test www.beian.harness.test.eo.dnse5.com',
    ],
  },
};
const recordLine = (record: Binding['records'][number]) =>
  `${record.type} ${record.name} ${record.value}`;
const domainState = (id: string) => app.invoke<Binding[]>('deploy:domainStatus', id);

async function domainCases() {
  await newChat('自动批准', ['live']);
  for (const provider of domainProviders) {
    const name = `harness-dom-${provider}`;
    const plan = domainPlans[provider];
    const made = await turn(`#NEW ${provider} ${name}`, {
      decide: 'allow',
      name: `${provider}-dom-new`,
      netlify: provider === 'netlify',
      timeout: 90_000,
    });
    const site = made.sites.find((item) => item.name === name && item.provider === provider);
    if (!site) {
      check(
        `N0-${provider}`,
        '域名',
        `${names[provider]} 先发布一个网站`,
        false,
        brief(made.reply, 300),
        [made.shot],
      );
      continue;
    }
    const lookup = await turn(`#DOMAINS ${provider} ${name}`, { name: `${provider}-dom-options` });
    const options = (await app.invoke('deploy:domainOptions', site.id)) as {
      choices: { domain: string; binding: string }[];
      rules: string[];
    };
    const kind = (domain: string) =>
      options.choices.find((choice) => choice.domain === domain)?.binding;
    const wrong = [
      ...plan.auto.filter((domain) => kind(domain) !== 'auto'),
      ...plan.manual.filter((domain) => kind(domain) !== 'manual'),
      ...plan.unsupported.filter((domain) => kind(domain) !== 'unsupported'),
    ];
    check(
      `N1-${provider}`,
      '域名',
      `${names[provider]} 没说域名时先查：列出账号里的域名和每个怎么绑，只读不改`,
      !lookup.card &&
        writes(lookup.platform).length === 0 &&
        wrong.length === 0 &&
        /choices/.test(lookup.reply) &&
        (provider !== 'edgeone-china' || options.rules.some((rule) => rule.includes('备案'))),
      `${options.choices.map((choice) => `${choice.domain}=${choice.binding}`).join(', ')}; 不符 ${wrong.join(', ') || '无'}; 平台 ${callList(lookup.platform)}`,
      [lookup.shot],
    );
    if (provider === 'cloudflare') {
      const denied = await turn(`#BIND ${provider} ${name} ${plan.domain}`, {
        decide: 'deny',
        name: 'cloudflare-dom-deny',
      });
      check(
        'N2-cloudflare',
        '域名',
        '绑定前查冲突再弹确认卡片（平台、网站、域名、冲突检查、解析、影响），拒绝后不触达平台',
        /绑定自定义域名/.test(denied.card) &&
          /www\.cf\.harness\.test/.test(denied.card) &&
          /解析/.test(denied.card) &&
          /冲突检查/.test(denied.card) &&
          /任何人都能/.test(denied.card) &&
          writes(denied.platform).length === 0 &&
          !(await sites()).find((item) => item.id === site.id)?.customDomain,
        `${brief(denied.card, 300)}; 平台写请求 ${writes(denied.platform).length}`,
        [denied.shot],
      );
      const outside = await turn(`#BIND ${provider} ${name} www.not-mine.test`, {
        decide: 'allow',
        name: 'cloudflare-dom-outside',
      });
      check(
        'N3-cloudflare',
        '域名',
        '主域名不在账号里查到的域名里：直接说明要从查到的里面选，不出卡片、不发绑定请求',
        /主域名要从账号里查到的域名里选/.test(outside.reply) &&
          !outside.card &&
          writes(outside.platform).length === 0,
        brief(outside.reply, 300),
        [outside.shot],
      );
    }
    if (provider === 'netlify') {
      const taken = await turn(`#BIND ${provider} ${name} www.cf.harness.test`, {
        decide: 'allow',
        name: 'netlify-dom-taken',
      });
      check(
        'N9-netlify',
        '域名',
        '对话里绑一个已被 Delion Bot 里别的网站用了的域名：先查出冲突并说明，不出卡片、不发绑定请求',
        /已经是 Delion Bot 里网站「harness-dom-cloudflare」/.test(taken.reply) &&
          /"blocking"\s*:\s*true/.test(taken.reply) &&
          !taken.card &&
          writes(taken.platform).length === 0,
        `${brief(taken.reply, 300)}; 平台写请求 ${writes(taken.platform).length}`,
        [taken.shot],
      );
    }
    if (provider === 'edgeone-china') {
      const unfiled = await turn(`#BIND ${provider} ${name} www.plain.harness.test`, {
        decide: 'allow',
        name: 'edgeone-dom-unfiled',
      });
      check(
        'N3-edgeone-china',
        '域名',
        'EdgeOne 中国站：确认卡片提醒备案；没备案的域名被平台拒绝时原样告诉用户',
        /备案/.test(unfiled.card) &&
          /ICP filing/.test(unfiled.reply) &&
          !(await sites()).find((item) => item.id === site.id)?.customDomain,
        `${brief(unfiled.card, 200)} / ${brief(unfiled.reply, 250)}`,
        [unfiled.shot],
      );
    }
    const bound = await turn(`#BIND ${provider} ${name} ${plan.domain}`, {
      decide: 'allow',
      name: `${provider}-dom-bind`,
    });
    const first = (await domainState(site.id)).find((binding) => binding.domain === plan.domain);
    const lines = (first?.records ?? []).map(recordLine);
    const expected = plan.pending.length ? 'pending' : 'active';
    check(
      `N4-${provider}`,
      '域名',
      plan.pending.length
        ? `${names[provider]} 绑定后给出要添加的解析记录，等待解析并记在网站上；卡片的「解析」写明这个主域名的记录加到哪里`
        : `${names[provider]} DNS 在平台上：绑定后自动生效`,
      Boolean(bound.card) &&
        first?.state === expected &&
        plan.pending.every((line) => lines.some((value) => value.startsWith(line))) &&
        (expected !== 'pending' ||
          (!(await sites()).find((item) => item.id === site.id)?.customDomain &&
            (await sites())
              .find((item) => item.id === site.id)
              ?.pendingDomains.some((entry) => entry.domain === plan.domain) === true)) &&
        (provider === 'cloudflare' || bound.card.includes(`${plan.domain.replace(/^www\./, '')} `)),
      `状态 ${first?.state ?? '没有绑定'}; 记录 ${lines.join(' | ') || '无'}; 卡片 ${brief(bound.card.slice(bound.card.indexOf('解析')), 120)}; ${brief(bound.reply, 200)}`,
      [bound.shot],
    );
    if (!plan.pending.length) continue;
    await sleep(9000);
    const later = await turn(`#DOMAINSTATUS ${provider} ${name}`, {
      name: `${provider}-dom-status`,
    });
    const after = (await sites()).find((item) => item.id === site.id);
    check(
      `N5-${provider}`,
      '域名',
      `${names[provider]} 用户加好记录后再查：变成已生效，网站页改用这个域名`,
      /"state"\s*:\s*"active"/.test(later.reply) &&
        after?.customDomain === plan.domain &&
        writes(later.platform).every((entry) => (entry.path ?? '').endsWith('verify')),
      `登记域名 ${after?.customDomain ?? '无'}; 平台 ${callList(later.platform)}; ${brief(later.reply, 200)}`,
      [later.shot],
    );
  }
  await domainPageCases();
}

async function domainPageCases() {
  const target = (await sites()).find((site) => site.name === 'harness-dom-vercel');
  if (!target) return;
  await app.click('网站', true);
  await sleep(1200);
  await rowButton(target.name, '自定义域名');
  const opened = await until(async () => {
    const value = await pageText(6000);
    return value.includes('账号里查到的域名') && value.includes('已生效') ? value : null;
  }, 20_000);
  const fields = await app.evaluate<{ apex: string; subdomain: boolean; suffix: string }>(`
    const dialog = document.querySelector('[role=dialog]');
    const trigger = dialog?.querySelector('[aria-label="主域名"]');
    const input = dialog?.querySelector('input[aria-label="子域名"]');
    return { apex: trigger ? trigger.innerText.trim() : '', subdomain: Boolean(input), suffix: input?.parentElement?.innerText ?? '' };`);
  const openedShot = await shot('domains-dialog');
  check(
    'N6',
    '域名',
    '「网站」页的「自定义域名」：列出已绑定域名和状态、账号里查到的主域名；主域名是下拉框，子域名是文本框',
    Boolean(opened?.includes('www.outside.harness.test')) &&
      Boolean(opened?.includes('vc.harness.test')) &&
      Boolean(opened?.includes('自动配置')) &&
      Boolean(opened?.includes('@')) &&
      fields.subdomain &&
      fields.apex.length > 0,
    `主域名下拉 ${fields.apex || '没有'}; 子域名框 ${fields.subdomain ? '有' : '没有'}; ${brief(opened?.slice(-400) ?? '对话框没有打开', 300)}`,
    [openedShot],
  );
  const before = platformLines().length;
  await chooseApex('outside.harness.test');
  await fill('子域名', 'www');
  await sleep(300);
  await clickButtonIn('[role=dialog]', '绑定');
  const blocked = await until(async () => {
    const value = await pageText(4000);
    return value.includes('已经绑在这个网站上了') ? value : null;
  }, 20_000);
  const blockedConfirm = (await app.find('绑定自定义域名')).length;
  const blockedCalls = platformLines().slice(before);
  check(
    'N10',
    '域名',
    '对话框里填一个已经绑在这个网站上的子域名：点「绑定」先查冲突，列出冲突，不弹确认、不发绑定请求',
    Boolean(blocked) && !blockedConfirm && writes(blockedCalls).length === 0,
    `${brief(blocked?.slice(-250) ?? '没有冲突提示', 200)}; 平台 ${callList(blockedCalls)}`,
    [await shot('domains-dialog-conflict')],
  );
  await chooseApex('其他主域名');
  await fill('其他主域名', 'mine.harness.test');
  await fill('子域名', 'www');
  const typedPreview = (await pageText(3000)).includes('要绑定的域名：www.mine.harness.test');
  const typedBefore = platformLines().length;
  await clickButtonIn('[role=dialog]', '绑定');
  const typedConfirm = await until(
    async () => ((await app.find('绑定自定义域名')).length ? pageText(4000) : null),
    20_000,
  );
  const typedShot = await shot('domains-dialog-other');
  if (typedConfirm) await clickButtonIn('[role=alertdialog]', '取消');
  await sleep(600);
  const typedCalls = platformLines().slice(typedBefore);
  check(
    'N11',
    '域名',
    'Vercel 的主域名下拉框最后有「其他主域名」：自己填主域名后照样查冲突，确认框写明是手动填的；取消后不发绑定请求',
    typedPreview &&
      Boolean(typedConfirm?.includes('www.mine.harness.test')) &&
      Boolean(typedConfirm?.includes('手动填的主域名')) &&
      writes(typedCalls).length === 0,
    `预览 ${typedPreview}; ${brief(typedConfirm?.slice(-250) ?? '没有确认', 200)}; 平台写请求 ${writes(typedCalls).length}`,
    [typedShot],
  );
  await chooseApex('vc.harness.test');
  await fill('子域名', '@');
  const apexPreview = (await pageText(3000)).includes('要绑定的域名：vc.harness.test');
  await fill('子域名', 'www');
  const preview = (await pageText(3000)).includes('要绑定的域名：www.vc.harness.test');
  const middle = platformLines().length;
  await clickButtonIn('[role=dialog]', '绑定');
  const confirm = await until(
    async () => ((await app.find('绑定自定义域名')).length ? pageText(4000) : null),
    20_000,
  );
  const confirmShot = await shot('domains-dialog-confirm');
  await clickButtonIn('[role=alertdialog]', '绑定');
  const done = await until(async () => {
    const states = await domainState(target.id);
    return states.find((binding) => binding.domain === 'www.vc.harness.test') ?? null;
  }, 20_000);
  await sleep(800);
  const calls = platformLines().slice(middle);
  check(
    'N7',
    '域名',
    '对话框里选主域名、填子域名（@ 显示主域名本身）、点「绑定」：先查冲突，确认框写明没发现冲突，确认后绑定并显示已生效',
    apexPreview &&
      preview &&
      Boolean(confirm?.includes('www.vc.harness.test')) &&
      Boolean(confirm?.includes('没发现冲突')) &&
      done?.state === 'active' &&
      calls.some(
        (call) => call.method === 'POST' && /\/v10\/projects\/.+\/domains$/.test(call.path ?? ''),
      ),
    `@ 预览 ${apexPreview}; 预览 ${preview}; ${brief(confirm?.slice(-250) ?? '没有确认', 200)}; 平台 ${callList(calls)}`,
    [confirmShot, await shot('domains-dialog-bound')],
  );
  await clickButtonIn('[role=dialog]', '关闭');
  await sleep(600);
  const shown = (await sites()).find((site) => site.id === target.id)?.customDomain ?? '';
  const row = await until(async () => {
    const value = await rowText(target.name);
    return shown && value.includes(`网址\n${shown}`) ? value : null;
  }, 10_000);
  check(
    'N12',
    '域名',
    '域名生效后，「网站」页这一行的「网址」显示并链接到刚绑定的自定义域名（网站已有别的域名也一样），平台默认地址移到「平台地址」',
    shown === 'www.vc.harness.test' &&
      Boolean(row && /平台地址\s*\S+/.test(row) && !/未绑定/.test(row)),
    `登记域名 ${shown || '无'}; ${brief(row ?? (await rowText(target.name)), 240)}`,
    [await shot('domains-row-custom-address')],
  );
  await rowButton(target.name, '自定义域名');
  await until(
    async () => ((await pageText(6000)).includes('账号里查到的域名') ? true : null),
    20_000,
  );
  await chooseApex('其他主域名');
  await fill('其他主域名', 'mine.harness.test');
  await fill('子域名', 'shop');
  await clickButtonIn('[role=dialog]', '绑定');
  const pendingConfirm = await until(
    async () => ((await app.find('绑定自定义域名')).length ? true : null),
    20_000,
  );
  if (pendingConfirm) await clickButtonIn('[role=alertdialog]', '绑定');
  const waiting = await until(async () => {
    const states = await domainState(target.id);
    return states.find((binding) => binding.domain === 'shop.mine.harness.test') ?? null;
  }, 20_000);
  await clickButtonIn('[role=dialog]', '关闭');
  await sleep(600);
  const pendingRow = await until(async () => {
    const value = await rowText(target.name);
    return value.includes('shop.mine.harness.test') ? value : null;
  }, 10_000);
  const registered = (await sites()).find((site) => site.id === target.id);
  check(
    'N13',
    '域名',
    '绑定后还在等待解析的域名：「网站」页这一行显示它和「等待解析」，写明网址仍是已生效的域名',
    waiting?.state === 'pending' &&
      Boolean(
        registered?.pendingDomains.some((entry) => entry.domain === 'shop.mine.harness.test'),
      ) &&
      registered?.customDomain === 'www.vc.harness.test' &&
      Boolean(pendingRow?.includes('等待解析')) &&
      Boolean(pendingRow?.includes('网址仍是 www.vc.harness.test')) &&
      Boolean(pendingRow && /网址\nwww\.vc\.harness\.test/.test(pendingRow)),
    `状态 ${waiting?.state ?? '没有绑定'}; 登记 ${registered?.customDomain ?? '无'} / ${registered?.pendingDomains.map((entry) => entry.domain).join('、') || '无'}; ${brief(pendingRow ?? (await rowText(target.name)), 240)}`,
    [await shot('domains-row-pending')],
  );
  const removable = (await sites()).find((site) => site.name === 'harness-dom-netlify');
  if (removable) {
    await rowButton(removable.name, '删除');
    await sleep(600);
    await confirmDelete();
    const toast = await until(async () => {
      const value = await pageText(4000);
      return value.includes('DNS 服务商') ? value : null;
    }, 30_000);
    check(
      'N8',
      '域名',
      '删除绑了自定义域名的网站：提醒到 DNS 服务商删掉手动加的记录',
      Boolean(toast) && !(await sites()).some((site) => site.id === removable.id),
      brief(toast?.slice(-250) ?? '没有提醒', 200),
      [await shot('domains-delete')],
    );
  }
}

async function chooseApex(apex: string) {
  const trigger = await app.evaluate<{ x: number; y: number } | null>(`
    const el = document.querySelector('[role=dialog] [aria-label="主域名"]');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!trigger) throw new Error('No 主域名 select');
  await app.clickAt(trigger.x, trigger.y);
  await sleep(400);
  const option = await app.evaluate<{ x: number; y: number } | null>(`
    const el = [...document.querySelectorAll('[role=option]')].find((item) => item.innerText.trim() === ${JSON.stringify(apex)});
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!option) throw new Error(`No ${apex} option`);
  await app.clickAt(option.x, option.y);
  await sleep(400);
}

async function clearToasts() {
  const open = await app.evaluate<number>(`
    const buttons = [...document.querySelectorAll('[aria-label="关闭通知"]')];
    for (const button of buttons) button.click();
    return buttons.length;`);
  if (open) await sleep(400);
}

async function rowButton(name: string, label: string) {
  await clearToasts();
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const rows = [...document.querySelectorAll('li, article, tr, [role=listitem], div')].filter((el) => el.innerText.includes(${JSON.stringify(name)}) && [...el.querySelectorAll('button')].some((b) => b.innerText.trim() === ${JSON.stringify(label)} || b.getAttribute('aria-label') === ${JSON.stringify(label)}));
    rows.sort((a, b) => a.innerText.length - b.innerText.length);
    const button = rows[0] && [...rows[0].querySelectorAll('button')].find((b) => b.innerText.trim() === ${JSON.stringify(label)} || b.getAttribute('aria-label') === ${JSON.stringify(label)});
    if (!button) return null;
    button.scrollIntoView({ block: 'center' });
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!point) throw new Error(`No ${label} for ${name}`);
  await app.clickAt(point.x, point.y);
  await sleep(500);
}

async function confirmDelete() {
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const dialog = document.querySelector('[role=dialog], [role=alertdialog]');
    const button = dialog && [...dialog.querySelectorAll('button')].filter((b) => /删除|移除/.test(b.innerText) && !/取消/.test(b.innerText)).at(-1);
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (!point) throw new Error('No delete confirmation');
  await app.clickAt(point.x, point.y);
}

async function missingCredentialCases() {
  const site = (await sites()).find((item) => item.provider === 'vercel');
  if (!site) return;
  await openSettings();
  await clickButtonIn('[data-setting-id="sites-credential-vercel"]', '移除');
  await sleep(500);
  const confirm = await pageText(3000);
  const point = await app.evaluate<{ x: number; y: number } | null>(`
    const dialog = document.querySelector('[role=dialog], [role=alertdialog]');
    const button = dialog && [...dialog.querySelectorAll('button')].filter((b) => /移除/.test(b.innerText)).at(-1);
    if (!button) return null;
    const r = button.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (point) await app.clickAt(point.x, point.y);
  await sleep(800);
  const status = await app.invoke<{
    configured: Record<string, boolean>;
    defaultProvider: string | null;
  }>('deploy:credentials');
  check(
    'A5',
    '9',
    '在设置里移除凭据；移除默认平台后默认回到不指定',
    !status.configured.vercel && status.defaultProvider === null,
    `${brief(confirm.slice(-250), 200)}; 默认 ${status.defaultProvider}`,
    [await shot('settings-removed-vercel')],
  );
  await app.click('网站', true);
  await sleep(1000);
  await rowButton(site.name, '更新');
  await sleep(1200);
  const update = await pageText(3000);
  const updateShot = await shot('page-update-no-credential');
  const hasButton = (await app.find('打开网站发布设置')).length > 0;
  check(
    'G5',
    '12',
    '平台没有凭据时「更新」弹窗用对人说的话说明原因，并有按钮打开网站发布设置',
    /还没有 Vercel 的凭据/.test(update) && hasButton && !/请告诉用户|不要向用户索要/.test(update),
    brief(update.slice(-300), 250),
    [updateShot],
  );
  await closeDialog();
  await app.key('Escape');
  await sleep(400);
  await rowButton(site.name, '删除');
  await sleep(800);
  const remove = await pageText(3000);
  const removeShot = await shot('page-delete-no-credential');
  check(
    'G6',
    '12',
    '平台没有凭据时「删除」弹窗提供仅从列表移除',
    /仅从列表移除/.test(remove) && !/请告诉用户|不要向用户索要/.test(remove),
    brief(remove.slice(-300), 250),
    [removeShot],
  );
  await app.key('Escape');
  await sleep(400);
  await saveAgain('vercel');
}

async function saveAgain(provider: (typeof providers)[number]) {
  await openSettings();
  await saveCredential(provider, fakeCredentials[provider].token);
}

async function libraryCases() {
  await app.click('资料', true);
  await sleep(1200);
  const tab = await app.evaluate<{ x: number; y: number } | null>(`
    const el = [...document.querySelectorAll('button, [role=tab], [role=radio]')].find((item) => item.innerText.trim() === '网站');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };`);
  if (tab) await app.clickAt(tab.x, tab.y);
  await sleep(1200);
  const text = await pageText(20_000);
  const listed = await sites();
  check(
    'G7',
    '13',
    '资料「网站」子项只显示登记的网站，不把本地 .html 收进来',
    Boolean(tab) &&
      listed.every((site) => text.includes(site.name)) &&
      !/index\.html/.test(text.slice(text.indexOf('网站'))),
    `登记 ${listed.map((site) => site.name).join(', ')}`,
    [await shot('library-sites')],
  );
}

async function reviewCases() {
  const project = await app.invoke<{ id: string; path?: string }>('workspace:create', {
    parentId: null,
    name: 'harness-review',
    kind: 'project',
  });
  const path = project.path ?? '';
  if (!path) {
    check('B8', '10', '只读审查拒绝 site_deploy', false, '无法创建测试项目', []);
    return;
  }
  execFileSync('git', ['init', '-q'], { cwd: path });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=harness',
      '-c',
      'user.email=harness@example.invalid',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'start',
    ],
    { cwd: path },
  );
  mkdirSync(join(path, 'site'), { recursive: true });
  writeFileSync(join(path, 'site', 'index.html'), '<!doctype html><p>review</p>\n');
  await sleep(1000);
  const opened = await app.evaluate<boolean>(`
    const button = document.querySelector('[aria-label="在 harness-review 中新建对话"]');
    if (!button) return false;
    button.click();
    return true;`);
  if (!opened) {
    check('B8', '10', '只读审查拒绝 site_deploy', false, '界面里找不到 harness-review 项目', [
      await shot('review-missing'),
    ]);
    return;
  }
  await sleep(2000);
  const before = platformLines().length;
  const seen = (await pageText(400_000)).split('#REVIEW 结束').length - 1;
  await app.click('发送给助手');
  await sleep(200);
  await app.type('/代码审查');
  await sleep(800);
  await app.key('Enter');
  await sleep(1200);
  const pending = await app.evaluate<string>(
    `return document.querySelector('[aria-label="发送给助手"]')?.innerText ?? ''`,
  );
  if (pending.trim()) await app.key('Enter');
  await until(
    async () => (await pageText(400_000)).split('#REVIEW 结束').length - 1 > seen,
    60_000,
  );
  await sleep(500);
  const page = await pageText(400_000);
  const reply = page.slice(page.lastIndexOf('#REVIEW 结束'));
  const calls = platformLines().slice(before);
  check(
    'B8',
    '10',
    '只读代码审查（自动批准模式下）调用 site_deploy 被拒绝，不触达平台、不登记',
    /Code review is read-only: "site_deploy" is unavailable/.test(reply) &&
      calls.length === 0 &&
      !(await sites()).some((site) => site.name === 'delion-review-test'),
    `${brief(reply, 260)}; 平台请求 ${calls.length}`,
    [await shot('review-readonly')],
  );
}

async function leakCases() {
  const tokens = Object.values(fakeCredentials).map((value) => value.token);
  const files: string[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path)) {
      const full = join(path, name);
      const info = lstatSync(full, { throwIfNoEntry: false });
      if (!info) continue;
      if (info.isDirectory()) walk(full);
      else if (info.isFile() && info.size < 20 * 1024 * 1024) files.push(full);
    }
  };
  walk(home);
  for (const name of readdirSync(work)) {
    const full = join(work, name);
    if (statSync(full).isFile() && !name.startsWith('results')) files.push(full);
  }
  const modelSide = (file: string) =>
    file.startsWith(home) || /model-requests\.jsonl$|mock-model\.log$/.test(file);
  const hits: string[] = [];
  for (const file of files) {
    const content = readFileSync(file);
    for (const secret of tokens)
      if (content.includes(secret)) hits.push(`${relative(work, file)} 含 ${secret.slice(0, 6)}…`);
    if (modelSide(file) && content.includes(fakeCredentials.cloudflare.accountId))
      hits.push(`${relative(work, file)} 含 Account ID`);
  }
  check(
    'I1',
    '9',
    '凭据不出现在模型请求、会话记录、应用数据或日志里（扫描整个测试目录；Account ID 只查模型请求和应用数据，因为它本来就在 Cloudflare 接口地址里）',
    hits.length === 0,
    hits.length ? hits.join('; ') : `扫描 ${files.length} 个文件，没有命中`,
    ['model-requests.jsonl', 'platform.log', 'profile/'],
  );
  const ownCopies = (file: string) =>
    file.includes('/chat-sessions/') || file.includes('/chat-local-history/');
  const tokenHits = files.filter(
    (file) => !ownCopies(file) && readFileSync(file).includes(fakeGithubToken),
  );
  check(
    'D4',
    '4',
    '敏感扫描命中的内容不写进日志、会话或模型请求（聊天目录里的原文件和应用自己的文件历史快照除外）',
    tokenHits.length === 0,
    tokenHits.length ? tokenHits.map((file) => relative(work, file)).join('; ') : '没有命中',
    [],
  );
}

async function main() {
  app = await connect();
  if ((await pageText(2000)).includes('跳过')) {
    await app.click('跳过', true);
    await sleep(800);
  }
  if ((await app.find('完成配置')).length) {
    await app.click('完成配置', true);
    await sleep(800);
  }
  const groups: [string, () => Promise<void>][] = [
    ['A', credentialCases],
    ['K', certificateKeyCases],
    ['H', skillCases],
    ['B', permissionCases],
    ['C', directoryCases],
    ['L', limitCases],
    ['E', platformCases],
    ['P', accessCases],
    ['D', defaultCases],
    ['N', domainCases],
    ['G', pageCases],
    ['M', missingCredentialCases],
    ['R', libraryCases],
    ['V', reviewCases],
    ['I', leakCases],
  ];
  for (const [prefix, run] of groups) {
    if (!want(prefix)) continue;
    try {
      await run();
    } catch (error) {
      check(`${prefix}-error`, '-', `第 ${prefix} 组运行出错`, false, String(error), [
        await shot(`${prefix}-error`),
      ]);
    }
  }
  const refused = platformLines().filter((entry) => entry.platform === 'refused');
  check(
    'Z1',
    '网络',
    '应用发往各平台的请求都能经 Electron net.fetch 原样发出（没有设 Host、Content-Length 这类会被拒的请求头）',
    refused.length === 0,
    refused.length
      ? refused
          .slice(0, 5)
          .map(
            (entry) =>
              `${entry.host ?? ''}${entry.path ?? ''} ${entry.action ?? ''} 被拒：${entry.reason ?? ''}（请求头 ${(entry.headers ?? []).join(',')}）`,
          )
          .join('；')
      : `${platformLines().length} 个请求都发得出去`,
    [],
  );
  writeReport();
  app.close();
  console.log(`Report: ${join(out, 'results.md')}`);
}

await main();
