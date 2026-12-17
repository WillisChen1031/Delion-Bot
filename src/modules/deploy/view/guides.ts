import type { SiteProvider } from '../contract';

export interface Permission {
  name: string;
  need: string;
  why: string;
}

export interface Guide {
  summary: string;
  permissions: Permission[];
  steps: string[];
  access?: string;
}

const edgeonePermissions: Permission[] = [
  {
    name: 'API Token',
    need: '必需',
    why: '没有权限可选，能管理所在空间的全部 Makers 项目。',
  },
  {
    name: '子账号授权',
    need: '用子账号时',
    why: '要管理员授予 QcloudTEOFullAccess；用自定义策略的话，删除网站还要删除权限。',
  },
];

export const guides: Record<SiteProvider, Guide> = {
  cloudflare: {
    summary: '需要 Workers 脚本「编辑」权限的 API Token，Account ID 会自动读取。',
    permissions: [
      { name: 'Workers 脚本 · 编辑', need: '必需', why: '上传、更新和删除网站。' },
      { name: '帐户设置 · 读取', need: '可选', why: '只用来自动读出 Account ID，不加就手动填。' },
      { name: '区域 · 读取', need: '绑定域名时', why: '查出账号里有哪些域名可以绑。' },
      { name: 'Workers 路由 · 编辑', need: '绑定域名时', why: '把选中的域名绑到网站上。' },
    ],
    steps: [
      '点上面的按钮，「创建令牌」页面已填好名称和两条策略，不用再勾：「帐户 策略」是所有帐户的 Workers 脚本编辑和帐户设置读取，「区域 策略」是所有区域的 Workers 路由编辑和区域读取。',
      '「令牌过期时间」默认「无过期时间」，按需改。',
      '拉到底点「继续以显示摘要」，再点「创建令牌」，复制令牌（只显示一次）粘贴到下面。',
    ],
    access: 'workers.dev 网址默认公开，任何人都能打开。',
  },
  netlify: {
    summary: 'Personal access token 不能选权限，等同你本人登录。',
    permissions: [
      {
        name: 'Personal access token',
        need: '必需',
        why: '没有权限可选，应用只用它管理自己发布的网站。',
      },
      { name: '团队 Owner 角色', need: '删除时', why: 'Developer 能发布，只有 Owner 能删除网站。' },
    ],
    steps: [
      '点上面的按钮，直接打开「Create a new personal access token」。',
      '「Description of your token」填个名称；「Expiration」默认 7 days，到期要重建，可选 30、60、90 days 或 No expiration。团队用 SAML 登录时会多一个 SAML 选项，要勾上。点 Generate token。',
      '复制 Token（离开页面就看不到了），粘贴到下面。',
    ],
    access:
      '2026 年 7 月 28 日以后创建的团队，新网站默认私有，访客打不开。到 Team settings › General › Visitor access，点 Edit settings，Default project visibility 选 Public 后 Save。这只管之后新建的网站，已经发布的要在网站自己的 Visitor access 里改成公开。',
  },
  vercel: {
    summary: 'Token 的 Scope 选 Full Account 或一个团队，不能只选单个项目。',
    permissions: [
      {
        name: 'Scope：Full Account，或团队的 All Projects',
        need: '必需',
        why: 'Vercel 不能细分权限；只限一个项目的 Token 建不了新项目。',
      },
      {
        name: '团队 Owner 或 Member 角色',
        need: '发布到团队时',
        why: 'Developer 要团队另加 Create Project 和 Full Production Deployment。',
      },
    ],
    steps: [
      '点上面的按钮打开 Tokens 页面，点右上角 Create Token。',
      '「Token Name」填个名称；「Scope」选 Full Account，或选团队再选 All Projects；「Expiration」选个日期，点 Create Token。',
      '复制 Token（只显示一次），粘贴到下面。',
    ],
    access:
      '正式域名（如 项目名.vercel.app）任何人都能打开，带随机后缀的部署地址要登录 Vercel，分享用正式域名。团队的 Deployment Protection 选了 All Deployments 的话正式域名也要登录，改回 Standard Protection 就行。',
  },
  edgeone: {
    summary: '在国际站 Makers 控制台的 API Token 页创建，中国站的 Token 不能用。',
    permissions: edgeonePermissions,
    steps: [
      '用国际站账号点上面的按钮打开 Makers 控制台，切到 API Token。第一次用要先开通 Makers。',
      '点 Create API Token，填 Token description，选有效期，点 Submit。',
      '复制 Token 粘贴到下面，再选加速区域。',
    ],
  },
  'edgeone-china': {
    summary: '在中国站 Makers 控制台的 API Token 页创建，国际站的 Token 不能用。',
    permissions: edgeonePermissions,
    steps: [
      '用中国站账号点上面的按钮，直接打开 Makers「设置」里的「API Token」列表。第一次用要先开通 Makers。',
      '点「创建 API Token」，填「Token 描述」，选「过期时间」，点「提交」。',
      '复制 Token 粘贴到下面，再选加速区域。',
    ],
  },
};

const previewOnly =
  '默认域名不能直接打开（返回 401），只能用预览链接，3 小时后失效，在「网站」页打开或复制时会重新生成。要长期公开，绑定已完成工信部备案的自定义域名。';

export const edgeoneAreaNotes = {
  global: previewOnly,
  overseas: '中国大陆以外能直接打开默认域名，大陆网络返回 401。绑定自定义域名不用备案。',
  mainland: previewOnly,
} as const;
