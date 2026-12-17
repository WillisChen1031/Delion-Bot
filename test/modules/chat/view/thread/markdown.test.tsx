// @vitest-environment jsdom
import { act } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ChatMarkdown } from '../../../../../src/modules/chat/view/thread/Markdown';
import { ReplyImageContext } from '../../../../../src/modules/chat/view/reply/ReplyImageContext';
import { sourceReferences } from '../../../../../src/modules/chat/view/composer/reference-tokens';
import {
  CHAT_TOKEN_CHARACTER,
  type ChatTokenPosition,
} from '../../../../../src/core/protocol/chat-input';
import { chatClient } from '../../../../../src/modules/chat/view/client';
import { ZoomableImage } from '../../../../../src/ui/ZoomableImage';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('纯文本显示保留 Markdown 标记和换行，普通网址可以打开', async () => {
  const text = '**原文**\n# 标题\nhttps://example.org/docs';
  await act(async () => root.render(<ChatMarkdown plainText>{text}</ChatMarkdown>));
  expect(host.textContent).toContain('**原文**\n# 标题');
  expect(host.querySelector('[data-streamdown=link]')?.textContent).toBe(
    'https://example.org/docs',
  );
});

it('加粗的网址后面紧跟中文标点时，仍按加粗链接显示', async () => {
  const text =
    '网址：**https://delion-check.ruoqin.vip**。\n\n- 已生效：**https://a.example.org/x**（可以访问），*https://b.example.org*，~~https://c.example.org~~。';
  await act(async () => root.render(<ChatMarkdown>{text}</ChatMarkdown>));

  expect(host.textContent).not.toMatch(/[*~]/);
  expect(
    [...host.querySelectorAll('[data-streamdown=link]')].map((link) => [
      link.parentElement?.getAttribute('data-streamdown') ?? link.parentElement?.tagName,
      link.textContent,
    ]),
  ).toEqual([
    ['strong', 'https://delion-check.ruoqin.vip'],
    ['strong', 'https://a.example.org/x'],
    ['EM', 'https://b.example.org'],
    ['DEL', 'https://c.example.org'],
  ]);
  expect(host.textContent).toContain('（可以访问），');
});

it('static 模式保留未闭合尖括号之后的正文', async () => {
  await act(async () => {
    root.render(<ChatMarkdown>{'n<m 后面的内容'}</ChatMarkdown>);
  });

  expect(host.textContent).toContain('后面的内容');

  await act(async () => {
    root.render(<ChatMarkdown>{'a <b dsadas'}</ChatMarkdown>);
  });

  expect(host.textContent).toBe('a <b dsadas');
});

const sessionId = '6f1c2b1e-8a3d-4c1f-9b2e-1d2c3b4a5f60';

it.each(['composio', 'pipedream'] as const)(
  'renders persisted native tokens with the original connector icon (%s)',
  async (provider) => {
    const logo = 'https://example.com/google-docs.svg';
    const tokens: ChatTokenPosition[] = [
      { at: 0, token: { kind: 'skill', name: 'docx', origin: 'builtin' } },
      {
        at: 2,
        token: { kind: 'connector', provider, slug: 'googledocs', name: 'Google Docs', logo },
      },
    ];
    await act(async () =>
      root.render(
        <ChatMarkdown
          tokens={tokens}
        >{`${CHAT_TOKEN_CHARACTER} ${CHAT_TOKEN_CHARACTER} 修改文档`}</ChatMarkdown>,
      ),
    );
    expect(host.querySelectorAll('[role="img"][aria-label="docx 技能"]')).toHaveLength(1);
    expect(host.querySelectorAll('[role="img"][aria-label="Google Docs 连接器"]')).toHaveLength(1);
    expect(host.querySelector('img')?.getAttribute('src')).toBe(logo);
    expect(host.textContent).not.toContain(CHAT_TOKEN_CHARACTER);
    expect(host.textContent).toContain('修改文档');
  },
);

it('普通技能和连接器提示词保持文字，不识别成 token', async () => {
  const text =
    '请使用 docx 技能。请通过已连接的 Google Docs 连接器（Composio 工具集 googledocs）处理此请求。请先查找该工具集的可用工具，再调用适合的操作。';
  await act(async () => root.render(<ChatMarkdown>{text}</ChatMarkdown>));
  expect(host.textContent).toBe(text);
  expect(host.querySelectorAll('[role="img"]')).toHaveLength(0);
});

it.each(['\\*x ', '😀 ', '&amp; ', '**重点** '])(
  '格式化文本 %s 后的 token 按原始位置读取元数据',
  async (prefix) => {
    const tokens: ChatTokenPosition[] = [
      { at: prefix.length, token: { kind: 'skill', name: 'pdf', origin: 'builtin' } },
    ];
    await act(async () =>
      root.render(
        <ChatMarkdown tokens={tokens}>{`${prefix}${CHAT_TOKEN_CHARACTER}`}</ChatMarkdown>,
      ),
    );
    expect(host.querySelectorAll('[role="img"][aria-label="pdf 技能"]')).toHaveLength(1);
  },
);
const localSrc = (path: string) =>
  `delion-resource://reply-image/${sessionId}?path=${encodeURIComponent(path)}`;

async function renderReply(markdown: string) {
  await act(async () => {
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ReplyImageContext.Provider value={{ sessionId, cwd: '/project' }}>
          <ChatMarkdown replyImages>{markdown}</ChatMarkdown>
        </ReplyImageContext.Provider>
      </QueryClientProvider>,
    );
  });
  return [...host.querySelectorAll('img')].map((image) => image.getAttribute('src'));
}

it('回复内本机图片原位预览，外部图片由用户打开链接', async () => {
  const sources = await renderReply(
    '前文 ![图表](out/my%20chart.png) 中间 ![网图](https://example.com/a.png) 后文',
  );

  expect(sources).toEqual([localSrc('out/my chart.png')]);
  expect(host.querySelector('p')!.textContent).toMatch(/^前文\s+中间\s+网图\s+后文\s*$/);
  expect(host.querySelectorAll('[aria-label^="放大查看"]')).toHaveLength(1);
});

it('loads reply thumbnails instead of originals in the message', async () => {
  vi.stubGlobal('delionBot', {});
  const url = 'data:image/png;base64,thumbnail';
  const preview = vi
    .spyOn(chatClient, 'imagePreview')
    .mockResolvedValue({ url, width: 4000, height: 2000 });
  try {
    await renderReply('![图表](chart.png)');
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(host.querySelector('img')?.getAttribute('src')).toBe(url);
    });
    expect(preview).toHaveBeenCalledExactlyOnceWith({
      sessionId,
      image: { path: 'chart.png', alt: '图表' },
    });
  } finally {
    preview.mockRestore();
  }
});

it('keeps the thumbnail visible until the original image has decoded', async () => {
  const url = 'data:image/png;base64,thumbnail';
  const original = localSrc('chart.png');
  await act(async () =>
    root.render(
      <ZoomableImage alt="图表" preview={{ url, width: 4000, height: 2000 }} src={original} />,
    ),
  );
  const thumbnail = host.querySelector('img')!;
  expect(thumbnail.getAttribute('src')).toBe(url);

  await act(async () => thumbnail.dispatchEvent(new Event('load')));
  const full = host.querySelectorAll('img')[1]!;
  expect(full.getAttribute('src')).toBe(original);
  expect(full.getAttribute('aria-hidden')).toBe('true');

  let finishDecode!: () => void;
  full.decode = () =>
    new Promise((resolve) => {
      finishDecode = resolve;
    });
  await act(async () => full.dispatchEvent(new Event('load')));
  expect(host.querySelector('img')).toBe(thumbnail);
  await act(async () => finishDecode());
  expect(host.querySelectorAll('img')).toHaveLength(1);
  expect(host.querySelector('img')).toBe(full);
  expect(full.hasAttribute('aria-hidden')).toBe(false);
});

it('相邻行的多张图片合成一组', async () => {
  const sources = await renderReply('说明\n\n![一](a.png)\n![二](b.png)\n![三](c.png)');

  expect(sources).toEqual([localSrc('a.png'), localSrc('b.png'), localSrc('c.png')]);
  expect(host.querySelectorAll('p > span > button')).toHaveLength(3);
});

it('含空格的 Windows 图片路径也按图片显示，代码里的不处理', async () => {
  const path = String.raw`C:\Users\me\Documents\Delion Bot\tmp\image2.png`;
  const sources = await renderReply(`图 1\n\n![状态机](${path}) 结束\n\n\`![代码](a b.png)\``);

  expect(sources).toEqual([localSrc(path)]);
  expect(host.textContent).toContain('![代码](a b.png)');
});

it('用户消息里的 @ 文件引用渲染为可点击的链接并打开源文件', async () => {
  const onOpen = vi.fn();
  const key = '/project/chat/images/slope.jpg';
  await act(async () => {
    root.render(
      <ChatMarkdown references={{ options: sourceReferences([{ key }]), onOpen }}>
        {'@images/slope.jpg 这是什么'}
      </ChatMarkdown>,
    );
  });

  const link = host.querySelector<HTMLElement>('[role=button]');
  expect(link?.textContent).toBe('slope.jpg');
  await act(async () => link?.click());
  expect(onOpen).toHaveBeenCalledWith(key);
});

it('回复里指向本地文件的链接渲染为文件引用，网页链接仍经过外链确认', async () => {
  const onOpen = vi.fn();
  await act(async () => {
    root.render(
      <ChatMarkdown references={{ onOpen }}>
        {'见 [winter.py](<scripts/winter demo/winter.py>) 与 [文档](https://example.com)'}
      </ChatMarkdown>,
    );
  });

  const file = host.querySelector<HTMLElement>('[role=button]');
  expect(file?.textContent).toBe('winter.py');
  const web = host.querySelector<HTMLButtonElement>('[data-streamdown=link]');
  expect(web?.textContent).toBe('文档');
  expect(web?.querySelector('svg')).not.toBeNull();
  await act(async () => file?.click());
  expect(onOpen).toHaveBeenCalledWith('scripts/winter demo/winter.py');

  await act(async () => web?.click());
  expect(document.body.textContent).toContain('打开外部链接？');
  expect(document.body.textContent).toContain('https://example.com');
});

it('单击目录引用会等待路径类型确认，然后打开系统文件管理器', async () => {
  const onOpen = vi.fn();
  let identify!: (info: { path: string; directory: boolean }) => void;
  vi.spyOn(chatClient, 'referenceFileInfo').mockImplementation(
    () =>
      new Promise((resolve) => {
        identify = resolve;
      }),
  );
  const openDirectory = vi.spyOn(chatClient, 'openReferenceDirectory').mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ChatMarkdown references={{ onOpen, fileMenu: { sessionId, remote: false } }}>
          {'[目录](src/v2.1)'}
        </ChatMarkdown>
      </QueryClientProvider>,
    ),
  );
  await act(async () => host.querySelector<HTMLElement>('[role=button]')!.click());
  expect(openDirectory).not.toHaveBeenCalled();
  await act(async () => identify({ path: '/project/src/v2.1', directory: true }));
  expect(openDirectory).toHaveBeenCalledWith({ sessionId, path: 'src/v2.1' });
  expect(onOpen).not.toHaveBeenCalled();
});

it.each([true, false])('文件引用菜单根据 VS Code 可用性 %s 显示并执行操作', async (available) => {
  const queryClient = new QueryClient();
  const path = 'scripts/example.ts';
  const file = { sessionId, path };
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const detect = vi.spyOn(chatClient, 'hasVsCode').mockResolvedValue(available);
  vi.spyOn(chatClient, 'referenceFileInfo').mockResolvedValue({
    path: `/project/${path}`,
    directory: false,
  });
  vi.spyOn(chatClient, 'referenceFilePath').mockResolvedValue(`/project/${path}`);
  vi.spyOn(chatClient, 'readReferenceFile').mockResolvedValue('export {};');
  const reveal = vi.spyOn(chatClient, 'revealFile').mockResolvedValue(undefined);
  const openInVsCode = vi.spyOn(chatClient, 'openInVsCode').mockResolvedValue(undefined);
  await act(async () =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <ChatMarkdown references={{ onOpen: vi.fn(), fileMenu: { sessionId, remote: false } }}>
          {`[example.ts](${path})`}
        </ChatMarkdown>
      </QueryClientProvider>,
    ),
  );
  expect(detect).not.toHaveBeenCalled();
  const menuItem = (label: string) =>
    Array.from(document.querySelectorAll<HTMLElement>('[role=menuitem]')).find(
      (item) => item.textContent === label,
    );
  const openMenu = async () => {
    const link = host.querySelector<HTMLElement>('[role=button]')!;
    await act(async () => {
      link.focus();
      link.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true, button: 2 }),
      );
    });
    await vi.waitFor(async () => {
      await act(async () => {});
      expect(queryClient.getQueryData(['chat', 'has-vs-code'])).toBe(available);
      expect(menuItem('复制路径')).toBeDefined();
    });
  };
  const select = async (label: string) => {
    await act(async () => menuItem(label)!.click());
    await vi.waitFor(() =>
      expect(document.activeElement).toBe(host.querySelector('[role=button]')),
    );
  };
  await openMenu();
  expect(Boolean(menuItem('在 VS Code 中打开'))).toBe(available);
  await select('复制路径');
  expect(writeText).toHaveBeenLastCalledWith(`/project/${path}`);
  await openMenu();
  await select('复制文件内容');
  expect(writeText).toHaveBeenLastCalledWith('export {};');
  await openMenu();
  await select('在资源管理器中打开');
  expect(reveal).toHaveBeenCalledWith(file);
  if (available) {
    await openMenu();
    await select('在 VS Code 中打开');
    expect(openInVsCode).toHaveBeenCalledWith(file);
  }
});
