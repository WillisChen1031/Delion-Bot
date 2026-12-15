import type { ExtensionToolContext, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { expect, it, vi } from 'vitest';
import {
  createToolDisclosure,
  definitionTokens,
  discloseConnectorTools,
  toolDisclosurePrompt,
} from '../../../src/core/capabilities/tool-search';

const connector = (server: string, name: string, description: string): ToolDefinition => ({
  name: `mcp_${server}_${name}`,
  label: name,
  description: `[MCP ${server}] ${description}`,
  parameters: {
    type: 'object',
    properties: { query: { type: 'string', description: 'x'.repeat(200) } },
  } as ToolDefinition['parameters'],
  namespace: { name: server },
  execute: vi.fn(),
});

const connectors = [
  connector('calendar', 'create_event', 'Create a calendar event'),
  connector('calendar', 'list_events', 'List upcoming events'),
  connector('github', 'create_issue', 'Open an issue in a repository'),
  ...Array.from({ length: 70 }, (_, index) =>
    connector('wiki', `page_${index}`, `Read wiki page ${index}`),
  ),
];

const run = (tool: ToolDefinition, input: object, executeTool = vi.fn()) => {
  const context: Pick<ExtensionToolContext, 'executeTool'> = { executeTool };
  return tool.execute('call', input, undefined, undefined, context as ExtensionToolContext);
};

it('declares connector tools directly until they exceed the budget or the switch is off', () => {
  const few = connectors.slice(0, 3);
  expect(discloseConnectorTools(createToolDisclosure(), few, true)).toBe(few);
  expect(discloseConnectorTools(createToolDisclosure(), connectors, false)).toBe(connectors);
  const disclosure = createToolDisclosure();
  const tools = discloseConnectorTools(disclosure, connectors, true);
  expect(disclosure.deferred).toBe(connectors);
  expect(tools.filter(({ exposure }) => exposure !== 'deferred').map(({ name }) => name)).toEqual([
    'tool_search',
    'mcp_invoke',
  ]);
  const declared = tools.filter(({ exposure }) => exposure !== 'deferred');
  expect(definitionTokens(declared) * 10).toBeLessThan(definitionTokens(connectors));
  const long = (text: string) =>
    Array.from({ length: 9 }, (_, index) => connector('notes', `note_${index}`, text));
  const ascii = long('a'.repeat(3_100));
  expect(discloseConnectorTools(createToolDisclosure(), ascii, true)).toBe(ascii);
  const chinese = long('笔'.repeat(3_100));
  expect(
    discloseConnectorTools(createToolDisclosure(), chinese, true).map(({ name }) => name),
  ).toEqual([...chinese.map(({ name }) => name), 'tool_search', 'mcp_invoke']);
});

it('searches by keyword, server or exact name and only lets loaded tools be invoked', async () => {
  const disclosure = createToolDisclosure();
  const [search, invoke] = discloseConnectorTools(disclosure, connectors, true).slice(-2) as [
    ToolDefinition,
    ToolDefinition,
  ];
  const names = async (query: string, limit?: number) =>
    (
      (await run(search, { query, limit })).structuredContent as {
        tools: { name: string; server: string }[];
      }
    ).tools.map(({ name }) => name);
  const executeTool = vi.fn().mockResolvedValue({
    isError: false,
    result: { content: [{ type: 'text', text: 'created' }], details: { source: 'calendar' } },
  });
  await expect(
    run(invoke, { tool_name: 'mcp_calendar_create_event', arguments: {} }, executeTool),
  ).resolves.toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('has not been loaded') }],
  });
  await expect(run(invoke, { tool_name: 'mcp_mail_send' }, executeTool)).resolves.toMatchObject({
    isError: true,
    content: [{ text: expect.stringContaining('No on-demand connector tool is named') }],
  });
  expect(executeTool).not.toHaveBeenCalled();

  expect(await names('create calendar event')).toEqual([
    'mcp_calendar_create_event',
    'mcp_calendar_list_events',
    'mcp_github_create_issue',
  ]);
  expect((await names('mcp_github_create_issue mcp_wiki_page_7', 2)).sort()).toEqual([
    'mcp_github_create_issue',
    'mcp_wiki_page_7',
  ]);
  expect(await names('wiki', 20)).toHaveLength(20);
  await expect(run(search, { query: 'spreadsheet' })).resolves.toMatchObject({
    structuredContent: { tools: [], hint: expect.stringContaining('calendar, github, wiki') },
    details: { query: 'spreadsheet', hits: [] },
  });

  const input = { title: 'Review' };
  await expect(
    run(invoke, { tool_name: 'mcp_calendar_create_event', arguments: input }, executeTool),
  ).resolves.toEqual({
    content: [{ type: 'text', text: 'created' }],
    details: { source: 'calendar' },
    isError: false,
  });
  expect(executeTool).toHaveBeenCalledExactlyOnceWith('mcp_calendar_create_event', input);
});

it('lists servers with tool names within the catalog budget', () => {
  const prompt = toolDisclosurePrompt([
    ...connectors,
    ...Array.from({ length: 1_000 }, (_, index) => connector('drive', `file_${index}`, 'File')),
  ]);
  expect(prompt).toContain(
    '- calendar: 2 tools (mcp_calendar_create_event, mcp_calendar_list_events)',
  );
  expect(prompt).toMatch(/- drive: 1000 tools$/);
  expect(prompt).not.toContain('mcp_drive_file_0');
});

it('程序化工具调用开启时提示改为在 run_code 里搜索', () => {
  const tools = [connector('calendar', 'list_events', 'List events')];
  expect(toolDisclosurePrompt(tools)).toContain('then call mcp_invoke');
  const ptc = toolDisclosurePrompt(tools, false);
  expect(ptc).toContain('Inside run_code, call tools.tool_search');
  expect(ptc).not.toContain('mcp_invoke');
  expect(ptc).toContain('- calendar: 1 tools (mcp_calendar_list_events)');
});
