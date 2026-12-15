import { settingsSectionLabels, type SettingsSectionId } from './contract';

export interface SettingsSearchItem {
  id: string;
  section: SettingsSectionId;
  title: string;
  keywords: string[];
}

const settingsSearchItems: SettingsSearchItem[] = [
  {
    id: 'desktop',
    section: 'general',
    title: '应用',
    keywords: [
      '菜单栏',
      '系统托盘',
      '保持唤醒',
      '睡眠',
      '电源',
      '桌面通知',
      '进度通知',
      '数据目录',
      'tray',
    ],
  },
  {
    id: 'files',
    section: 'general',
    title: '文件',
    keywords: ['新标签页', '文件预览', '自动换行', 'word wrap', 'tabs'],
  },
  {
    id: 'nav-entries',
    section: 'general',
    title: '导航入口',
    keywords: ['通用', '侧栏', '导航', '入口', '隐藏', '显示', 'sidebar', 'nav'],
  },
  {
    id: 'open-at-login',
    section: 'general',
    title: '开机自启动',
    keywords: ['通用', '自启动', '开机', '启动', 'login', 'auto'],
  },
  {
    id: 'notify-run-failed',
    section: 'general',
    title: '任务失败时提醒',
    keywords: ['通知', '任务', '失败', 'agent', '提醒', '错误'],
  },
  {
    id: 'notify-run-completed',
    section: 'general',
    title: '任务完成时提醒',
    keywords: ['通知', '任务', '完成', 'agent', '提醒', '目标', '自动化', '后台'],
  },
  {
    id: 'snooze',
    section: 'general',
    title: '暂停通知',
    keywords: ['通知', '暂停', '免打扰', '静音', 'snooze'],
  },
  {
    id: 'check-update',
    section: 'general',
    title: '软件更新',
    keywords: ['通用', '更新', '升级', '版本', '检查更新', 'update', 'upgrade'],
  },
  {
    id: 'cache-usage',
    section: 'storage',
    title: '缓存占用',
    keywords: ['缓存', '清理', '清除', '空间', '占用', '磁盘', 'cache'],
  },
  {
    id: 'theme',
    section: 'appearance',
    title: '主题',
    keywords: ['外观', '深色', '浅色', '暗色', '夜间', 'dark', 'light'],
  },
  {
    id: 'wallpaper',
    section: 'appearance',
    title: '壁纸',
    keywords: ['背景图片', '窗口背景', '构图', 'wallpaper'],
  },
  {
    id: 'zoom',
    section: 'appearance',
    title: '页面缩放',
    keywords: ['外观', '缩放', '放大', '缩小', 'zoom'],
  },
  {
    id: 'font-size',
    section: 'appearance',
    title: '字号',
    keywords: ['外观', '字号', '文字大小', '字体', 'font'],
  },
  {
    id: 'icon',
    section: 'appearance',
    title: '应用图标',
    keywords: ['外观', '图标', 'logo', 'icon'],
  },
  {
    id: 'shortcuts',
    section: 'shortcuts',
    title: '快捷键',
    keywords: ['快捷键', '键位', '按键', '热键', 'shortcut', 'key', 'keybinding'],
  },
  {
    id: 'work-directory',
    section: 'workspace',
    title: '工作目录',
    keywords: ['工作区', '目录', '文件夹', '保存位置', '笔记位置', 'folder'],
  },
  {
    id: 'reset-layout',
    section: 'workspace',
    title: '布局重置',
    keywords: ['工作区', '布局', '重置', '分屏', '标签', 'reset'],
  },
  {
    id: 'archived-chats',
    section: 'archived',
    title: '已归档对话',
    keywords: ['归档', '恢复', '对话', '永久删除', '全部删除', 'archive'],
  },
  {
    id: 'providers',
    section: 'providers',
    title: '模型服务',
    keywords: ['模型', 'llm', 'ai', 'api', '提供商', '供应商', '密钥', 'key', '推理'],
  },
  {
    id: 'conversation',
    section: 'general',
    title: '会话管理',
    keywords: [
      '默认展开执行过程',
      '上下文窗口',
      '纯文本编辑器',
      'Markdown',
      'Agent 命令 Shell',
      'PowerShell',
      '发送快捷键',
      '跟进消息行为',
      '排队',
      '立即发送',
      'Enter',
      '全局默认',
      '目标模式',
      '阻塞',
      '跳过',
      '原生删除',
      '默认模型',
      '新会话',
      '权限模式',
      '计划模式',
      '自动批准',
      '请求批准',
      '自动生成标题',
      '自动压缩',
      '上下文',
      '保留',
      '重试',
      '限流',
      '退避',
      'Retry-After',
      '目标轮数',
      '后台命令',
      '运行时长',
      '命令输出',
      '熔断',
      '子 Agent',
      '并发',
      '停止',
      'default model',
      'permission',
      'retry',
      'goal',
      'subagent',
      'compact',
      'token',
    ],
  },
  {
    id: 'code-review',
    section: 'general',
    title: '代码审查',
    keywords: [
      '审查方式',
      '当前会话',
      '子 Agent',
      '审查卡片',
      '简约',
      '详细',
      '审查准则',
      'review',
    ],
  },
  {
    id: 'capabilities',
    section: 'capabilities',
    title: '内置能力',
    keywords: [
      '插件',
      '能力',
      '工具',
      '开关',
      '权限',
      'tool',
      'capability',
      '子 Agent',
      '并发',
      'subagent',
      '联网',
      '搜索',
      'web',
    ],
  },
  {
    id: 'commands',
    section: 'commands',
    title: '个性化',
    keywords: [
      '关于你',
      '记忆',
      '个性化',
      '插件',
      '指令',
      '提示词',
      'prompt',
      '斜杠',
      '命令',
      'command',
    ],
  },
  {
    id: 'instruction',
    section: 'commands',
    title: '自定义指令',
    keywords: ['插件', '指令', '附加指令', '全局指令', '长期偏好', '人格', '风格', 'instruction'],
  },
  {
    id: 'skills',
    section: 'skills',
    title: 'Skills',
    keywords: ['插件', 'skills', '技能'],
  },
  {
    id: 'remote-connections',
    section: 'remotes',
    title: '远程连接',
    keywords: ['远程', 'ssh', '主机', '服务器', '连接', 'remote'],
  },
  { id: 'about', section: 'about', title: '关于', keywords: ['版本', '更新', 'credits', '关于'] },
  {
    id: 'privacy',
    section: 'privacy',
    title: '隐私条款',
    keywords: ['隐私', '数据', '安全', '条款', 'privacy'],
  },
  {
    id: 'terms',
    section: 'terms',
    title: '使用条款',
    keywords: ['条款', '责任', '免责', '许可', '开源', 'terms'],
  },
];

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
  archived: '恢复或永久删除已归档对话',
  about: '版本信息',
  privacy: '数据存放与外发说明',
  terms: '使用本软件的责任划分',
};

export function settingsSectionsMatching(query: string): SettingsSectionId[] {
  const keyword = query.trim().toLowerCase();
  const sections = Object.keys(settingsSectionLabels) as SettingsSectionId[];
  return sections.filter((section) => {
    const items = settingsSearchItems.filter((item) => item.section === section);
    const haystack = [
      settingsSectionLabels[section],
      settingsSectionSummaries[section],
      ...items.flatMap((item) => [item.title, ...item.keywords]),
    ]
      .join(' ')
      .toLowerCase();
    return !keyword || haystack.includes(keyword);
  });
}
