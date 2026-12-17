import { composerLinks } from '../composer/composer-links';
import 'katex/dist/katex.min.css';

import { createContext, use, type ComponentProps, type ReactElement, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { code } from '@streamdown/code';
import { createMathPlugin } from '@streamdown/math';
import type { MermaidConfig } from '@streamdown/mermaid';
import {
  Streamdown,
  defaultRemarkPlugins,
  defaultTranslations,
  type Components,
  type ControlsConfig,
  type DiagramPlugin,
  type LinkSafetyConfig,
} from 'streamdown';
import { cn } from '../../../../ui/cn';
import { InlineTokenIcon, inlineTokenText } from '../../../../ui/agent/InlineToken';
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from '../../../../ui/ContextMenu';
import { mermaidConfig, renderMermaid } from '../../../document/view';
import { useChatTabSource } from '../ChatSource';
import type { ChatReference } from '../composer/drafts';
import { matchReferenceTokens } from '../composer/reference-tokens';
import { CHAT_TOKEN_CHARACTER, type ChatTokenPosition } from '../../../../core/protocol/chat-input';
import { ChatReferenceToken, PromptToken } from '../composer/PromptToken';
import { ReplyImages } from '../reply/ReplyImage';
import { useReplyImageContext } from '../reply/ReplyImageContext';
import type { ReplyImageItem } from '../reply/reply-images';
import { ReplyFileMenu } from '../reply/ReplyFileMenu';
import { WebLinkIcon } from './WebLinkIcon';
import { chatClient } from '../client';
import { showToast } from '../../../../ui/Toast';
import { errorMessage } from '../../../../core/protocol/contract';

const lazyMermaidPlugin: DiagramPlugin = {
  name: 'mermaid',
  type: 'diagram',
  language: 'mermaid',
  getMermaid: (config?: MermaidConfig) => ({
    initialize: () => {},
    render: (id: string, chart: string) => renderMermaid(id, chart, config),
  }),
};

const chatStreamdownPlugins = {
  code,
  math: createMathPlugin({ singleDollarTextMath: true }),
  mermaid: lazyMermaidPlugin,
};

const chatControls: ControlsConfig = {
  code: { copy: true, download: false },
  table: false,
  mermaid: { copy: false, download: false },
  image: false,
};

let mermaidWrapper: { config: MermaidConfig; options: { config: MermaidConfig } } | null = null;
function mermaidOptions() {
  const config = mermaidConfig();
  if (mermaidWrapper?.config !== config) mermaidWrapper = { config, options: { config } };
  return mermaidWrapper.options;
}

const chatTranslations = {
  ...defaultTranslations,
  copyCode: '复制代码',
  copied: '已复制',
  viewFullscreen: '全屏查看',
  exitFullscreen: '退出全屏',
  zoomIn: '放大',
  zoomOut: '缩小',
  resetView: '重置视图',
  close: '关闭',
  openExternalLink: '打开外部链接？',
  externalLinkWarning: '即将访问外部网站。',
  copyLink: '复制链接',
  openLink: '打开链接',
};

function ChatTable({
  children,
  className,
  node: _node,
  ...props
}: ComponentProps<'table'> & { node?: unknown }) {
  return (
    <div className="my-2 w-full overflow-x-auto">
      <table className={cn('w-full text-ui-subhead', className)} {...props}>
        {children}
      </table>
    </div>
  );
}

const chatComponents = {
  table: ChatTable,
  img: ({ alt }: ComponentProps<'img'>) => alt || null,
};

type MarkdownNode = {
  type: string;
  value?: string;
  lang?: string | null;
  url?: string;
  alt?: string | null;
  children?: MarkdownNode[];
  data?: Record<string, unknown>;
  position?: { start: { offset: number }; end: { offset: number } };
};

const unsupportedImageUrl = /^(?:data|blob):/i;
const webImageUrl = /^https?:/i;

function decodedImagePath(url: string): string {
  try {
    return decodeURI(url);
  } catch {
    return url;
  }
}

const unparsedImage = /!\[([^\]\n]*)\]\(([^()\n]+?\.(?:png|jpe?g|gif|webp|bmp|svg))\)/gi;

function splitUnparsedImages(node: MarkdownNode): MarkdownNode[] {
  if (node.type !== 'text' || !node.value?.includes('![')) return [node];
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const match of node.value.matchAll(unparsedImage)) {
    if (match.index > last)
      parts.push({ type: 'text', value: node.value.slice(last, match.index) });
    parts.push({ type: 'image', alt: match[1], url: match[2]!.trim() });
    last = match.index + match[0].length;
  }
  if (!parts.length) return [node];
  if (last < node.value.length) parts.push({ type: 'text', value: node.value.slice(last) });
  return parts;
}

function replyImageItem(node: MarkdownNode): ReplyImageItem | null {
  if (node.type !== 'image' || !node.url || unsupportedImageUrl.test(node.url)) return null;
  const alt = node.alt ?? '';
  return webImageUrl.test(node.url)
    ? { url: node.url, alt }
    : { path: decodedImagePath(node.url), alt };
}

function imagesNode(images: ReplyImageItem[]): MarkdownNode {
  return {
    type: 'image',
    url: '',
    data: { hName: 'reply-images', hProperties: { images: JSON.stringify(images) } },
  };
}

const isGap = (node: MarkdownNode) =>
  node.type === 'break' || (node.type === 'text' && !node.value?.trim());

function groupReplyImages(children: MarkdownNode[]): MarkdownNode[] {
  const grouped: MarkdownNode[] = [];
  let run: ReplyImageItem[] = [];
  let gaps: MarkdownNode[] = [];
  const flush = () => {
    if (run.length) grouped.push(imagesNode(run));
    grouped.push(...gaps);
    run = [];
    gaps = [];
  };
  for (const child of children) {
    if (child.type === 'image' && child.url && webImageUrl.test(child.url)) {
      flush();
      grouped.push({
        type: 'link',
        url: child.url,
        children: [{ type: 'text', value: child.alt || '打开图片链接' }],
      });
      continue;
    }
    const item = replyImageItem(child);
    if (item) {
      gaps = [];
      run.push(item);
    } else if (run.length && isGap(child)) gaps.push(child);
    else {
      flush();
      grouped.push(child);
    }
  }
  flush();
  return grouped;
}

function markReplyImages(node: MarkdownNode): void {
  if (!node.children) return;
  node.children = groupReplyImages(node.children.flatMap(splitUnparsedImages));
  node.children.forEach(markReplyImages);
}

const replyImageTags = { 'reply-images': ['images'] };

function ReplyImagesTag({ images }: { images?: string }) {
  return images ? <ReplyImages images={JSON.parse(images) as ReplyImageItem[]} /> : null;
}

const replyComponents = { ...chatComponents, 'reply-images': ReplyImagesTag } as Components;

const TokenContext = createContext<readonly ChatTokenPosition[]>([]);

function markPromptTokens(
  node: MarkdownNode,
  source: string,
  tokens: readonly ChatTokenPosition[],
): void {
  if (!node.children || node.data?.hName) return;
  node.children = node.children.flatMap((child) => {
    markPromptTokens(child, source, tokens);
    if (!['text', 'inlineCode', 'code'].includes(child.type) || !child.value || !child.position)
      return [child];
    const start = child.position.start.offset;
    const raw = source.slice(start, child.position.end.offset);
    const parts: MarkdownNode[] = [];
    let last = 0;
    let rawCursor = 0;
    for (
      let at = child.value.indexOf(CHAT_TOKEN_CHARACTER);
      at >= 0;
      at = child.value.indexOf(CHAT_TOKEN_CHARACTER, at + 1)
    ) {
      const rawAt = raw.indexOf(CHAT_TOKEN_CHARACTER, rawCursor);
      rawCursor = rawAt + 1;
      const index = tokens.findIndex((item) => item.at === start + rawAt);
      if (index < 0) continue;
      if (at > last) parts.push({ ...child, value: child.value.slice(last, at) });
      parts.push({
        type: 'emphasis',
        children: [],
        data: { hName: 'chat-token', hProperties: { index: String(index) } },
      });
      last = at + 1;
    }
    if (!parts.length) return [child];
    if (last < child.value.length) parts.push({ ...child, value: child.value.slice(last) });
    return parts;
  });
}

function PromptTokenTag({ index }: { index?: unknown }) {
  const tokens = use(TokenContext);
  const item = typeof index === 'string' ? tokens[Number(index)] : undefined;
  return item ? <PromptToken token={item.token} /> : null;
}

function remarkPromptTokens(options: { source: string; tokens: readonly ChatTokenPosition[] }) {
  return (tree: MarkdownNode) => markPromptTokens(tree, options.source, options.tokens);
}

function splitReferences(node: MarkdownNode, options: ChatReference[]): MarkdownNode[] {
  if (node.type !== 'text' || !node.value) return [node];
  const value = node.value;
  const parts: MarkdownNode[] = [];
  let last = 0;
  for (const { start, end, ref } of matchReferenceTokens(value, options)) {
    if (start > last) parts.push({ type: 'text', value: value.slice(last, start) });
    parts.push({
      type: 'emphasis',
      children: [{ type: 'text', value: value.slice(start, end) }],
      data: {
        hName: 'chat-reference',
        hProperties: { path: ref.key, ...(ref.session && { sessionTitle: ref.title }) },
      },
    });
    last = end;
  }
  if (!parts.length) return [node];
  if (last < value.length) parts.push({ type: 'text', value: value.slice(last) });
  return parts;
}

const localFileUrl = /^(?:[a-z]:[\\/]|(?![#?]|\/\/)[^:]+$)/i;

const webUrl = /^https?:\/\//i;

function markWebLink(node: MarkdownNode): void {
  const [first, ...rest] = node.children ?? [];
  const [lead = '', ...tail] = first?.type === 'text' ? Array.from(first.value ?? '') : [];
  node.children = [
    {
      type: 'emphasis',
      data: {
        hName: 'chat-web-link',
        hProperties: { bare: String(rest.length === 0 && first?.value === node.url) },
      },
      children: [
        {
          type: 'emphasis',
          children: lead ? [{ type: 'text', value: lead }] : [],
          data: { hName: 'chat-web-lead', hProperties: { url: node.url } },
        },
        ...(first?.type === 'text'
          ? [{ type: 'text', value: tail.join('') }]
          : first
            ? [first]
            : []),
        ...rest,
      ],
    },
  ];
}

function WebLink({ bare, children }: { bare?: string; children?: ReactNode }) {
  return (
    <span
      className={cn(
        inlineTokenText,
        'underline underline-offset-3',
        bare === 'true' && 'break-all',
      )}
      data-web-link
    >
      {children}
    </span>
  );
}

function WebLinkLead({ url, children }: { url?: unknown; children?: ReactNode }) {
  if (typeof url !== 'string') return children;
  return (
    <span className="whitespace-nowrap">
      <InlineTokenIcon>
        <WebLinkIcon url={url} />
      </InlineTokenIcon>
      {children}
    </span>
  );
}

function markReferences(node: MarkdownNode, options: ChatReference[], fileLinks: boolean): void {
  if (node.type === 'link') {
    if (fileLinks && node.url && localFileUrl.test(node.url))
      node.data = { hName: 'chat-file-link', hProperties: { path: decodedImagePath(node.url) } };
    else if (node.url && webUrl.test(node.url)) markWebLink(node);
    return;
  }
  if (!node.children) return;
  node.children = node.children.flatMap((child) => {
    markReferences(child, options, fileLinks);
    return options.length ? splitReferences(child, options) : [child];
  });
}

function remarkReferences({
  options,
  fileLinks,
}: {
  options: ChatReference[];
  fileLinks: boolean;
}) {
  return (tree: MarkdownNode) => markReferences(tree, options, fileLinks);
}

const referenceTags = {
  'chat-reference': ['path', 'sessionTitle'],
  'chat-file-link': ['path'],
  'chat-web-lead': ['url'],
  'chat-web-link': ['bare'],
};

type MarkdownReferences = {
  options?: ChatReference[];
  onOpen?: (key: string) => void;
  onOpenSession?: (id: string) => void;
  fileMenu?: { sessionId: string; remote: boolean };
};

const ReferenceContext = createContext<MarkdownReferences | undefined>(undefined);

function InlineReference({
  path,
  underline,
  children,
  sessionTitle,
}: {
  path: string;
  underline: boolean;
  children?: ReactNode;
  sessionTitle?: string;
}) {
  const references = use(ReferenceContext);
  const menu = underline ? references?.fileMenu : undefined;
  const onOpen = sessionTitle ? references?.onOpenSession : references?.onOpen;
  const link = (activate: (() => void) | undefined, kind: 'file' | 'folder' | 'session') => (
    <ChatReferenceToken
      activate={activate}
      className={
        underline
          ? '[&>span:last-child]:underline [&>span:last-child]:underline-offset-3'
          : undefined
      }
      kind={kind}
      path={sessionTitle ?? path}
    >
      {children}
    </ChatReferenceToken>
  );
  return menu ? (
    <ReplyReference {...menu} path={path} onOpenFile={(key) => onOpen?.(key)}>
      {link}
    </ReplyReference>
  ) : (
    link(
      onOpen && (() => onOpen(path)),
      sessionTitle ? 'session' : path.endsWith('/') ? 'folder' : 'file',
    )
  );
}

function ReplyReference({
  path,
  sessionId,
  remote,
  onOpenFile,
  children,
}: NonNullable<MarkdownReferences['fileMenu']> & {
  path: string;
  onOpenFile: (key: string) => void;
  children: (open: () => void, kind: 'file' | 'folder') => ReactElement;
}) {
  const file = { sessionId, path };
  const options = {
    queryKey: ['chat', 'reference-file-info', sessionId, path],
    queryFn: () => chatClient.referenceFileInfo(file).catch(() => null),
    staleTime: 30_000,
  };
  const { data: info } = useQuery(options);
  const directory = info?.directory ?? false;
  const open = async () => {
    try {
      const current = await chatClient.referenceFileInfo(file);
      if (!current.directory) {
        onOpenFile(current.path);
        return;
      }
      await chatClient.openReferenceDirectory(file);
    } catch (cause) {
      showToast({ variant: 'error', title: '打开失败', description: errorMessage(cause) });
    }
  };
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        {children(() => void open(), directory ? 'folder' : 'file')}
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ReplyFileMenu directory={directory} path={path} remote={remote} sessionId={sessionId} />
      </ContextMenuContent>
    </ContextMenu>
  );
}

const referenceComponents = {
  'chat-reference': ({ path, sessionTitle }: { path?: unknown; sessionTitle?: unknown }) =>
    typeof path === 'string' ? (
      <InlineReference
        path={path}
        sessionTitle={typeof sessionTitle === 'string' ? sessionTitle : undefined}
        underline={false}
      />
    ) : null,
  'chat-file-link': ({ path, children }: { path?: unknown; children?: ReactNode }) =>
    typeof path === 'string' ? (
      <InlineReference path={path} underline>
        {children}
      </InlineReference>
    ) : (
      children
    ),
  'chat-web-lead': WebLinkLead,
  'chat-web-link': WebLink,
};

const markdownStyles =
  '[&_[data-streamdown=link]:has(>[data-web-link])]:no-underline [&_p]:my-2 [&_p:first-child]:mt-0 [&_p:last-child]:mb-0 [&_li]:my-1 [&_h1]:mt-4 [&_h1]:mb-2 [&_h1]:text-ui-title-3 [&_h1]:font-semibold [&_h2]:mt-4 [&_h2]:mb-2 [&_h2]:text-ui-headline [&_h3]:mt-3 [&_h3]:mb-1 [&_h3]:text-ui-headline [&_blockquote]:border-l-2 [&_blockquote]:border-line [&_blockquote]:pl-3 [&_blockquote]:text-ink-2 [&_th]:border [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_td]:border [&_td]:px-2 [&_td]:py-1 [&_code]:rounded [&_code]:bg-code [&_code]:px-1 [&_code]:py-0.5 [&_:not(pre)>code]:text-ui-callout [&_pre]:my-2 [&_pre]:rounded-control [&_pre]:bg-code [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 [&_.katex-display]:overflow-x-auto [&_.katex-display]:overflow-y-hidden [&_[data-streamdown=code-block]]:gap-0 [&_[data-streamdown=code-block]]:rounded-card [&_[data-streamdown=code-block]]:border-0 [&_[data-streamdown=code-block]]:bg-code [&_[data-streamdown=code-block]]:p-0 [&_[data-streamdown=code-block-header]]:sticky [&_[data-streamdown=code-block-header]]:top-0 [&_[data-streamdown=code-block-header]]:z-10 [&_[data-streamdown=code-block-header]]:justify-start [&_[data-streamdown=code-block-header]]:rounded-t-card [&_[data-streamdown=code-block-header]]:bg-code [&_[data-streamdown=code-block-header]]:px-2 [&_[data-streamdown=code-block]>div:nth-child(2)]:-mt-8 [&_[data-streamdown=code-block]>div:nth-child(2)]:pr-3 [&_[data-streamdown=code-block]>div:nth-child(2)]:top-0 [&_[data-streamdown=code-block-body]]:rounded-none [&_[data-streamdown=code-block-body]]:border-none [&_[data-streamdown=code-block-body]]:bg-transparent [&_[data-streamdown=code-block-body]]:p-0 [&_[data-streamdown=code-block-body]_pre]:my-0 [&_[data-streamdown=code-block-body]_pre]:rounded-none [&_[data-streamdown=code-block-body]_pre]:rounded-b-card [&_[data-streamdown=code-block-actions]]:opacity-0 [&_[data-streamdown=code-block-actions]]:transition-opacity [&_[data-streamdown=code-block]:focus-within_[data-streamdown=code-block-actions]]:opacity-100 [&_[data-streamdown=code-block]:hover_[data-streamdown=code-block-actions]]:opacity-100 [&_div[data-streamdown=code-block-actions]]:border-0 [&_div[data-streamdown=code-block-actions]]:bg-transparent [&_div[data-streamdown=code-block-actions]]:p-0 [&_div[data-streamdown=code-block-actions]_button[data-streamdown=code-block-copy-button]]:rounded-control [&_div[data-streamdown=code-block-actions]_button[data-streamdown=code-block-copy-button]_svg]:size-3.5 [&_div[data-streamdown=code-block-actions]_button[data-streamdown=code-block-copy-button]:hover]:bg-hover-strong [&_[data-streamdown=unordered-list]]:list-outside [&_[data-streamdown=unordered-list]]:pl-5 [&_[data-streamdown=ordered-list]]:list-outside [&_[data-streamdown=ordered-list]]:pl-5 [&_[data-streamdown=code-block-header]_span:empty::after]:content-["txt"]';

const emphasisMarkers = [
  ['**', 'strong'],
  ['~~', 'delete'],
  ['*', 'emphasis'],
] as const;

function withoutPositions(node: MarkdownNode): MarkdownNode {
  const { position: _position, children, ...rest } = node;
  return { ...rest, ...(children && { children: children.map(withoutPositions) }) };
}

function closeLinkEmphasis(node: MarkdownNode, inline: (text: string) => MarkdownNode[]): void {
  const children = node.children ?? [];
  for (let index = 1; index < children.length; index += 1) {
    const link = children[index]!;
    const before = children[index - 1]!;
    const [label] = link.children ?? [];
    if (link.type !== 'link' || before.type !== 'text' || link.children?.length !== 1) continue;
    if (label?.type !== 'text' || !label.value || !link.url?.endsWith(label.value)) continue;
    const text = label.value;
    const marker = emphasisMarkers.find(
      ([mark]) => before.value?.endsWith(mark) && text.indexOf(mark) > 0,
    );
    if (!marker) continue;
    const [mark, type] = marker;
    const cut = text.indexOf(mark);
    const rest = text.slice(cut + mark.length);
    const kept = text.slice(0, cut);
    before.value = before.value!.slice(0, -mark.length);
    link.url = link.url.slice(0, link.url.length - text.length) + kept;
    label.value = kept;
    children.splice(index, 1, { type, children: [link] }, ...(rest ? inline(rest) : []));
  }
  for (const child of children) closeLinkEmphasis(child, inline);
}

function remarkLinkEmphasis(this: { parse: (text: string) => unknown }) {
  const inline = (text: string): MarkdownNode[] => {
    const [paragraph, ...others] = (this.parse(text) as MarkdownNode).children ?? [];
    if (paragraph?.type !== 'paragraph' || others.length) return [{ type: 'text', value: text }];
    closeLinkEmphasis(paragraph, inline);
    return (paragraph.children ?? []).map(withoutPositions);
  };
  return (tree: MarkdownNode) => closeLinkEmphasis(tree, inline);
}

function remarkPlainText(source: string) {
  return (tree: MarkdownNode) => {
    const children: MarkdownNode[] = [];
    let offset = 0;
    const text = (end: number) => {
      if (offset < end)
        children.push({
          type: 'text',
          value: source.slice(offset, end),
          position: { start: { offset }, end: { offset: end } },
        });
    };
    for (const link of composerLinks(source, [])) {
      text(link.from);
      children.push({
        type: 'link',
        url: link.url,
        children: [{ type: 'text', value: link.text }],
      });
      offset = link.to;
    }
    text(source.length);
    tree.children = [{ type: 'paragraph', children }];
  };
}
export function ChatMarkdown({
  plainText = false,
  children,
  className,
  mode = 'static',
  replyImages = false,
  references,
  tokens,
  ...props
}: ComponentProps<typeof Streamdown> & {
  plainText?: boolean;
  replyImages?: boolean;
  references?: MarkdownReferences;
  tokens?: readonly ChatTokenPosition[];
}) {
  const { opensLink } = useChatTabSource();
  const linkSafety: LinkSafetyConfig = { enabled: true, onLinkCheck: opensLink };
  const reply = useReplyImageContext();
  const images = replyImages && reply !== null;
  const remarkPlugins: NonNullable<ComponentProps<typeof Streamdown>['remarkPlugins']> = [];
  if (plainText) remarkPlugins.push([remarkPlainText, children ?? '']);
  else if (!tokens?.length) remarkPlugins.push(remarkLinkEmphasis);
  if (tokens?.length) remarkPlugins.push([remarkPromptTokens, { source: children ?? '', tokens }]);
  if (images) remarkPlugins.push(() => markReplyImages);
  remarkPlugins.push([
    remarkReferences,
    { options: references?.options ?? [], fileLinks: Boolean(references) },
  ]);
  const allowedTags = {
    ...(tokens?.length ? { 'chat-token': ['index'] } : {}),
    ...(images ? replyImageTags : {}),
    ...referenceTags,
  };
  const components = {
    ...(tokens?.length ? { 'chat-token': PromptTokenTag } : {}),
    ...(images ? replyComponents : chatComponents),
    ...referenceComponents,
  } as Components;
  return (
    <ReferenceContext value={references}>
      <TokenContext value={tokens ?? []}>
        <Streamdown
          allowedTags={allowedTags}
          className={cn(markdownStyles, plainText && 'whitespace-pre-wrap', className)}
          codeBlockMaxHeight={0}
          components={components}
          controls={chatControls}
          linkSafety={linkSafety}
          mermaid={mermaidOptions()}
          mode={mode}
          plugins={chatStreamdownPlugins}
          remarkPlugins={[...Object.values(defaultRemarkPlugins), ...remarkPlugins]}
          skipHtml
          translations={chatTranslations}
          {...props}
        >
          {children}
        </Streamdown>
      </TokenContext>
    </ReferenceContext>
  );
}
