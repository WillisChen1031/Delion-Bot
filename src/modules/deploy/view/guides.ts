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
}

const edgeoneCam: Permission = {
  name: '子账号的 Makers 权限',
  need: '用子账号时',
  why: '主账号默认有全部权限。子账号或协作者要管理员授予 QcloudTEOFullAccess，或包含创建、修改 Makers 资源的自定义策略，才能进控制台创建 Token；要从这里删除网站，自定义策略还需要删除权限。',
};

const edgeoneToken: Permission = {
  name: 'Makers API Token',
  need: '必需',
  why: 'Token 没有权限选项，能管理它所在空间里的全部 Makers 项目，应用用它创建、更新和删除自己发布的项目。',
};

export const guides: Record<SiteProvider, Guide> = {
  cloudflare: {
    summary: '需要 Workers 脚本「编辑」权限的 API Token，Account ID 会自动读取。',
    permissions: [
      {
        name: '帐户 › Workers 脚本 › 编辑',
        need: '必需',
        why: '创建、更新和删除 Worker，上传网站文件，打开 workers.dev 地址。只选「读取」发布不了。',
      },
      {
        name: '帐户 › 帐户设置 › 读取',
        need: '可选',
        why: '只用来自动读出 Account ID。不加的话，在下面手动填 Account ID。',
      },
    ],
    steps: [
      '第一次用 Workers 的账号，先在 Cloudflare 控制台打开一次 Workers & Pages，确认页面上已分配 workers.dev 子域名。',
      '点上面的「前往 Cloudflare 创建 Token」打开「创建令牌」页面，令牌名称和 Workers 脚本「编辑」权限已经预填好。',
      '在「策略」里保留「包括」，帐户选「所有帐户」，或只选要发布到的那个帐户。',
      '想自动读出 Account ID，还要有帐户设置「读取」。没有预选上的话，在「搜索权限组」里搜「帐户设置」，选「读取」。',
      'IP 限制和有效期按需设置。设了有效期，到期后要回来更换 Token。',
      '继续到摘要页，确认后创建令牌，复制显示的令牌，它只显示这一次。',
      '回到这里粘贴。读不到 Account ID 时，到 Workers & Pages 页面右侧的 Account Details 复制。',
    ],
  },
  netlify: {
    summary: 'Personal access token 不分权限，网站会建在你的默认团队里。',
    permissions: [
      {
        name: '账号的全部权限',
        need: '必需',
        why: 'Netlify 的个人 Token 没有权限范围可选，等于你本人登录。应用只用它创建、更新和删除自己发布的项目。',
      },
      {
        name: '团队里的 Owner 角色',
        need: '删除时',
        why: 'Developer 也能发布和更新网站，但只有 Owner 能删除。',
      },
      {
        name: 'Allow access to my SAML-based Netlify team',
        need: '可选',
        why: '只有团队用 SAML 单点登录时才需要勾选。',
      },
    ],
    steps: [
      '点上面的「前往 Netlify 创建 Token」打开 Netlify 的 User settings › Applications › Personal access tokens。',
      '点 New access token，填一个认得出的描述，例如 Delion Bot。',
      '团队用 SAML 登录时，勾选 Allow access to my SAML-based Netlify team。',
      '在 Expiration 选有效期，到期后要回来更换 Token。',
      '点 Generate token，复制 Token，离开页面后就看不到了。',
      '回到这里粘贴。修改 Netlify 密码会让所有 Personal access token 失效，到时需要重新添加。',
    ],
  },
  vercel: {
    summary: 'Scope 选 Full Account 或一个团队，不要选单个项目。',
    permissions: [
      {
        name: 'Scope：Full Account，或一个团队的 All Projects',
        need: '必需',
        why: 'Vercel 的 Token 没有更细的权限。只限单个项目的 Token 不能新建项目，也读不到账号信息，保存时会验证失败。',
      },
      {
        name: '团队里的 Owner 或 Member 角色',
        need: '发布到团队时',
        why: 'Developer 默认不能新建项目，也不能直接发布到生产环境，要团队给它加上 Create Project 和 Full Production Deployment。个人账号没有这个限制。',
      },
    ],
    steps: [
      '点上面的「前往 Vercel 创建 Token」打开 Vercel 的 Account Settings › Tokens。',
      '在创建 Token 的表单里填名称，例如 Delion Bot。',
      'Scope 选 Full Account，或选要发布到的团队并保持 All Projects。',
      'Expiration 选有效期，到期后要回来更换 Token。',
      '点 Create Token，复制 Token，它只显示这一次。',
      '回到这里粘贴。Full Account Token 要发布到默认团队以外的团队时，再填 Team ID。',
    ],
  },
  edgeone: {
    summary: '在国际站 Makers 控制台的 API Token 标签页创建，中国站的 Token 不能用。',
    permissions: [edgeoneToken, edgeoneCam],
    steps: [
      '用腾讯云国际站账号登录，点上面的「前往 EdgeOne 国际站 创建 Token」打开 Makers 控制台。第一次使用要先开通 Makers。',
      '切换到 API Token 标签页，点 Create API Token。',
      '填 Token description，例如 Delion Bot，选过期时间（1 天到 1 年），点 Submit。',
      '复制生成的 Token，到期后要回来更换。',
      '回到这里粘贴，选好加速区域后验证保存。',
    ],
  },
  'edgeone-china': {
    summary: '在中国站 Makers 控制台的 API Token 标签页创建，国际站的 Token 不能用。',
    permissions: [edgeoneToken, edgeoneCam],
    steps: [
      '用腾讯云中国站账号登录，点上面的「前往 EdgeOne 中国站 创建 Token」打开 Makers 控制台的 API Token 标签页。第一次使用要先开通 Makers。',
      '点「创建 API Token」。',
      '填写「Token 描述」，例如 Delion Bot，选「过期时间」（1 天到 1 年），点「提交」。',
      '复制生成的 Token，到期后要回来更换。',
      '回到这里粘贴，选好加速区域后验证保存。',
    ],
  },
};
