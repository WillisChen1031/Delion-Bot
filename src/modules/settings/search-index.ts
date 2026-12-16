import { settingsSectionLabels, shortcutActions, type SettingsSectionId } from './contract';

type SearchItem = [id: string, title: string, ...keywords: string[]];

const settingsSearchItems: Partial<Record<SettingsSectionId, SearchItem[]>> = {
  general: [
    ['desktop', '应用'],
    ['tray', '显示在菜单栏或系统托盘', 'tray'],
    ['open-at-login', '开机自启动', '登录', 'login', 'auto'],
    ['keepAwake', '保持唤醒', '睡眠', '电源'],
    ['notifications', '桌面通知', '系统通知'],
    ['notify-run-failed', '任务失败时提醒', '通知', 'agent', '错误'],
    ['notify-run-completed', '任务完成时提醒', '通知', 'agent', '目标', '自动化', '后台'],
    ['snooze', '暂停通知', '免打扰', '静音', 'snooze'],
    ['notify-progress', '子 Agent 和后台任务进度通知'],
    ['working-directory', '工作数据目录'],
    ['files', '文件'],
    ['new-file-tabs', '在新标签页打开文件', 'tabs'],
    ['word-wrap', '文件预览自动换行', 'word wrap'],
    ['conversation', '会话管理'],
    ['expandTrace', '默认展开执行过程'],
    ['showContext', '显示上下文窗口使用情况', 'token'],
    ['plainText', '纯文本编辑器', 'Markdown'],
    ['shell', 'Agent 命令 Shell', 'PowerShell', 'bash', 'cmd'],
    ['subagentLimit', '子 Agent 并发上限', 'subagent'],
    ['default-model', '默认模型', '新会话', 'default model'],
    [
      'default-permission',
      '默认权限',
      '权限模式',
      '自动批准',
      '请求批准',
      '完全访问',
      'permission',
    ],
    ['generateTitle', '自动生成标题'],
    ['preferences', '偏好设置'],
    ['send-key', '发送快捷键', 'Enter'],
    ['follow-up', '跟进消息行为', '排队', '立即发送', '插入'],
    ['autoCompact', '自动压缩上下文', 'compact'],
    ['keepRecentTokens', '保留近期内容', 'token'],
    ['retries', '自动重试次数', 'retry'],
    ['retryDelay', '首次重试等待时间', '退避'],
    ['retryAfterLimit', '服务端要求等待的上限', '限流', 'Retry-After', '重试'],
    ['goalRounds', '目标轮数上限', 'goal'],
    ['backgroundLimit', '单会话后台任务上限', '后台命令'],
    ['stopSubagents', '停止回答时停止后台子 Agent', 'subagent'],
    ['stopCommands', '停止回答时停止后台命令'],
    ['backgroundTimeout', '后台命令运行时长上限'],
    ['outputRateLimit', '命令输出速率上限', '熔断'],
    ['outputLimit', '命令输出总量上限', '熔断'],
    ['questions', '提问设置'],
    ['questionPolicy', '全局默认', '提问', '阻塞', '跳过'],
    ['goalQuestionPolicy', '目标模式', '提问', '阻塞', '跳过'],
    ['planQuestionPolicy', '计划模式', '提问', '阻塞', '跳过'],
    ['code-review', '代码审查', 'review'],
    ['review-mode', '审查方式', '当前会话', '子 Agent'],
    ['changes-card', '对话流审查卡片', '简约', '详细'],
    ['review-rules', '自定义审查准则'],
    ['nativeDelete', '使用原生删除工具', '文件删除', '回收站'],
    ['nav-entries', '导航入口', '侧栏', '隐藏', '显示', 'sidebar', 'nav'],
    ['nav-entry-sources', '资料'],
    ['nav-entry-schedule', '自动化任务'],
    ['nav-entry-sites', '网站'],
    ['nav-entry-connectors', '连接器'],
    ['check-update', '软件更新', '升级', '版本', '检查更新', 'update', 'upgrade'],
  ],
  appearance: [
    ['theme', '明暗模式', '主题', '深色', '浅色', '暗色', '夜间', 'dark', 'light', '跟随系统'],
    ['palette', '主题配色'],
    ['wallpaper', '壁纸', '背景图片', '窗口背景', '构图', 'wallpaper'],
    ['ui-font', '界面字体', 'font'],
    ['font-size', '字号', '文字大小'],
    ['code-font', '代码字体', '代码字号', 'font'],
    ['chat-width', '对话宽度'],
    ['accent', '强调色'],
    ['foreground', '前景色'],
    ['background', '背景色'],
    ['contrast', '页面对比度'],
    ['zoom', '页面缩放', '放大', '缩小', 'zoom'],
    ['icon', '应用图标', 'logo', 'icon'],
  ],
  shortcuts: [
    ['shortcut-send', '会话运行中', 'Ctrl+Enter', 'Ctrl+Shift+Enter', '插入', '排队'],
    ...shortcutActions.map<SearchItem>(({ id, label }) => [`shortcut-${id}`, label]),
  ],
  commands: [
    [
      'instruction',
      '自定义指令',
      '附加指令',
      '全局指令',
      '长期偏好',
      '人格',
      '风格',
      'instruction',
      '提示词',
      'prompt',
    ],
    ['about-you', '关于你'],
    ['use-memory', '使用记忆'],
    ['auto-memory', '自动整理记忆'],
    ['memory-model', '记忆模型'],
    ['memory-summary', '记忆摘要'],
    ['quick-commands', '快捷指令', '斜杠', '命令', 'command'],
  ],
  capabilities: [
    ['capability-read', '读取文件', 'read'],
    ['capability-write', '写入文件', 'write'],
    ['capability-edit', '编辑文件', 'edit'],
    ['capability-command', '执行命令', 'command'],
    ['capabilities-ptc', '程序化工具调用（PTC）', 'run_code', '启用程序化调用'],
    ['capability-save_run_code_script', '保存与复用脚本', 'save_run_code_script'],
    ['capability-grep', '搜索内容', 'grep'],
    ['capability-find', '查找文件', 'find'],
    ['capability-ls', '列出目录', 'ls'],
    ['capability-web_search', '联网搜索', 'web_search', '搜索服务'],
    ['capability-web_fetch', '读取网页', 'web_fetch'],
    ['capability-tool_search', '按需加载连接器工具', 'tool_search'],
    ['capability-task', '派发子 Agent', 'task', 'subagent'],
    ['capability-subagent-limit', '同时运行上限', '子 Agent', '并发', 'subagent'],
  ],
  storage: [
    ['storage-usage', '存储占用', '磁盘'],
    ['session-storage', '对话记录'],
    ['cache-usage', '缓存占用', '清理', '清除', '空间', '磁盘', 'cache'],
    ['auto-clean', '启动时清理网络缓存', '自动清理缓存'],
    ['other-storage', '其他应用数据'],
    ['data-directory', '应用数据目录'],
    ['backup', '本地备份', '导出'],
  ],
  sites: [
    ['sites-default-provider', '默认发布平台', '默认平台'],
    ['sites-credential-cloudflare', 'Cloudflare', 'API Token', 'Account ID', 'Workers'],
    ['sites-credential-netlify', 'Netlify', 'Token'],
    ['sites-credential-vercel', 'Vercel', 'Token', 'Team ID'],
    ['sites-credential-edgeone', 'EdgeOne 国际站', 'Token', '腾讯云', 'edgeone.ai'],
    ['sites-credential-edgeone-china', 'EdgeOne 中国站', 'Token', '腾讯云', '国内站'],
  ],
  workspace: [
    ['work-directory', '工作目录', '文件夹', '保存位置', '笔记位置', 'folder'],
    ['reset-layout', '布局重置', '分屏', '标签', 'reset'],
  ],
};

const sectionKeywords: Partial<Record<SettingsSectionId, string[]>> = {
  shortcuts: ['键位', '按键', '热键', 'shortcut', 'keybinding'],
  archived: ['全部删除', 'archive'],
  providers: ['llm', '供应商', '密钥', 'key', '推理'],
  capabilities: ['插件', '工具', '权限', 'tool', 'capability'],
  commands: ['插件'],
  skills: ['插件', 'skills'],
  remotes: ['服务器', 'remote'],
  sites: ['网站', '部署', '发布', '静态网站', '凭据', 'deploy', 'hosting'],
  about: ['更新', 'credits'],
  privacy: ['安全', 'privacy'],
  terms: ['免责', '许可', '开源', 'terms'],
};

export const settingsSectionSummaries: Record<SettingsSectionId, string> = {
  general: '应用、文件、会话管理、偏好设置、提问设置、代码审查、文件删除、通知、导航与软件更新',
  appearance:
    '主题配色、壁纸、界面字体、代码字体、对话宽度、强调色、前景色、背景色、页面对比度、缩放与图标',
  shortcuts: '查看与修改快捷键',
  storage: '存储占用、对话记录、自动清理缓存、应用数据目录与本地备份',
  providers: 'AI 模型与 API 提供商',
  capabilities: '内置 Agent 能力开关',
  commands: '全局指令、关于你、记忆与快捷指令',
  skills: '工作目录中的技能',
  workspace: '工作目录与布局',
  remotes: 'SSH 远程主机与连接',
  sites: '静态网站发布平台的凭据与默认平台',
  archived: '恢复或永久删除已归档对话',
  about: '版本信息',
  privacy: '数据存放与外发说明',
  terms: '使用本软件的责任划分',
};

export function settingsMatches(query: string) {
  const normalize = (value: string) => value.toLowerCase().replaceAll(/\s+/g, '');
  const keyword = normalize(query);
  const matches = (value: string) => normalize(value).includes(keyword);
  const results = new Map<SettingsSectionId, SearchItem[]>();
  for (const section of Object.keys(settingsSectionLabels) as SettingsSectionId[]) {
    const items = settingsSearchItems[section]?.filter(([, ...terms]) => terms.some(matches)) ?? [];
    if (
      items.length ||
      matches(settingsSectionLabels[section]) ||
      matches(settingsSectionSummaries[section]) ||
      sectionKeywords[section]?.some(matches)
    ) {
      results.set(section, items);
    }
  }
  return results;
}
