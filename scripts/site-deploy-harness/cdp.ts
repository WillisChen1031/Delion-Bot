import { realpathSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

interface Target {
  type: string;
  url: string;
  webSocketDebuggerUrl: string;
}

interface Reply {
  id?: number;
  error?: unknown;
  result?: Record<string, unknown>;
}

interface Point {
  x: number;
  y: number;
  label: string;
}

const keys: Record<
  string,
  { code: string; windowsVirtualKeyCode: number; text?: string; key?: string }
> = {
  Enter: { code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' },
  Escape: { code: 'Escape', windowsVirtualKeyCode: 27 },
  Tab: { code: 'Tab', windowsVirtualKeyCode: 9 },
  ArrowDown: { code: 'ArrowDown', windowsVirtualKeyCode: 40 },
  ArrowUp: { code: 'ArrowUp', windowsVirtualKeyCode: 38 },
  Space: { code: 'Space', windowsVirtualKeyCode: 32, text: ' ', key: ' ' },
};

export const visible = `
  const shown = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const clean = (value) => (value || '').trim().replace(/\\s+/g, ' ');
  const names = (el) => [el.getAttribute('aria-label'), el.getAttribute('title'), el.innerText, el.value, el.placeholder].map(clean).filter(Boolean);
  const label = (el) => names(el).join(' | ');
  const pool = [...document.querySelectorAll('button, a, input, textarea, select, [role], [contenteditable]:not([contenteditable="false"]), label')].filter(shown);
`;

export async function connect(port = process.env.CDP_PORT ?? '9333') {
  const targets = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[];
  const page = targets.find(
    (target) => target.type === 'page' && !target.url.startsWith('devtools://'),
  );
  if (!page) throw new Error(`No app window on port ${port}`);
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve();
    socket.onerror = () => reject(new Error('DevTools connection failed'));
  });
  let sequence = 0;
  const pending = new Map<
    number,
    { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }
  >();
  socket.onmessage = (event: MessageEvent) => {
    const message = JSON.parse(String(event.data)) as Reply;
    const waiter = message.id ? pending.get(message.id) : undefined;
    if (!waiter || !message.id) return;
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(JSON.stringify(message.error)));
    else waiter.resolve(message.result ?? {});
  };
  const send = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const id = ++sequence;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });

  async function evaluate<T = unknown>(source: string): Promise<T> {
    const body =
      /^\s*(return|const|let|var|await|for|if)\b/.test(source) || /;\s*return\b/.test(source)
        ? source
        : `return (${source});`;
    const reply = await send('Runtime.evaluate', {
      expression: `(async () => { ${body} })()`,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true,
    });
    const details = reply.exceptionDetails as
      { text?: string; exception?: { description?: string } } | undefined;
    if (details)
      throw new Error(details.exception?.description ?? details.text ?? 'evaluation failed');
    return (reply.result as { value?: T } | undefined)?.value as T;
  }

  async function clickAt(x: number, y: number) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await send('Input.dispatchMouseEvent', {
      type: 'mousePressed',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
    await send('Input.dispatchMouseEvent', {
      type: 'mouseReleased',
      x,
      y,
      button: 'left',
      clickCount: 1,
    });
  }

  async function locate(wanted: string, exact = false): Promise<Point | null> {
    return evaluate<Point | null>(`${visible}
      const wanted = ${JSON.stringify(wanted)};
      const el = pool.find((el) => names(el).includes(wanted)) ?? (${exact} ? undefined : pool.find((el) => names(el).some((name) => name.startsWith(wanted))));
      if (!el) return null;
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2, label: label(el).slice(0, 80) };`);
  }

  async function click(wanted: string, exact = false) {
    const point = await locate(wanted, exact);
    if (!point) throw new Error(`Nothing visible labelled ${wanted}`);
    await clickAt(point.x, point.y);
    return point.label;
  }

  async function key(name: string) {
    const spec = keys[name];
    if (!spec) throw new Error(`Unknown key ${name}`);
    const value = spec.key ?? name;
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: value, ...spec });
    await send('Input.dispatchKeyEvent', {
      type: 'keyUp',
      key: value,
      code: spec.code,
      windowsVirtualKeyCode: spec.windowsVirtualKeyCode,
    });
  }

  const type = (text: string) => send('Input.insertText', { text });

  async function shot(file: string) {
    const { data } = await send('Page.captureScreenshot', { format: 'png' });
    writeFileSync(file, Buffer.from(String(data), 'base64'));
  }

  const text = (last = 4000) => evaluate<string>(`document.body.innerText.slice(-${last})`);

  const find = (words: string) =>
    evaluate<Array<{ tag: string; role: string | null; label: string }>>(`${visible}
      return pool.map((el) => ({ tag: el.tagName.toLowerCase(), role: el.getAttribute('role'), label: label(el).slice(0, 120),
        checked: el.getAttribute('aria-checked') ?? el.getAttribute('data-state') ?? undefined }))
        .filter((item) => item.label.includes(${JSON.stringify(words)}));`);

  const invoke = <T = unknown>(channel: string, input?: unknown) =>
    evaluate<T>(
      `return await window.delionBot.bridge.invoke(${JSON.stringify(channel)}, ${input === undefined ? 'undefined' : JSON.stringify(input)})`,
    );

  return {
    evaluate,
    clickAt,
    locate,
    click,
    key,
    type,
    shot,
    text,
    find,
    invoke,
    close: () => socket.close(),
  };
}

export type Driver = Awaited<ReturnType<typeof connect>>;

async function main() {
  const [command, ...args] = process.argv.slice(2);
  const app = await connect();
  try {
    if (command === 'text') console.log(await app.text(Number(args[0] ?? 4000)));
    else if (command === 'eval')
      console.log(JSON.stringify(await app.evaluate(args.join(' ')), null, 2));
    else if (command === 'find')
      console.log(JSON.stringify(await app.find(args.join(' ')), null, 2));
    else if (command === 'click') console.log(`clicked ${await app.click(args.join(' '))}`);
    else if (command === 'clickxy') await app.clickAt(Number(args[0]), Number(args[1]));
    else if (command === 'type') await app.type(args.join(' '));
    else if (command === 'key') await app.key(args[0] ?? '');
    else if (command === 'shot') await app.shot(args[0] ?? 'shot.png');
    else if (command === 'invoke')
      console.log(
        JSON.stringify(
          await app.invoke(args[0] ?? '', args[1] ? JSON.parse(args[1]) : undefined),
          null,
          2,
        ),
      );
    else throw new Error('Commands: text, eval, find, click, clickxy, type, key, shot, invoke');
  } finally {
    app.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  await main();
