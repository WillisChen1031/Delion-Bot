# 网站发布端到端测试工具

这个目录用来在真正构建出来的 Delion Bot 上跑「网站发布」的端到端测试，不改产品代码，也不在产品里加测试开关。它有两种模式：

- **假平台模式**（`HARNESS_MODE=fake`，默认）：启动器把主进程发往 Cloudflare、Netlify、Vercel、EdgeOne 的 HTTPS 请求接到本目录 `fakes/` 里的本地假接口，其他平台域名一律返回 503，不会有请求到达真实平台。脚本化的假模型按聊天里的指令调用 `site_deploy`、`site_list`、`site_delete`。`run-fake.ts` 自动逐条跑完需求并输出结果表和截图。
- **真实平台模式**（`HARNESS_MODE=live`）：不改写任何请求，用指定资料目录里已经保存的凭据直接发布到真实平台。只有假模型是脚本化的，它只做聊天里写明的那一步，不会删除网站。

凭据只通过应用的「设置 › 网站发布」界面保存，本目录的任何脚本都不读取、不打印、不保存真实 Token。假平台模式里用的都是明显假造的 Token（见下文）。

## 准备

需要 Node 24 或更新版本和 pnpm。在仓库根目录：

```sh
pnpm install
pnpm build
```

每次切换到新的提交都要重新 `pnpm build`，启动器加载的是 `out/main/index.cjs`。

## 文件

- `launch.cjs`：Electron 启动器。读 `HARNESS_MODE`、`DELION_TEST_HOME`（资料目录）、`CDP_PORT`（远程调试端口）、`PLATFORM_LOG`、`PLATFORM_STATE`、`MOCK_BASE_URL`。启动后如资料里没有名为 `mock` 的模型服务商，就加一个指向假模型的服务商。
- `mock-model.ts`：OpenAI 兼容的假模型服务，默认端口 18765。
- `stage.ts`：在聊天的工作目录里放测试网站。
- `cdp.ts`：通过远程调试端口操作应用界面的小工具，`run-fake.ts` 用它；也能在命令行单独用。
- `run-fake.ts`：假平台模式的自动测试，逐条记录通过与否和证据。
- `fakes/`：四个平台的本地假接口，单测在 `test/modules/deploy/main/harness-fakes.test.ts`。`fakes/sites.cjs` 扮演发布出去的网站本身，应用发布后不带登录打开网址确认谁能打开时由它应答：Netlify 名字以 `private-` 开头的项目返回 401（项目私有），Vercel 带 `-fake-team` 的部署地址跳转到 Vercel 登录，EdgeOne 中国站默认域名（假接口里是 `.edgeone.cool`）没有预览签名时返回 401，其余都能打开。EdgeOne 国际站默认域名（`.edgeone.app`）在这里能直接打开，用来测「先按文档记为只能用预览链接，实际打开成功再改为任何人能打开」这一支；真实国际站以发布后的检查结果为准。`fakes/dns.cjs` 模拟以 `.harness.test` 结尾的自定义域名能否打开，域名部分的单测在 `test/modules/deploy/main/domains/harness.test.ts`。

## 假平台模式

开三个终端，都在仓库根目录。

终端一，假模型（`MOCK_FAKE_CASES=1` 打开只在假平台模式里用的两条：让模型删除网站，和代码审查里的只读探测）：

```sh
mkdir -p /tmp/delion-site-harness
MOCK_FAKE_CASES=1 node scripts/site-deploy-harness/mock-model.ts
```

终端二，应用（资料目录要从空的开始，`run-fake.ts` 会检查初始状态）：

```sh
rm -rf /tmp/delion-site-harness/profile
CDP_PORT=9333 DELION_TEST_HOME=/tmp/delion-site-harness/profile \
  node_modules/.bin/electron scripts/site-deploy-harness/launch.cjs .
```

Linux 无界面环境里在前面加 `xvfb-run -a -s "-screen 0 1440x900x24"`，并在 `launch.cjs` 后面加 `--no-sandbox`。

终端三，等应用打印 `Mock model provider ready` 后：

```sh
CDP_PORT=9333 node scripts/site-deploy-harness/run-fake.ts
```

结果写到 `/tmp/delion-site-harness/results/results.md`、`results.json` 和 `shots/`。可以用 `HARNESS_ONLY=A,H` 只跑部分分组；同时设 `HARNESS_MERGE=1` 时，这次的结果按编号并进已有的结果表，截图接着编号。后面的分组依赖前面分组保存的凭据和发布的网站，单独跑时先跑 A。

| 分组 | 内容                                                                                                                                                        |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A    | 设置 › 网站发布：五个平台（EdgeOne 分国际站和中国站）、错误 Token 不保存、只调用只读接口、第一个保存的平台成为默认、权限不全的 Token 照样保存并列出缺的权限 |
| H    | deploy-site 技能和 site_deploy 工具说明                                                                                                                     |
| B    | 权限：计划模式、请求批准、自动批准、完全访问、敏感内容扫描；自动批准下删除网站先确认，完全访问下直接删除                                                    |
| C    | 目录校验顺序、忽略规则、POSIX 路径、Netlify 不支持的文件名                                                                                                  |
| L    | 文件数与体积上限                                                                                                                                            |
| E    | 每个平台的首次发布、存下的地址和谁能打开、原地更新、同名冲突（平台上已有、本机已登记）、无效 Token、超额、服务端错误、超时                                  |
| P    | 确认卡片上的公开范围：Netlify 私有项目、更新时写上次确认到的情况、EdgeOne 中国站预览链接、Vercel 正式地址                                                   |
| D    | 默认平台                                                                                                                                                    |
| N    | 自定义域名：先查账号里的域名、确认卡片、拒绝不触达平台、各平台绑定后的解析记录、加好记录后再查变为已生效、网站页对话框                                      |
| G    | 网站页面：列表、谁能打开、复制链接和预览链接、更新、删除                                                                                                    |
| M    | 移除凭据后的默认平台、更新与删除对话框里的提示                                                                                                              |
| R    | 资料库的网站筛选                                                                                                                                            |
| V    | 代码审查只读                                                                                                                                                |
| I    | 在资料目录和日志里查找假 Token 是否泄漏                                                                                                                     |

假平台日志：`/tmp/delion-site-harness/platform.log`（每个请求一行，只记是否带了 Authorization，不记内容），平台状态：`platform-state.json`，假模型日志：`mock-model.log`，模型收到的完整请求：`model-requests.jsonl`。

假凭据：Cloudflare `cf-harness-token-7Q2W`（Account ID `harness-account-9K`），Netlify `nf-harness-token-4R8T`，Vercel `vc-harness-token-6Y1U`，EdgeOne `eo-harness-token-3P5S`。以 `bad-token` 结尾的 Token 会被假接口拒绝。权限不全的假 Token：Cloudflare `cf-harness-no-workers-5H`（没有 Workers 和区域权限），Vercel `vc-harness-developer-2M`（团队里是 Developer），Netlify `nf-harness-not-owner-6J`（不是团队 Owner）。

假域名：Cloudflare 账号里有已生效的 `cf.harness.test` 和未生效的 `waiting.harness.test`；Netlify DNS 里有 `nf.harness.test`；Vercel 账号里有 DNS 在 Vercel 的 `vc.harness.test` 和 DNS 在别处的 `outside.harness.test`，`claimed.harness.test` 下的域名要先加 TXT 验证；EdgeOne 中国站加速区域含中国大陆时只接受 `beian.harness.test` 下的域名（模拟已备案）。DNS 在平台上的域名绑定后马上能打开；要手动加记录的域名在绑定后 `HARNESS_DNS_DELAY_MS`（默认 8000）毫秒内打不开，之后才能打开，模拟用户加好记录、解析生效。

假接口按项目名改变行为：Netlify 的 `private-*` 对访客返回 401，Vercel 的 `locked-*` 用 All Deployments 保护；`already-there` 已被占用，`err-quota` 超额，`err-server` 服务端 500，`err-timeout` 不响应，`err-badtoken` 部署时 Token 失效（名字后面可以加后缀，例如 `err-quota-vercel`）。

## 真实平台模式（在 Mac 上用已有的测试资料）

真实平台模式会把测试页面公开发布到你自己的平台账号上。凭据要事先在这个测试资料里的「设置 › 网站发布」保存好，下面的命令不会碰到 Token。

在仓库根目录先拉取并构建：

```sh
git fetch origin
git checkout test/site-deploy-harness
git pull --ff-only
pnpm install
pnpm build
```

终端一，假模型（不要设置 `MOCK_FAKE_CASES`，这样模型不能删除网站）：

```sh
MOCK_LOG=/tmp/delion-site-deploy.jQaC/live/mock-model.log \
  node scripts/site-deploy-harness/mock-model.ts
```

终端二，应用，用已有的资料目录，凭据会保留：

```sh
HARNESS_MODE=live DELION_TEST_HOME=/tmp/delion-site-deploy.jQaC/profile CDP_PORT=9333 \
  node_modules/.bin/electron scripts/site-deploy-harness/launch.cjs .
```

启动后应看到 `Harness mode: live` 和 `Live mode: requests go to the real platforms…`。

在应用里新建聊天，模型选 `mock` › `mock-model`，权限模式按要测的情况选（建议「请求批准」，每次发布都会弹确认卡片）。然后：

1. 发送 `#READY`，聊天的工作目录就建好了。
2. 终端三运行 `DELION_TEST_HOME=/tmp/delion-site-deploy.jQaC/profile node scripts/site-deploy-harness/stage.ts live`。它在最新的聊天目录里放三个网站：
   - `live-site`：`index.html` 里只有「Delion Bot 发布测试」和时间，加一张小图 `logo.png`、`about/index.html`、一个含假配置的 `.env`（应被忽略）和一个指向工作区外的符号链接 `outside-link`（应被跳过）。
   - `live-site-v2`：同样结构，文字改成「Delion Bot 发布测试（已更新）」，用来测原地更新。
   - `live-secret`：页面里有一个明显假造的 GitHub Token 形状字符串，用来测敏感内容扫描。
3. 每个平台各测一遍，`<平台>` 是 `cloudflare`、`netlify`、`vercel`、`edgeone`（EdgeOne 国际站）或 `edgeone-china`（EdgeOne 中国站），`<名字>` 用一个新的项目名，例如 `delion-check-` 加几个随机字母：
   - `#NEW <平台> <名字>`：首次发布 `live-site`。确认卡片上应显示平台、新建、文件数 3、总大小和「公开范围」。工具结果里的 `url` 要用没登录的浏览器（或无痕窗口）打开一次，和 `access.kind` 对照：`public` 应能直接打开；`restricted` 打不开，`access.note` 写明去哪里改；EdgeOne 中国站是 `preview`，结果里另有 `previewUrl` 和 `previewExpiresAt`，默认域名本身返回 401，预览链接能打开。Vercel 的 `url` 应是 `<名字>.vercel.app` 这样的正式地址，`deploymentUrl` 才是带团队名的部署地址（要登录）。
   - `#UPDATE <平台> <名字>`：先查登记，再按 siteId 把 `live-site-v2` 发布到同一个网站。
   - `#LIST`：列出登记的网站和平台配置。
   - `#NEW <平台> <名字> live-secret`：应弹出「公开发布网站（含疑似敏感内容）」，选拒绝。
   - 同名冲突：`#NEW <平台> <已存在的名字>`。用上面第一步用过的名字时，应被拒绝并给出本机登记的 siteId；用只在平台上有、本机没登记的名字时，应说本机没有它的发布记录，请换名字。
   - 错误 Token：在「设置 › 网站发布」里更换成一个错误的值，应在保存前被拒绝，原来的凭据不变。
4. 在「网站」页面检查列表、每行的「谁能打开」、打开链接、复制链接（EdgeOne 中国站是「打开预览链接」「复制预览链接」，每次重新签一个约 3 小时有效的链接），然后从这里删除测试网站，选择连同平台上的项目一起删除。

假模型只认下面这些指令，每条只做写明的那一步：

| 指令                                       | 做什么                                                                         |
| ------------------------------------------ | ------------------------------------------------------------------------------ |
| `#READY`                                   | 回复一句话，让应用建好聊天目录                                                 |
| `#TOOLS`                                   | 报告本轮提供了哪些工具，run_code 里有没有 site_deploy                          |
| `#SKILL`                                   | 读取 deploy-site 技能并原样报告                                                |
| `#LIST`                                    | 调用 site_list                                                                 |
| `#NEW <平台\|default> <名字> [目录] [spa]` | 调用 site_deploy 新建网站，目录默认 `live-site`；`default` 表示不指定平台      |
| `#UPDATE <平台\|any> <名字> [目录]`        | 调用 site_list 找到网站，再按 siteId 调用 site_deploy，目录默认 `live-site-v2` |
| `#DELETE <平台\|any> <名字>`               | 只在 `MOCK_FAKE_CASES=1` 时调用 site_delete，否则拒绝                          |
| `#DOMAINS <平台\|any> <名字>`              | 调用 site_domain_options，查账号里的域名和怎么绑                               |
| `#BIND <平台\|any> <名字> <域名>`          | 调用 site_domain_bind                                                          |
| `#DOMAINSTATUS <平台\|any> <名字>`         | 调用 site_domain_status，再查一次已绑定域名                                    |

## 用 cdp.ts 单独操作界面

```sh
CDP_PORT=9333 node scripts/site-deploy-harness/cdp.ts text
CDP_PORT=9333 node scripts/site-deploy-harness/cdp.ts click 网站
CDP_PORT=9333 node scripts/site-deploy-harness/cdp.ts shot /tmp/page.png
CDP_PORT=9333 node scripts/site-deploy-harness/cdp.ts invoke deploy:sites
```
