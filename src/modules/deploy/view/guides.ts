import type { EdgeOneProvider, SiteProvider } from '../contract';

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
  caveat?: string;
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

const certificatePermissions: Permission[] = [
  {
    name: 'teo:DescribeHostCertificates',
    need: '必需',
    why: '只读：查域名现在的证书状态，保存密钥时也用它检查权限。',
  },
  {
    name: 'teo:ModifyHostsCertificate',
    need: '必需',
    why: '给「只差 HTTPS 证书」的域名申请并部署 EdgeOne 免费证书。你自己上传的证书不会被替换。',
  },
  {
    name: '资源范围',
    need: '可选',
    why: '策略里的 "*" 是这个账号下所有 EdgeOne 站点。只想授权一个站点，就把它换成 qcs::teo::uin/主账号 ID:zone/站点 ID（站点 ID 形如 zone-xxxx，在 EdgeOne 控制台的站点列表里）。',
  },
];

const untested =
  'Pages 项目的自定义域名能不能这样申请证书还没实测；申请不了时，状态里会说明原因，并提示到控制台「域名管理」手动申请。';

export const certificateKeyGuides: Record<EdgeOneProvider, Guide> = {
  'edgeone-china': {
    summary:
      '可选。填了以后，自定义域名到「只差 HTTPS 证书」时，Delion Bot 会用它自动申请 EdgeOne 免费证书。建议用只有这两个权限的子用户密钥，不要用主账号密钥。',
    permissions: certificatePermissions,
    steps: [
      '点上面的按钮打开腾讯云「访问管理」，左侧选「策略」，点「新建自定义策略」，选「按策略语法创建」，模板选「空白模板」，点「下一步」。',
      '「策略名称」填 DelionBotEdgeOneCertificate。点下面的「复制权限策略」，把「策略内容」里原有的内容全部换成复制的这段，点「完成」。',
      '左侧选「用户」›「用户列表」，点「新建用户」，选「自定义创建」，类型选「可访问资源并接收消息」，点「下一步」。',
      '填「用户名」，「访问方式」只勾「编程访问」，点「下一步」。',
      '在策略列表里搜 DelionBotEdgeOneCertificate 并勾上，点「下一步」，再点「完成」。',
      '复制页面上的 SecretId 和 SecretKey（SecretKey 只在这里显示一次），粘贴到下面。',
    ],
    caveat: untested,
  },
  edgeone: {
    summary:
      '可选。填了以后，自定义域名到「只差 HTTPS 证书」时，Delion Bot 会用它自动申请 EdgeOne 免费证书。要用国际站账号的密钥，建议用只有这两个权限的子用户。',
    permissions: certificatePermissions,
    steps: [
      '用国际站账号点上面的按钮打开「CAM」，左侧选「Policies」，点「Create Custom Policy」，选「Create by Policy Syntax」，模板选「Blank Template」，点「Next」。',
      '「Policy Name」填 DelionBotEdgeOneCertificate。点下面的「复制权限策略」，把「Policy Content」里原有的内容全部换成复制的这段，点「Complete」。',
      '左侧选「Users」›「User List」，点「Create User」，选「Custom Creation」，类型选可访问资源的那一项，点「Next」。',
      '填用户名，访问方式只勾「Programmatic Access」，点「Next」。',
      '在策略列表里搜 DelionBotEdgeOneCertificate 并勾上，点「Next」，再点「Complete」。',
      '复制页面上的 SecretId 和 SecretKey（SecretKey 只在这里显示一次），粘贴到下面。',
    ],
    caveat: untested,
  },
};
