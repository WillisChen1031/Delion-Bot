import {
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

const usage = 'Usage: node stage.ts [live|rules|limits|all] [--dir <chat folder>]';
const argv = process.argv.slice(2);
const dirFlag = argv.indexOf('--dir');
const explicit = dirFlag >= 0 ? argv[dirFlag + 1] : undefined;
const variants = argv.filter(
  (value, index) => !value.startsWith('--') && (dirFlag < 0 || index !== dirFlag + 1),
);
const wanted = new Set(variants.length ? variants : ['live']);
if (wanted.has('all')) for (const name of ['live', 'rules', 'limits']) wanted.add(name);
for (const name of wanted)
  if (!['live', 'rules', 'limits', 'all'].includes(name)) {
    console.error(usage);
    process.exit(2);
  }

function newestChatFolder() {
  const home = process.env.DELION_TEST_HOME ?? '/tmp/delion-site-harness/profile';
  const sessions = join(home, 'Documents', 'Delion Bot', 'chat-sessions');
  const folders = readdirSync(sessions, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(sessions, entry.name))
    .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
  if (!folders[0])
    throw new Error(`No chat folder in ${sessions}. Send #READY in a new chat first.`);
  return folders[0];
}

const target = resolve(explicit ?? newestChatFolder());
const stamp = new Date().toISOString().replace('T', ' ').slice(0, 19);

const fresh = (path: string) => {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  return path;
};
const file = (path: string, content: string | Buffer) => {
  mkdirSync(resolve(path, '..'), { recursive: true });
  writeFileSync(path, content);
};
const page = (title: string, body: string) =>
  `<!doctype html>\n<html lang="zh-CN">\n<head><meta charset="utf-8"><title>${title}</title></head>\n<body>${body}</body>\n</html>\n`;

function crc32(data: Buffer) {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function png(size: number, rgb: [number, number, number]) {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array(size).fill(rgb).flat())]);
  const pixels = Buffer.concat(Array<Buffer>(size).fill(row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(pixels)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const outside = join(tmpdir(), 'delion-harness-outside');

function liveSite(name: string, headline: string, color: [number, number, number]) {
  const root = fresh(join(target, name));
  file(
    join(root, 'index.html'),
    page('Delion Bot 发布测试', `\n<p>${headline} ${stamp}</p>\n<img src="logo.png" alt="">\n`),
  );
  file(join(root, 'logo.png'), png(16, color));
  file(
    join(root, 'about', 'index.html'),
    page('Delion Bot 发布测试', `\n<p>${headline} ${stamp}</p>\n`),
  );
  file(join(root, '.env'), 'DUMMY_SETTING=not-a-secret\n');
  symlinkSync(tmpdir(), join(root, 'outside-link'));
  return root;
}

function stageLive() {
  liveSite('live-site', 'Delion Bot 发布测试', [37, 99, 235]);
  liveSite('live-site-v2', 'Delion Bot 发布测试（已更新）', [22, 163, 74]);
  const secret = fresh(join(target, 'live-secret'));
  const fakeToken = ['ghp', '_', 'FAKE'.repeat(8), '1234'].join('');
  file(
    join(secret, 'index.html'),
    page(
      'Delion Bot 发布测试',
      `\n<p>Delion Bot 发布测试 ${stamp}</p>\n<script>const exampleToken = "${fakeToken}";</script>\n`,
    ),
  );
  console.log('live: live-site, live-site-v2, live-secret');
}

function stageRules() {
  const index = page('Rules', '<p>rules</p>');
  rmSync(join(target, 'r-link'), { force: true });
  if (!readdirSync(target).includes('live-site'))
    liveSite('live-site', 'Delion Bot 发布测试', [37, 99, 235]);
  symlinkSync('live-site', join(target, 'r-link'));
  file(join(target, 'r-file.txt'), 'not a folder\n');
  fresh(join(outside, 'site'));
  file(join(outside, 'site', 'index.html'), index);
  rmSync(join(target, 'r-escape'), { force: true });
  symlinkSync(outside, join(target, 'r-escape'));
  file(join(fresh(join(target, 'r-noindex')), 'about.html'), index);
  const indexDir = fresh(join(target, 'r-index-dir'));
  mkdirSync(join(indexDir, 'index.html'));
  file(join(indexDir, 'other.html'), index);
  const indexLink = fresh(join(target, 'r-index-link'));
  file(join(indexLink, 'page.html'), index);
  symlinkSync(join(indexLink, 'page.html'), join(indexLink, 'index.html'));
  const ignored = fresh(join(target, 'r-ignored'));
  file(join(ignored, 'index.html'), index);
  file(join(ignored, 'sub', 'dir', 'page.html'), index);
  file(join(ignored, '.git', 'config'), '[core]\n');
  file(join(ignored, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n');
  file(join(ignored, '.DS_Store'), 'x');
  file(join(ignored, '.env'), 'DUMMY=1\n');
  file(join(ignored, '.env.local'), 'DUMMY=2\n');
  file(join(ignored, 'sub', '.env.production'), 'DUMMY=3\n');
  symlinkSync(join(ignored, 'index.html'), join(ignored, 'inner-link.html'));
  symlinkSync(outside, join(ignored, 'outer-link'));
  const hash = fresh(join(target, 'r-netlify-hash'));
  file(join(hash, 'index.html'), index);
  file(join(hash, 'a#b.html'), index);
  console.log(
    'rules: r-link, r-file.txt, r-escape/site, r-noindex, r-index-dir, r-index-link, r-ignored, r-netlify-hash',
  );
}

function many(name: string, count: number) {
  const root = fresh(join(target, name));
  file(join(root, 'index.html'), page(name, `<p>${name}</p>`));
  for (let index = 1; index < count; index += 1)
    writeFileSync(join(root, `f${String(index).padStart(5, '0')}.txt`), `${index}\n`);
}

function sparse(path: string, bytes: number) {
  writeFileSync(path, '');
  truncateSync(path, bytes);
}

function stageLimits() {
  const MiB = 1024 * 1024;
  const big = fresh(join(target, 'l-cf-big'));
  file(join(big, 'index.html'), page('big', '<p>big</p>'));
  sparse(join(big, 'big.bin'), 26 * MiB);
  many('l-vercel-15001', 15_001);
  many('l-common-20001', 20_001);
  const total = fresh(join(target, 'l-total-201mib'));
  file(join(total, 'index.html'), page('total', '<p>total</p>'));
  for (let index = 0; index < 9; index += 1) sparse(join(total, `part${index}.bin`), 23 * MiB);
  const soft = fresh(join(target, 'l-vercel-soft'));
  file(join(soft, 'index.html'), page('soft', '<p>soft</p>'));
  for (let index = 0; index < 5; index += 1) sparse(join(soft, `part${index}.bin`), 21_000_000);
  console.log('limits: l-cf-big, l-vercel-15001, l-common-20001, l-total-201mib, l-vercel-soft');
}

if (wanted.has('live')) stageLive();
if (wanted.has('rules')) stageRules();
if (wanted.has('limits')) stageLimits();
console.log(`Staged in ${target}`);
