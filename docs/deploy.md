# 静态网站部署：平台事实

本页记录 Delion Bot 接入的四个静态网站平台的部署接口、鉴权方式、所需权限、限额、限速、错误与重试语义。EdgeOne 的国际站和中国站账号、Token 互不相通，在设置里是两个独立的平台，共五个入口。适配器代码按本页实现；平台改了接口，先改本页，再改适配器。

Delion Bot 不提供托管、官方部署或官方 CDN。网站发布到用户自己的平台账号，凭据由用户自行申请并保存在本机（见[产品边界](what-we-not-do.md)）。

> 验收状态：四个平台的真机发布、原地更新、删除与中国大陆直连可达性**尚未验收**。本页内容来自官方文档与官方开源工具，单测只用录制的响应，不连网络。真机结果补录在[验收记录](#验收记录)。

## 通用规则

- 只部署静态文件，不支持 SSR、服务端运行时或 Serverless 函数。
- 目录校验顺序：工作区围栏 → `lstat` 确认是真实目录 → 根目录 `index.html` 必须是常规文件（不跟随符号链接）→ 遍历跳过所有符号链接，忽略 `.git`、`node_modules`、`.DS_Store`、`.env*` → 相对路径一律用 POSIX 分隔符 → 空站点拒绝 → 体积与文件数上限。
- 通用上限：总大小 200 MiB，文件数 20,000。平台上限更低时按平台上限预检。
- 平台拒绝时，错误原文原样返回，只额外标注 HTTP 状态和是否可重试，不在客户端把错误码翻译成自造文案。
- 判为可重试：网络层错误（`EAI_AGAIN`、`ECONNABORTED`、`ECONNREFUSED`、`ECONNRESET`、`ENETDOWN`、`ENETUNREACH`、`ENOTFOUND`、`ETIMEDOUT`、undici 的 `UND_ERR_CONNECT_TIMEOUT`、`UND_ERR_SOCKET`、`fetch failed`、请求超时，以及 Electron `net.fetch` 的 `net::ERR_*`，但 `CERT`、`SSL` 类证书错误和 `net::ERR_INVALID_ARGUMENT` 除外；后者说明请求根本没发出去，重试也一样），HTTP 408、429、500、502、503、504。其余 4xx 不可重试。
- 中国大陆用户：Cloudflare `workers.dev`、Netlify `netlify.app`、Vercel `vercel.app` 默认子域名在大陆经常无法直连。自定义域名不在应用里填写：每次部署成功后从平台读出已绑定的域名，与默认地址一起写进登记表并返回。域名解析与平台侧绑定由用户在平台控制台完成。
- 新建与更新由用户明确选择。更新必须带登记表里的站点 ID，平台与项目名沿用登记值。新建时本机登记表里已有同平台同名站点，拒绝并给出它的网址和站点 ID，由用户决定更新它还是换名；平台上已有同名项目但不在登记表里，直接拒绝并提示换名，不覆盖。
- 发布成功后判断访客能否打开保存的网址，写进登记表的 `access`，并在工具结果和「网站」页显示：平台设置已能说明的（EdgeOne 区域不含中国大陆、Vercel 保护全部部署）直接采用；EdgeOne 区域含中国大陆时先按文档记为「只能用预览链接」，再打开一次默认域名，返回 2xx 才改记为任何人能打开；其余用不带 Cookie、不带 Token 的 GET 打开一次（`redirect: "manual"`，同站跳转最多跟 5 次，跳到平台登录页或返回 401/403 算访客打不开，404、429、5xx 重试两次，网络错误不重试）。打不开时只如实说明，不改用户的平台设置。
- 登记表只在平台返回成功后写入；失败、取消或超时都不写。

## Cloudflare（Workers 静态资源）

定稿：用 **Workers Static Assets** 直传，不用 Pages Direct Upload。Cloudflare 对新项目推荐 Workers，两者文件上限相同。站点对应一个 Worker 脚本，`project_ref` 记脚本名。

| 项目             | 内容                                                                                                                                                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权             | API Token，`Authorization: Bearer <token>`；另需 Account ID。Token 需要 Workers Scripts 编辑权限，见[需要的权限与配置步骤](#需要的权限与配置步骤)。                                                                                                                                          |
| 凭据校验（只读） | `GET /client/v4/accounts/{account_id}/workers/subdomain`，返回 `result.subdomain`，同时用于拼默认地址。                                                                                                                                                                                      |
| 1. 上传会话      | `POST /client/v4/accounts/{account_id}/workers/scripts/{script_name}/assets-upload-session`，请求体 `{ manifest: { "/路径": { hash, size } } }`，清单须列全部文件。返回 `result.jwt`（1 小时有效）和 `result.buckets`（待上传哈希分组）；`buckets` 为空时 `jwt` 已是完成令牌。               |
| 2. 上传文件      | `POST /client/v4/accounts/{account_id}/workers/assets/upload?base64=true`，`multipart/form-data`，`Authorization: Bearer <上传 jwt>`。每个分组一次请求，字段名是哈希，值是文件 base64 内容，Content-Type 即访问时的类型。最后一次返回 201 和完成令牌。                                       |
| 3. 发布版本      | `PUT /client/v4/accounts/{account_id}/workers/scripts/{script_name}`，`multipart/form-data`，`metadata` 部分为 `{ assets: { jwt, config: { html_handling, not_found_handling } }, compatibility_date }`。实现用 `html_handling: "auto-trailing-slash"`、`compatibility_date: "2025-09-01"`。 |
| 4. 启用子域名    | `POST /client/v4/accounts/{account_id}/workers/scripts/{script_name}/subdomain`，`{ enabled: true }`。                                                                                                                                                                                       |
| 删除             | `DELETE /client/v4/accounts/{account_id}/workers/scripts/{script_name}`。                                                                                                                                                                                                                    |
| 列表             | `GET /client/v4/accounts/{account_id}/workers/scripts`，新建前用来检查脚本名是否已被占用，避免覆盖已有 Worker。                                                                                                                                                                              |
| 自定义域名       | `GET /client/v4/accounts/{account_id}/workers/domains?service={script_name}`，取第一个 `enabled` 不为 false 的 `hostname`；这一步失败不影响部署结果。                                                                                                                                        |
| 默认地址         | `https://{script_name}.{subdomain}.workers.dev`                                                                                                                                                                                                                                              |
| 文件哈希         | 32 位十六进制，文档只要求同一内容哈希一致。实现沿用文档示例：`sha256(base64 内容 + 扩展名)` 取前 32 位。                                                                                                                                                                                     |
| 限额             | 每个版本的静态资源数：Free 20,000，付费 100,000；单文件 25 MiB。                                                                                                                                                                                                                             |
| SPA              | `not_found_handling: "single-page-application"`；非 SPA 且有 `404.html` 时用 `"404-page"`，否则 `"none"`。                                                                                                                                                                                   |
| 错误             | 响应体 `{ success, errors: [{ code, message }] }`，原样透出 `errors[].message` 与 `code`。                                                                                                                                                                                                   |

待真机核实：

- 只有静态资源、不带 `main_module` 的 Worker 能否经 API 直接上传。Wrangler 文档写明静态资源 Worker 可省略 `main`；API 文档示例都带脚本。若平台拒绝，错误原文会透出。
- 新脚本默认是否已开启 `workers.dev` 子域名。实现总是显式开启一次。

来源：

- [Direct Uploads（Workers 静态资源直传）](https://developers.cloudflare.com/workers/static-assets/direct-upload/)
- [静态资源上限提升公告（2025-09-02）](https://developers.cloudflare.com/changelog/post/2025-09-02-increased-static-asset-limits/)
- [Wrangler 配置：assets、not_found_handling、html_handling](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [Get a Workers Subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/subdomains/methods/get/)
- [Update Worker Script Subdomain](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/subresources/subdomain/methods/create/)
- [Delete Worker](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/delete/)
- [List Domains（Worker 自定义域名）](https://developers.cloudflare.com/api/resources/workers/subresources/domains/methods/list/)
- [Scripts（List Worker Scripts，脚本名字段为 `id`）](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/)
- [Pages 限额（对照）](https://developers.cloudflare.com/pages/platform/limits/)

## Netlify

| 项目             | 内容                                                                                                                                                                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权             | Personal Access Token，`Authorization: Bearer <token>`；请求带 `User-Agent`。基址 `https://api.netlify.com/api/v1/`。                                                                                                                                                                 |
| 凭据校验（只读） | `GET /api/v1/user`                                                                                                                                                                                                                                                                    |
| 建站             | `POST /api/v1/sites`，请求体 `{ name }`；`project_ref` 记站点 `id`。`netlify.app` 子域名全平台唯一，名称已被占用时平台拒绝，错误原文透出。                                                                                                                                            |
| 部署（摘要直传） | `POST /api/v1/sites/{site_id}/deploys`，请求体 `{ files: { "/路径": sha1 }, async: true }`。返回 `id` 与 `required`（平台还没有的 sha1）。                                                                                                                                            |
| 补传文件         | 每个缺失的 sha1 选一个路径：`PUT /api/v1/deploys/{deploy_id}/files/{路径}`，`Content-Type: application/octet-stream`。路径逐段转义，不能含 `#`、`?`。上传可安全重试。                                                                                                                 |
| 等待完成         | 超过 30 秒的请求会被平台中断，所以用 `async: true`，轮询 `GET /api/v1/deploys/{deploy_id}`。`state` 依次为 `preparing` → `prepared` / `uploading` / `uploaded` → `ready`；`ready` 即上线，`error` 为失败。`prepared` 之后才有完整的 `required`。                                      |
| 列表             | `GET /api/v1/sites?name={name}&filter=all&per_page=100`，新建前在自己账号里找同名站点，有则拒绝，不覆盖。别人占用的名称仍由建站接口拒绝。                                                                                                                                             |
| 删除             | `DELETE /api/v1/sites/{site_id}`                                                                                                                                                                                                                                                      |
| 自定义域名       | 站点的 `custom_domain`。平台在绑定当时就记下它，DNS 生效前也一样，所以发布后先未登录打开一次，打得开（或未登录被挡）才记下，否则仍记 `netlify.app` 地址。                                                                                                                             |
| 默认地址         | 站点的 `ssl_url`（`https://{name}.netlify.app`）。2026 年 7 月 28 日以后新建的团队，新项目默认私有，访客打开返回 401；公开的 API 里没有可见性字段，应用靠发布后的未登录访问判断，并提示用户在项目的 Project configuration › General › Visitor access 把 Project visibility 改成公开。 |
| 限速             | 通用 500 次/分钟；部署 **3 次/分钟、100 次/天**。响应头 `X-RateLimit-Limit`、`X-RateLimit-Remaining`、`X-RateLimit-Reset`。客户端在本机按全部站点合计，建站前先行拦截每分钟第 4 次、24 小时内第 101 次部署，返回可重试。计数存在本机数据库，重启应用后仍然有效。                      |
| 限额             | zip 部署上限 25,000 个文件；摘要部署按同一数字预检。                                                                                                                                                                                                                                  |
| SPA              | 目录里没有 `_redirects` 时，在部署清单里追加生成的 `_redirects`（`/* /index.html 200`），不改用户源文件。                                                                                                                                                                             |
| 错误             | 响应体为 JSON 时透出 `message`/`error`，否则透出原始文本。                                                                                                                                                                                                                            |

来源：

- [Get started with the Netlify API（鉴权、限速、摘要部署、async 轮询、zip 上限）](https://docs.netlify.com/api-and-cli-guides/api-guides/get-started-with-api/)
- [Netlify Open API 参考（getCurrentUser、createSite、deleteSite）](https://open-api.netlify.com/)
- [错误参考](https://docs.netlify.com/resources/troubleshooting/error-reference)
- [Project visibility（新项目默认私有、在哪里改）](https://docs.netlify.com/manage/security/secure-access-to-sites/project-visibility/)

## Vercel

| 项目             | 内容                                                                                                                                                                                                                                                                                                                                                                                                             |
| ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权             | Access Token，`Authorization: Bearer <token>`；团队账号另传 `teamId` 查询参数。基址 `https://api.vercel.com`。                                                                                                                                                                                                                                                                                                   |
| 凭据校验（只读） | `GET /v2/user`                                                                                                                                                                                                                                                                                                                                                                                                   |
| 上传文件         | `POST /v2/files`，`Content-Type: application/octet-stream`，头 `x-vercel-digest: <sha1>`、`Content-Length`。200 表示已上传或已存在；400 为摘要或大小不符。                                                                                                                                                                                                                                                       |
| 创建部署         | `POST /v13/deployments`，请求体 `{ name, project?, files: [{ file, sha, size }], target: "production", projectSettings: { framework: null, buildCommand: null, outputDirectory: null, installCommand: null, devCommand: null } }`。首次部署必须带 `projectSettings`。同名项目由平台复用，原地更新时再传 `project`。`project_ref` 记返回的 `projectId`。                                                          |
| 等待完成         | 轮询 `GET /v13/deployments/{id}`，`readyState` 取值 `BLOCKED`、`BUILDING`、`CANCELED`、`ERROR`、`INITIALIZING`、`QUEUED`、`READY`。`READY` 为成功，`ERROR`/`CANCELED` 为失败，失败原因看 `errorCode`、`errorMessage`。                                                                                                                                                                                           |
| 删除             | `DELETE /v9/projects/{idOrName}`，成功 204。                                                                                                                                                                                                                                                                                                                                                                     |
| 查重             | 新建前 `GET /v9/projects/{name}`，404 表示名称可用。                                                                                                                                                                                                                                                                                                                                                             |
| 默认地址         | 项目的正式域名：`GET /v9/projects/{projectId}/domains?production=true&redirects=false`，取已验证、不跳转的 `.vercel.app` 域名，优先 `{name}.vercel.app`。部署自己的地址 `{url}` 和 `{project}-{scope}.vercel.app` 在 Standard Protection 下要登录 Vercel，只记作 `deploymentUrl`。域名列表读不到时退回 `alias` 里与项目名相同、其次最短的 `.vercel.app` 别名。`READY` 后 `aliasAssigned` 为 `false` 时继续轮询。 |
| 自定义域名       | 同一域名列表里第一个不以 `.vercel.app` 结尾的域名；列表读不到时退回 `alias`。                                                                                                                                                                                                                                                                                                                                    |
| 访问权限         | `GET /v9/projects/{projectId}` 的 `ssoProtection` 或 `passwordProtection` 的 `deploymentType` 为 `all`（All Deployments）时，正式地址也要登录或密码；`trustedIps` 为 `all` 或 `production` 时只有指定 IP 能打开。其余（Standard Protection 等）正式地址公开，新项目默认就是 Standard Protection。                                                                                                                |
| 限速             | Hobby：每天 100 次、每小时 100 次、5 分钟内 60 次；Pro：每天 6,000 次、每小时 450 次。429 响应带 `Retry-After` 与 `X-RateLimit-*`。                                                                                                                                                                                                                                                                              |
| 限额             | 每次部署源文件 15,000 个；静态文件上传总量 Hobby 100 MB、Pro 1 GB。按 15,000 个文件硬性预检；总量超过 100 MB 时只在确认信息里提示（Pro 账号可能允许）。                                                                                                                                                                                                                                                          |
| 条款             | Hobby 方案仅限个人或非商业用途（服务条款第 4 节原文："You shall only use the Services under a Hobby plan for your personal or non-commercial use."）。确认信息里提示。                                                                                                                                                                                                                                           |
| SPA              | 目录里没有 `vercel.json` 时，在清单里追加生成的 `vercel.json`（`rewrites` 全部指向 `/index.html`）。                                                                                                                                                                                                                                                                                                             |
| 错误             | 响应体 `{ error: { code, message } }`，原样透出。                                                                                                                                                                                                                                                                                                                                                                |

来源：

- [Create a new deployment](https://vercel.com/docs/rest-api/deployments/create-a-new-deployment)
- [Upload deployment files](https://vercel.com/docs/rest-api/deployments/upload-deployment-files)
- [Get a deployment by ID or URL](https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url)
- [Retrieve project domains](https://vercel.com/docs/rest-api/reference/endpoints/projects/retrieve-project-domains-by-project-by-id-or-name)
- [Deployment Protection（Standard Protection 不保护正式域名）](https://vercel.com/docs/deployment-protection)、[Vercel Authentication（新项目默认开启）](https://vercel.com/docs/deployment-protection/methods-to-protect-deployments/vercel-authentication)、[Generated URLs](https://vercel.com/docs/deployments/generated-urls)
- [Delete a Project](https://vercel.com/docs/rest-api/projects/delete-a-project)
- [Get the User](https://vercel.com/docs/rest-api/user/get-the-user)
- [Limits](https://vercel.com/docs/limits)
- [Hobby 方案](https://vercel.com/docs/plans/hobby)
- [服务条款](https://vercel.com/legal/terms)

## EdgeOne（Makers / Pages）

Phase 0 结论：官方文档里的 Makers API（`makers.intl.tencentcloudapi.com`，版本 2026-11-13）用腾讯云 SecretId/SecretKey 的 TC3-HMAC-SHA256 签名，需要用户提供云账号 API 密钥。官方 MCP 与 CLI 用的是另一条路径：控制台「API Token」标签页生成的 Token，经 Pages 网关调用。实现选 **API Token + 网关**，用户只需一个可设过期时间的 Token，不需要云账号主密钥。

| 项目             | 内容                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 鉴权             | `Authorization: Bearer <API Token>`。Token 在 Makers 控制台「API Token」标签页创建，有效期 1 天到 1 年。                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 站点             | 两个独立平台：「EdgeOne 国际站」（`edgeone`）用 `https://pages-api.edgeone.ai/v1`，「EdgeOne 中国站」（`edgeone-china`）用 `https://pages-api.cloud.tencent.com/v1`。各自保存 Token，Token 只能用在签发它的站点。                                                                                                                                                                                                                                                                                                                   |
| 请求格式         | `POST` JSON `{ Action, ...参数 }`；响应 `{ Code, Message, RequestId, Data: { Response } }`，`Code` 为 0 表示成功。失败也可能放在 `Data.Response.Error.Message`。                                                                                                                                                                                                                                                                                                                                                                    |
| 凭据校验（只读） | `{ Action: "TokenPing" }`；HTTP 非 2xx 或 `Code` 为 109、`Message` 提到 region 时，表示 Token 不属于该站点，提示改到另一个站点的入口添加。                                                                                                                                                                                                                                                                                                                                                                                          |
| 查项目           | `DescribePagesProjects`，`{ Filters: [{ Name: "Name" \| "ProjectId", Values: [...] }], Offset, Limit, OrderBy: "CreatedOn" }`，返回 `Projects[]`（`ProjectId`、`Name`、`PresetDomain`、`CustomDomains[{ Domain, Status }]`、`IsTld`、`Area`）。                                                                                                                                                                                                                                                                                     |
| 建项目           | `CreatePagesProject`，`{ Name, Provider: "Upload", Channel: "Custom", Area }`。`Area` 取 `global`（含中国大陆）、`overseas` 或 `mainland`，默认 `global`。`project_ref` 记 `ProjectId`。                                                                                                                                                                                                                                                                                                                                            |
| 取上传凭证       | `DescribePagesCosTempToken`，`{ ProjectId }`，返回 `Bucket`、`Region`、`TargetPath`、`ExpiredTime` 与临时密钥 `Credentials{ TmpSecretId, TmpSecretKey, Token }`。                                                                                                                                                                                                                                                                                                                                                                   |
| 上传文件         | 逐个 `PUT https://{Bucket}.cos.{Region}.myqcloud.com/{TargetPath}/{相对路径}`，用临时密钥做 COS 请求签名（`q-sign-algorithm=sha1`），并带 `x-cos-security-token`。                                                                                                                                                                                                                                                                                                                                                                  |
| 发布             | `CreatePagesDeployment`，`{ ProjectId, ViaMeta: "Upload", Provider: "Upload", Env: "Production", DistType: "Folder", TempBucketPath: TargetPath }`，返回 `DeploymentId`。                                                                                                                                                                                                                                                                                                                                                           |
| 等待完成         | `DescribePagesDeployments`，`{ ProjectId, Offset: 0, Limit: 50, OrderBy: "CreatedOn", Order: "Desc" }`，找到本次 `DeploymentId`；`Status` 为 `Process`/`Pending` 时继续等，`Success` 为成功，其他为失败。官方 CLI 每 5 秒查一次。                                                                                                                                                                                                                                                                                                   |
| 访问地址         | 已通过校验（`Status: "Pass"`）的自定义域名直接可用。两个站点规则相同：默认域名 `PresetDomain` 仅在 `IsTld` 为 1 或项目区域为 `overseas` 时可直接访问，`overseas` 区域在中国大陆网络下返回 401；否则要用 `DescribePagesEncipherToken`（`{ Text: 域名 }`）换取 `Token`、`Timestamp`，拼成带 `eo_token`、`eo_time` 参数的预览链接，3 小时后失效，过期返回 401。这类项目有已通过校验的自定义域名时保存自定义域名；没有时保存默认域名并标为「只能用预览链接」，发布结果带预览链接和失效时间，「网站」页的打开/复制预览链接每次重新签名。 |
| 删除             | `DeletePagesProject`，`{ ProjectId }`。**未核实**：官方 CLI 与 MCP 都没有删除操作，名称按 Makers API 的 `DeleteProject` 与网关命名规律推断。平台拒绝时错误原文透出，可在控制台手动删除。                                                                                                                                                                                                                                                                                                                                            |
| 限额             | 文档未写明；只按通用上限预检。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| 错误码           | Makers API 公开的错误码：`FailedOperation`、`InvalidParameter`、`InvalidParameter.Security`、`LimitExceeded`、`LimitExceeded.Quota`、`ResourceNotFound`、`ResourceUnavailable`。网关错误原样透出 `Code` 与 `Message`。                                                                                                                                                                                                                                                                                                              |

COS 请求签名（临时密钥）：

1. `KeyTime = 开始时间;结束时间`（Unix 秒）。
2. `SignKey = HMAC-SHA1(SecretKey, KeyTime)` 的十六进制。
3. 参与签名的请求头与查询参数：键转小写后 URL 编码，值 URL 编码，按键排序；键用 `;` 连接得到列表，`键=值` 用 `&` 连接得到字符串。
4. `HttpString = 小写方法\n路径\n参数串\n头串\n`。
5. `StringToSign = sha1\nKeyTime\nsha1(HttpString)\n`。
6. `Signature = HMAC-SHA1(SignKey, StringToSign)` 的十六进制。
7. `Authorization = q-sign-algorithm=sha1&q-ak=...&q-sign-time=KeyTime&q-key-time=KeyTime&q-header-list=...&q-url-param-list=...&q-signature=...`。

中国大陆可达性是 EdgeOne 适配器的验收项：国际站和中国站上区域含中国大陆（`global` 或 `mainland`）的项目，默认域名只能用临时链接访问；长期访问请绑定已备案的自定义域名。官方 CLI 1.7.10 把国际站网关上的项目都当作可直接访问，与两个站点的错误码文档不一致；应用按文档处理，发布后再实际打开一次默认域名确认。

来源：

- [Makers API 概览与接口列表](https://pages.edgeone.ai/document/api-86300)
- [域名管理（中国站：预览链接 3 小时有效、各区域的访问规则）](https://edgeone.cloud.tencent.com/pages/document/162936836982489088)
- [API Token](https://pages.edgeone.ai/document/api-token)
- [Makers API 错误码](https://pages.edgeone.ai/document/api-86321)
- 官方 MCP：[TencentEdgeOne/edgeone-makers-mcp](https://github.com/TencentEdgeOne/edgeone-makers-mcp)（提交 `ef1ab92`，`tools/deploy_folder_or_zip.ts`）
- 官方 CLI：npm 包 [`edgeone`](https://www.npmjs.com/package/edgeone) 1.7.10（网关地址、`TokenPing`、`Area` 取值、部署轮询与临时链接逻辑；只读源码，未运行）
- [COS 请求签名](https://cloud.tencent.com/document/product/436/7778)

## 自定义域名

Delion Bot 用四条命令绑定自定义域名：`site_domain_options`（查已绑定的域名和账号里能用的主域名）、`site_domain_check`（查冲突）、`site_domain_bind`（绑定，先弹确认卡）、`site_domain_status`（用户加好记录后再查一次）。「网站」页每行的「自定义域名」按钮做同样的事。用户没说用哪个域名时，先查，再让用户选。应用不改别的平台上的 DNS，只把要加的记录原样告诉用户。

用户只填子域名，主域名固定：「网站」页的弹窗里子域名是文本框，后面跟着固定的 `.主域名`；账号里查到多个能用的主域名时用下拉框选，只有一个时直接写死。子域名填 `@` 表示绑定主域名本身，填 `www.example.com` 这样的完整名字时自动去掉主域名部分。主域名从账号里查到的、能在这个平台上用的域名里选。Netlify、Vercel 和 EdgeOne 的下拉框最后还有「其他主域名」，选了以后自己填主域名，用于 DNS 在别处（如阿里云、DNSPod）、没加进任何已配置平台的域名；自己填的主域名同样要查冲突，并提示是手动填的。Cloudflare 只能绑本账号里的域名，没有这一项，只有一个都查不到时（比如 Token 缺权限）才让用户自己填。对话里 Delion Bot 先列出主域名，再问子域名，提示 `@` 表示主域名本身；在 Netlify、Vercel 和 EdgeOne 上还说明可以用列表外的主域名。不替用户想一个完整域名。

绑定前先查冲突，确认卡和弹窗里都显示查的结果；`site_domain_bind` 执行时会再查一次，有挡住绑定的冲突就不绑定：

| 检查                | 怎么查                                                                                                                                                                                                                                                                                                                           | 结果                                                                                                                                                                                                  |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Delion Bot 里的网站 | 本机登记表里别的网站的自定义域名，包括还在等生效的（`pending_domains`）                                                                                                                                                                                                                                                          | 已被别的网站用了或还在等生效：不绑定，先在那个网站上解绑或删除它，或者换子域名；`site_domain_options` 在 `taken` 里列出这些名字，Delion Bot 不拿它们当例子或建议                                      |
| 平台上已绑定的域名  | Cloudflare `GET /accounts/{id}/workers/domains?hostname=`（看 `service`）；Netlify 翻 `GET /sites?filter=all`（最多 10 页 × 100 个）的 `custom_domain` 和 `domain_aliases`；Vercel `GET /v1/domains/{主域名}/project-domains`（看 `projectId`，再读项目名）；EdgeOne 翻 `DescribePagesProjects`（最多 500 个）的 `CustomDomains` | 已绑在这个网站上：不用再绑；绑在别的 Worker、网站或项目上：不绑定，先在那里解绑或换子域名；查不了（如缺权限）：提示，照常可以绑定                                                                     |
| 公共 DNS            | 系统 DNS 查这个名字的 CNAME，没有再查 A 和 AAAA；同时查一个随机子域名，判断是不是通配记录                                                                                                                                                                                                                                        | 已有记录且指向别处：不绑定，先删旧记录或换子域名；记录已指向这个平台（Netlify `*.netlify.app` 或 `75.2.60.5`，Vercel `vercel-dns` 或 `76.76.21.*`，EdgeOne 的 CNAME）、来自通配记录、或查不了：只提示 |

Cloudflare 上已有记录时 Cloudflare 本身也会拒绝，提示里写明去 Cloudflare 的 DNS 页删掉这条记录。

EdgeOne 项目的加速区域含中国大陆（`global` 或 `mainland`，按 `DescribePagesProjects` 的 `Area`，读不到时按设置里选的区域）时，域名后缀不在常见的可备案后缀里（列表在 `src/modules/deploy/main/domains/filing.ts`，以工信部公布的名单为准，是经验判断）就加一条要先问用户的冲突（`ask: true`）：说明多半做不了工信部备案，建议换域名，用户确定已经备案也可以继续。Delion Bot 在弹确认卡之前先问；确认卡把它放在第一行「请先确认」，这时不再另写「备案」一行。

| 平台       | 能查到的域名                                                                                                                    | 绑定接口                                                                 | 解析                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare | `GET /zones?account.id=`（要「区域 › 区域 › 读取」）                                                                            | `PUT /accounts/{id}/workers/domains`（要「区域 › Workers 路由 › 编辑」） | 只能绑本账号里已生效的域名，记录和证书由 Cloudflare 自动添加；主机名上已有 CNAME 时拒绝。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Netlify    | `GET /dns_zones`（Netlify DNS 里的域名）                                                                                        | `PATCH /sites/{id}` 的 `custom_domain` 或 `domain_aliases`               | 域名在 Netlify DNS 时 `PUT /sites/{id}/dns` 自动加记录；否则子域名加 CNAME 指向 `<name>.netlify.app`，根域名加 A `75.2.60.5`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Vercel     | `GET /v5/domains`（`serviceType` 为 `zeit.world` 表示 DNS 在 Vercel）                                                           | `POST /v10/projects/{id}/domains`，409 时取已有的                        | DNS 在 Vercel 时自动配置；否则按 `GET /v6/domains/{d}/config` 的 `recommendedCNAME`、`recommendedIPv4` 给记录，域名在别的账号用过时先加 `verification` 里的 TXT。主域名不在这个 Vercel 账号里时，`GET /v5/domains/{主域名}` 和 `project-domains` 返回 403（文档写的是只查账号里的域名），按 DNS 不在 Vercel 处理，冲突检查改查本项目的 `GET /v9/projects/{id}/domains/{域名}`。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| EdgeOne    | 查不到：Pages Token 只能调 Pages 的接口，列站点和改 DNS 记录（`DescribeZones`、`CreateDnsRecord`）要腾讯云 API 密钥，应用不支持 | `CreatePagesZoneCustomDomain`，再 `DescribePagesZoneCustomDomains`       | 按返回的 `Cname` 和 `OwnershipVerification` 给 CNAME 和 TXT；`Status` 为 `online` 才算通过（取值 `online`、`offline`、`pending`）。刚绑定时可能还没有 `Cname`（2026-12-17 实测绑定后约 5 分钟才列出），这时提示要等几分钟、有时超过五分钟再查，或到控制台项目的「域名管理」里看。`Status` 为 `online` 只说明 EdgeOne 那边接入了，不等于域名已经能打开：这时照旧列出 CNAME 记录，打不开时写「EdgeOne 那边已经接入这个域名，还要等域名的 DNS 解析生效」，不写「已生效」。DNS 也托管在 EdgeOne（NS 接入）的站点不需要 TXT。EdgeOne 不会自动给自定义域名配 HTTPS 证书；Pages 的接口没有证书参数，申请免费证书要腾讯云 API 密钥。没填密钥时提示用户到「域名管理」里给这个域名申请免费证书；在设置里填了可选的腾讯云 API 密钥时，到「只差 HTTPS 证书」就自动申请（见下文「EdgeOne 自动申请证书」），绑定确认卡的「证书」一行会写明。区域含中国大陆时域名要先完成工信部备案。「网站」页的弹窗写明 EdgeOne 列不出账号里的域名，要用「其他主域名」填。 |

平台说绑定好以后，应用用未登录的方式打开一次 `https://<域名>/`：打得开才记为已生效并存进本机登记，之后「网站」页的「网址」、复制和打开链接都用这个域名（平台默认地址移到「平台地址」一行）；https 打不开时再用 http 打开一次：http 打得开就记为「只差 HTTPS 证书」（状态 `certificate`），「网站」页卡片和弹窗都这样写，不再写等待解析；EdgeOne 的提示说到「域名管理」里申请免费证书，其他平台说证书由平台自动签发、过几分钟再查。两个都打不开就记为等待解析，用户加好记录后再查。等待解析时，提示里加一句公共 DNS 现在怎么解析这个名字：还查不到、已指向平台给的 CNAME、指向别处；名字只有 A 记录、且和平台给的 CNAME 目标的地址重合时（EdgeOne 自己的 DNS 会把 CNAME 展开成 A 记录），算作已经指对。`site_domain_bind` 的结果带上这次冲突检查查了哪些地方、发现了什么（`check`）。平台刚接受绑定时，它的域名列表可能要过一会儿才列出这个域名：这一小时内应用记住刚绑定的域名，`site_domain_status` 照样返回它（等待解析），`site_list` 在 `pendingDomains` 里列出它。等待生效的域名都记在本机登记里（`pending_domains`，一个网站可以有多个，每个带状态 `pending` 或 `certificate`），「网站」页卡片逐个列出它们和状态，有多个时写明先生效的那个会成为网址，查到生效或平台上没了就清掉；网站已有生效的自定义域名时这一行叫「待生效的域名」，并写明网址仍是那个已生效的域名（之后再查到别的域名生效，网址也不变；只有绑定当时就生效的域名会替换网址）。EdgeOne 区域含中国大陆的网站有了生效的自定义域名后，卡片不再写「只能用预览链接」和 401 说明，改写「自定义域名可打开」，访客用自定义域名打开，「网址」链接和「复制链接」也用它，不再有「打开预览链接」按钮；网站已绑定或正在等待解析时，更新确认里不再提示去绑定自定义域名。绑定确认卡的「解析」一行按刚查到的主域名写明 DNS 在哪、记录要加到哪里（Cloudflare 网站照旧写自动添加；没查过或查询出错时写通用说明）。Delion Bot 先问主域名、再问子域名，子域名的每个选项都写出完整域名。确认卡的「冲突检查」一行在有提示（比如手动填的主域名）时，也写出查了哪些地方。用户在确认卡上拒绝发布、绑定或删除时，工具结果写明用户拒绝了、这次就此结束、除非用户再要求不要再调用，技能里也这样要求。删除网站时，用户手动加过的 DNS 记录不会自动删除，删除结果里会提醒。删除 Vercel 项目时域名一起移除；Cloudflare 和 Netlify 删除后域名绑定会怎样，文档没写，**未核实**。

来源：

- [Cloudflare Workers 自定义域名 API](https://developers.cloudflare.com/api/resources/workers/subresources/domains/)
- [Netlify 外部 DNS 配置](https://docs.netlify.com/manage/domains/configure-domains/configure-external-dns/)
- [Vercel 添加域名](https://vercel.com/docs/domains/working-with-domains/add-a-domain)
- EdgeOne Makers：npm 包 `edgeone-makers-sdk` 0.5.4 的域名接口（只读源码）
- [EdgeOne Makers API 参考](https://docs.edgeone.site/README.md)（`Status` 取值、Bearer Token 能调的接口、证书接口）
- [EdgeOne Pages HTTPS 配置概述](https://pages.edgeone.ai/document/https-configuration-overview)（不会自动给域名配证书）
- [Vercel 查单个域名](https://vercel.com/docs/rest-api/domains/get-information-for-a-single-domain)、[按主域名列项目域名](https://vercel.com/docs/rest-api/domains/list-project-domains-by-apex-domain)

### EdgeOne 自动申请证书

可选。在 设置 › 网站发布 › EdgeOne（国际站、中国站各自一份）点「自动申请证书」，填腾讯云 API 密钥（SecretId、SecretKey）。密钥和 Token 存在一起，不回显、不进日志、不给模型；移除 EdgeOne 凭据时一起删掉，替换 Token 时保留。不填时一切照旧：到「只差 HTTPS 证书」时提示去控制台「域名管理」申请。

- 保存（`saveCertificateKey`）：先只读校验密钥和权限，通过后写进凭据存储，再读回来核对；读回的不是刚填的密钥就报「没能把腾讯云 API 密钥写进这台电脑的凭据存储」，界面显示「没有保存：」加原因。保存成功弹出提示「已保存腾讯云 API 密钥」。已填了内容或正在保存时，点弹窗外面或按 Esc 不会关掉弹窗，免得白填。
- 已保存时：这一行显示「证书密钥已保存」，按钮叫「证书密钥」；打开弹窗显示已保存（不显示内容）和「更换密钥」「移除密钥」两个按钮，不再列配置步骤；点「更换密钥」才显示配置步骤和输入框，验证通过后替换。

- 接口：腾讯云 API 3.0 的 `teo`（版本 `2022-09-01`，TC3-HMAC-SHA256 签名，代码在 `src/modules/deploy/main/adapters/tc3-sign.ts` 和 `teo.ts`）。签名照常把 `host` 算进去，但请求里不手动设 `Host` 头：Electron 的 `net.fetch` 不接受 `Host`、`Content-Length`、`Connection` 等受限请求头，会直接报 `net::ERR_INVALID_ARGUMENT`、请求不发出去，`Host` 由网址自动带上。单元测试的假网络和测试程序都按这个规则拒绝受限请求头。中国站用 `teo.tencentcloudapi.com`，国际站用 `teo.intl.tencentcloudapi.com`。错误在 HTTP 200 的 `Response.Error` 里。
- 站点 ID（ZoneId）：不用密钥列站点，直接取 Pages 接口 `DescribePagesZoneCustomDomains` 返回的这个域名的 `ZoneId`。
- 流程（`src/modules/deploy/main/domains/edgeone-certificate.ts`）：域名状态到「只差 HTTPS 证书」时，先 `DescribeHostCertificates`（按 `host` 过滤）看现状。已经是用户自己上传的证书（`Mode` 为 `sslcert`）就不动；已经是免费证书且没失败，就报告状态（已部署、签发中、申请中）；否则调 `ModifyHostsCertificate`（`Hosts` 为这个域名，`Mode` 为 `eofreecert`）申请免费证书。失败后半小时内不再重复申请，之后再查状态时再申请一次。NS 接入和 CNAME 接入都用 `eofreecert`：走到这一步说明 http 已经能打开、流量已到 EdgeOne，平台能自动完成验证，所以不调 `ApplyFreeCertificate`。
- 状态、「网站」页卡片和对话里写明这一步做了什么；出错时按错误码说明原因：密钥不对（`AuthFailure.*`）、没有权限（写出要加的接口和站点 ID）、密钥找不到这个站点、连不上腾讯云（用白话说明网络错误，比如连接超时，后面附上 `net::` 错误码；`net::ERR_INVALID_ARGUMENT` 写明是 Delion Bot 自己的请求没发出去，跟密钥和网络无关）、其他错误原样转述，都附上可以到「域名管理」手动申请。
- 最小权限：`teo:DescribeHostCertificates`、`teo:ModifyHostsCertificate`。弹窗有「复制权限策略」按钮，复制下面的策略；资源可以收窄到一个站点：`qcs::teo::uin/<主账号 ID>:zone/<站点 ID>`。腾讯云访问管理的「新建自定义策略」「新建用户」页面没有能预先勾选的网址参数（**未核实**有没有），所以用复制策略代替。

```json
{
  "version": "2.0",
  "statement": [
    {
      "effect": "allow",
      "action": ["teo:DescribeHostCertificates", "teo:ModifyHostsCertificate"],
      "resource": ["*"]
    }
  ]
}
```

- 配置步骤（文字在 `guides.ts` 的 `certificateKeyGuides`，按腾讯云文档写，控制台实际页面**未核实**，要在真机上照着走一遍）：访问管理 › 策略 › 新建自定义策略 › 按策略语法创建 › 空白模板，策略名 `DelionBotEdgeOneCertificate`，粘贴策略；用户 › 用户列表 › 新建用户 › 自定义创建 › 可访问资源并接收消息，访问方式勾「编程访问」，权限勾刚建的策略；完成后复制 SecretId 和 SecretKey。国际站按英文界面写。
- 保存时检查：先只读调 `DescribeZones`（`Limit: 1`），密钥不对就不保存；没权限也照样保存；连不上腾讯云、没拿到回复时不保存，写明「没能验证这个密钥」和原因，免得没验证过的密钥被当成验证通过。再对已登记网站绑定的每个 EdgeOne 站点只读调 `DescribeHostCertificates`，没权限时列为缺项。`ModifyHostsCertificate` 会改东西，保存时不调，所以查不出缺不缺它。
- **待实测**：Pages 项目绑定的自定义域名能不能这样申请证书。腾讯云文档写的是 EdgeOne 站点的加速域名，Pages 域名是否同样接受 `ModifyHostsCertificate`，要在真机上用一个新的 testN 域名确认。

## 需要的权限与配置步骤

设置 › 网站发布 的每个凭据弹窗都列出「需要的权限」、编号的「配置步骤」（三步以内）和「谁能打开网站」，文字在 `src/modules/deploy/view/guides.ts`；EdgeOne 的访问规则跟着所选加速区域显示在区域选择下面。平台改了界面或权限名，这里和 `guides.ts` 一起改。下表的「必需」按适配器实际调用的接口核对；标「未核实」的是文档没写清、要真机确认的。

### Cloudflare

| 权限                                                | 要求   | 原因                                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 帐户 › Workers 脚本 › 编辑（Workers Scripts Write） | 必需   | 适配器调用的 `GET workers/subdomain`、`GET workers/scripts`、`GET workers/domains`、`POST assets-upload-session`、`PUT scripts/{name}`、`POST scripts/{name}/subdomain`、`DELETE scripts/{name}`，API 参考都把它列为可接受的 Token 权限。上传文件那一步用上传会话的 JWT，不看 Token 权限。只选「读取」不能上传和发布。          |
| 帐户 › 帐户设置 › 读取（Account Settings Read）     | 可选   | 只用于 `GET /accounts` 自动读出 Account ID。Cloudflare 自己的「Edit Cloudflare Workers」模板也带这一项。**未核实**：只有 Workers 脚本权限时 `GET /accounts` 能否列出账号，文档没写；读不到时可手动填 Account ID。                                                                                                               |
| 区域 › 区域 › 读取；区域 › Workers 路由 › 编辑      | 绑定时 | 只在绑定自定义域名时需要：`GET /zones` 查出账号里的域名，`PUT workers/domains` 把域名绑到 Worker；「区域资源」要包含这个域名。`PUT workers/domains` 的 API 参考只列了帐户级的 Workers 脚本编辑，但 Workers 角色与权限页写明添加自定义域名还要在每个相关区域有 Workers 路由编辑，两项都要。只发布到 `workers.dev` 地址时不需要。 |

- 帐户范围：策略里选「包括」，帐户选「所有帐户」或要发布到的那个帐户；选指定帐户时，Account ID 要填那个帐户的。
- 前置条件：帐户已分配 `workers.dev` 子域名（Workers & Pages 页面的 Your subdomain），否则保存时校验失败。
- 可选项：客户端 IP 筛选；有效期可选不过期、7 天、30 天、90 天、1 年或自定义。令牌只在创建后显示一次。
- Token 的权限不会超过创建者在该帐户里的成员角色；Workers Editor 成员角色不能创建或删除 Worker。
- 中文界面（2026-12-16 在已登录的控制台核对）：用户设置 › API 凭据 › API 令牌 › 「创建令牌」。模板链接打开后「令牌名称」已填 Delion Bot，页面上是两条收起的策略：「区域 策略 · 包含所有区域 · Workers Routes Write, Zone Read」和「帐户 策略 · 包含所有账户 · Workers Scripts Write, Account Settings Read」（2026-12-17 核对）。展开帐户策略是「包括」「所有帐户」，「开发人员平台」里的「Workers 脚本」「编辑」和「帐户和账单」里的「帐户设置」「读取」已勾好；手动加区域策略要点「+ 添加新策略」›「添加新 Zone 策略」，「Workers 路由」在「开发人员平台」里，「区域」在「DNS 和区域」里。其他还有「令牌过期时间」（无过期时间、7 天、30 天、90 天、1 年、自定义）和「客户端 IP 地址过滤」。页面底部按钮是「继续以显示摘要」，摘要页「令牌摘要」再点「创建令牌」。编辑已有令牌的页面叫「更新令牌」，「添加新策略」可加 Account、Zone、User 策略。

来源：

- [Create API token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/)
- [API token template URLs](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/)
- [Create Worker Assets Upload Session（可接受 Workers Admin、Workers Scripts Write）](https://developers.cloudflare.com/api/workers/assets/upload/methods/create-session/)
- [Upload Worker](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/update/)、[Delete Worker](https://developers.cloudflare.com/api/resources/workers/subresources/scripts/methods/delete/)
- [Workers 角色与权限](https://developers.cloudflare.com/workers/authorization/workers/)
- [workers.dev 子域名](https://developers.cloudflare.com/workers/configuration/routing/workers-dev/)（「When enabled, your `workers.dev` URL is available publicly」：默认公开）

### Netlify

| 权限                                          | 要求   | 原因                                                                                                                    |
| --------------------------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------- |
| Personal access token（账号全部权限）         | 必需   | 个人 Token 没有权限范围可选，按本人身份访问。**推断**：文档只写了 SAML 勾选项，没写权限范围，等同于本人能做的所有操作。 |
| 团队角色 Owner、Developer 或 Internal Builder | 发布时 | 这三个角色能新建项目；Publisher 能发布但不能新建项目。                                                                  |
| 团队角色 Owner                                | 删除时 | 只有 Owner 能删除或转移项目。                                                                                           |
| Allow access to my SAML-based Netlify team    | 可选   | 只有团队用 SAML 单点登录时才需要。                                                                                      |

- 新建站点用 `POST /api/v1/sites`，按 API 参考默认建在个人团队（personal team）。
- 步骤：User settings › Applications › Personal access tokens › New access token → 填描述 → 需要时勾选 SAML → 选 Expiration → Generate token → 复制（离开页面后看不到）。2026-12-16 在已登录的控制台核对：创建页标题「Create a new personal access token」，分 Generate token、Copy token 两步，Expiration 默认 7 天；不用 SAML 的团队不显示 SAML 选项。2026-12-17 核对：Expiration 选项是 7 days、30 days、60 days、90 days、Custom...、No expiration；`/user/applications/personal` 直接打开这个创建页。
- 重置 Netlify 密码会让之前创建的所有 Personal access token 失效。
- 访客打不开（实测 2026-12-16 返回 401）：Project visibility。2026 年 7 月 28 日及以后创建的团队默认「Private for new projects」，只在按额度计费的 Free、Personal、Pro 方案上有这个设置，通过 API 新建的项目同样适用；没有权限的访客看到 Netlify 的无权访问页面。团队默认值在 Team settings › General › Visitor access › Default project visibility，点 Edit settings 后三个选项是「Private for new projects」「Private for all projects」「Public」（2026-12-16 在已登录的控制台核对；「Private for all projects」下任何项目都不能公开，「Public」也只影响之后新建的项目）；单个项目在 Project configuration › General › Visitor access › Project visibility，或在有过一次成功的正式部署后点「Make public」。Team Owner 和有该项目权限的 Developer 能改。预览部署单独设置，默认仍是私有。2026-11-18 起逐步给新用户上线的新版界面里，这个设置在 Manage › 应用 › Who can see it。site 对象里没有可见性字段，也没有公开项目的 API，应用只能如实说明，由用户在控制台改。

来源：

- [Get started with the Netlify API（创建 Personal access token）](https://docs.netlify.com/api-and-cli-guides/api-guides/get-started-with-api/)
- [Roles and permissions](https://docs.netlify.com/manage/accounts-and-billing/team-management/roles-and-permissions/)
- [Project visibility](https://docs.netlify.com/manage/security/secure-access-to-sites/project-visibility/)、[更新日志：新项目默认私有（2026-07-28）](https://www.netlify.com/changelog/2026-07-28-start-with-private-project-urls/)、[新版界面（2026-11-18）](https://www.netlify.com/changelog/2026-11-18-new-netlify-experience/)
- [Netlify Open API 参考（createSite）](https://open-api.netlify.com/)

### Vercel

| 权限                                           | 要求         | 原因                                                                                                                                                                                          |
| ---------------------------------------------- | ------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope：Full Account，或一个团队的 All Projects | 必需         | Vercel 的 Token 没有更细的权限。只限单个项目的 Token 会拒绝访问其他项目、用户级和团队级资源，既不能新建项目，也调不了凭据校验用的 `GET /v2/user`。                                            |
| 团队角色 Owner 或 Member                       | 发布到团队时 | 两者都自带 Create Project 和 Full Production Deployment。Developer 要团队另加这两个权限组才能新建项目、直接发布到生产环境。团队角色只在 Pro 和 Enterprise 方案里有，个人 Hobby 账号不受影响。 |

- `teamId`：团队 Scope 的 Token 不需要；Full Account Token 默认作用于默认团队，要发布到别的团队时传 `teamId`（团队 Settings › General）。
- 步骤：Account Settings › Tokens → Create Token → 填 Token Name → 选 Scope（Full Account，或选团队后选 All Projects）→ 选 Expiration → Create Token → 复制（只显示一次，以 `vcp_` 开头）。2026-12-16 在已登录的控制台核对：Scope 下拉里是各个团队和 Full Account，团队再展开是 All Projects 和该团队的单个项目；`/account/tokens` 会跳到 `/account/settings/tokens`。
- 访客打不开（实测 2026-12-16 跳到 Vercel 登录页）：Deployment Protection。新项目默认 Standard Protection + Vercel Authentication，「Protects all deployments except production domains」，并且「the production generated deployment URL becomes restricted」：带随机后缀的部署地址（部署返回的 `url`）要登录 Vercel，正式域名（项目名.vercel.app 或绑定的域名）公开。设置在项目 Settings › Deployment Protection › Vercel Authentication，只有 Owner、Member 能改；不需要改，展示正式域名即可。团队给新项目的默认值在 Team Settings › Deployment Protection › Settings › Default Protection for New Projects › Vercel Authentication，下拉里是「Standard Protection」（Protect all except production Custom Domains for your project）和「All Deployments」（Protect all domains），只影响之后新建的项目（2026-12-16 在已登录的控制台核对，Willis 的团队是 Standard Protection）。团队成员的 Create Project、Full Production Deployment 授权页面没核对：Willis 的 Hobby 团队只有他一个 Owner。正式域名从部署的 `alias` 读（`readyState` 为 READY、`aliasAssigned` 为 true 后），或 `GET /v9/projects/{id}/domains?production=true`；`.vercel.app` 名字先到先得，不要自己拼。
- **未核实**：团队 Scope 的 Token 调 `GET /v2/user` 是否成功（文档对权限不足的 Token 只描述返回有限字段）；Expiration 的具体选项。

来源：

- [Access tokens](https://vercel.com/docs/accounts/access-tokens)
- [Access Roles 与权限组](https://vercel.com/docs/rbac/access-roles)
- [Find your team ID](https://vercel.com/docs/accounts#find-your-team-id)
- [Deployment Protection](https://vercel.com/docs/deployment-protection)、[Vercel Authentication](https://vercel.com/docs/deployment-protection/methods-to-protect-deployments/vercel-authentication)、[Get a deployment（alias、aliasAssigned）](https://vercel.com/docs/rest-api/deployments/get-a-deployment-by-id-or-url)

### EdgeOne 国际站与中国站

两个站点的规则相同，账号、Token、控制台地址分开。

| 权限              | 要求       | 原因                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Makers API Token  | 必需       | Token 绑定一个空间，没有权限或项目范围选项，能管理该空间里的全部 Makers 项目。有效期 1 天到 1 年。                                                                                                                                                                                                                                        |
| 子账号的 CAM 授权 | 用子账号时 | 主账号默认拥有全部权限；子账号、协作者和角色要管理员授权后才能用控制台或 CLI。`QcloudTEOFullAccess` 为全部权限；自定义策略至少要 `teo:CreatePagesResources`、`teo:ModifyPagesResources`，删除还要 `teo:DeletePagesResources`；`QcloudTEOReadOnlyAccess` 只读。**未核实**：子账号创建的 API Token 调网关时是否也受这些策略限制，文档没写。 |

- 前置条件：第一次使用要在控制台开通 Makers（中国站文档写明开通后自动获得免费套餐）。是否要求实名认证**未核实**。
- 国际站步骤（英文界面）：Makers 控制台 → API Token 标签页 → Create API Token → 填 Token description → 选过期时间 → Submit。国际站文档没给 API Token 标签页的直达地址，按钮打开 Makers 控制台首页。2026-12-16 用户浏览器没登录国际站，国际站界面**未核实**；按中国站的结构，API Token 可能也在 Makers 的 Settings 里。
- 中国站步骤（中文界面，2026-12-16 在已登录的控制台核对）：EdgeOne › 服务总览 › Makers › 「设置」›「API Token」→ 单击「创建 API Token」→ 填「Token 描述」→ 选「过期时间」→ 单击「提交」。中国站文档给出的 `pages?tab=api` 会跳到 `makers?tab=api`，那里也有「创建 API Token」，但列表显示「暂无数据」，已有的 Token 看不到，所以按钮改为打开 `makers?tab=settings`。
- Token 是否只显示一次、每个空间能建几个 Token：**未核实**。
- 产品名：2026-06-09 起 EdgeOne Pages 改名 EdgeOne Makers，控制台菜单、文档和 CLI（`edgeone makers`）都叫 Makers，账号和项目不变。
- 加速区域：控制台叫「全球可用区（含中国大陆）」（API 值 `global`）、「全球可用区（不含中国大陆）」（`overseas`）、「中国大陆可用区」（`mainland`），弹窗里简写为「全球含大陆」「全球不含大陆」「中国大陆」。
- 访客打不开（实测 2026-12-16 中国站默认域名返回 401）：错误码文档「401 - 鉴权信息失效」写明，区域含中国大陆时「须使用系统生成的预览链接进行访问」，链接 3 小时后失效、返回 401，对所有访客都一样；新链接在控制台项目概览右上角「预览」生成。区域不含中国大陆时，「非中国大陆网络环境可直接访问，中国大陆网络环境将返回 401 错误」。国际站规则相同。长期公开要绑定自定义域名，区域含中国大陆时域名要先完成工信部备案，不含中国大陆不用备案。中国站的域名概览页把这条写成按访客网络区分，与错误码页说法不完全一致，以错误码页和实测为准。
- 设置分成两个平台之前保存的 EdgeOne 凭据按国际站读取（旧记录里的站点字段被丢弃）。当时如果存的是中国站 Token，要在「EdgeOne 中国站」重新添加，再移除国际站那条。

来源：

- [API Token（国际站）](https://pages.edgeone.ai/document/api-token)、[API Token（中国站）](https://cloud.tencent.com/document/product/1552/127422)
- [访问权限（国际站）](https://pages.edgeone.ai/document/access-permission)、[访问权限（中国站）](https://cloud.tencent.com/document/product/1552/140779)
- [域名概览（国际站）](https://pages.edgeone.ai/document/domain-overview)、[域名与加速区域（中国站）](https://cloud.tencent.com/document/product/1552/127403)
- [错误码（中国站，401 鉴权信息失效）](https://cloud.tencent.com/document/product/1552/127391)、[Error codes（国际站）](https://pages.edgeone.ai/document/error-codes)、[改名公告](https://pages.edgeone.ai/resources/announcement-makers-rename)

### 保存时检查权限

点「验证并保存」时先只读检查 Token 的权限，代码在 `src/modules/deploy/main/permissions.ts`。只调 GET 和平台的只读接口，不创建、修改或删除任何东西；某个检查请求失败（网络错误、平台 5xx）就跳过这一项，不当成缺权限。Token 照样保存，弹窗留着列出缺的项、标出哪些是发布必需的，点「完成」关闭；什么都不缺时照旧直接关闭。缺了必需权限时平台的校验接口也会拒绝，这时只要权限检查已经确认 Token 本身有效就照样保存；Token 本身无效（检查不出缺项）时和以前一样不保存。权限名集中在 `permissions.ts` 的 `permissionNames`，和 `guides.ts` 用同一套名字，平台改名两处一起改。

| 平台       | 检查方式                                                                                                                                                                                                         | 能查出的缺项                                                                                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Cloudflare | `GET /user/tokens/verify` 与 `GET /accounts/{id}/tokens/verify` 任一为 active 后，查 `GET workers/subdomain`、`GET /zones?account.id=…`，再查第一个区域的 `GET workers/routes`，401/403 记为缺                   | Workers 脚本 · 编辑（必需）、区域 · 读取、Workers 路由 · 编辑（绑定域名时）                                             |
| Netlify    | `GET /user` 取用户 ID，`GET /accounts` 的 `owner_ids`；每个团队都不含本人时记为缺                                                                                                                                | 团队 Owner 角色（删除时）                                                                                               |
| Vercel     | `GET /v2/user` 返回 403 且不是 `invalidToken` 记为只限项目的 Token；`GET /v5/user/tokens/current` 的 Scope 加上填的 Team ID 或默认团队，查 `GET /v2/teams/{id}` 的 `membership` 和 `defaultDeploymentProtection` | Scope 或团队访问、Viewer 等只读角色、Create Project、Full Production Deployment（必需）；默认保护全部部署（公开访问时） |
| EdgeOne    | `TokenPing` 通过后调 `DescribePagesProjects`，错误码以 `AuthFailure`、`UnauthorizedOperation`、`OperationDenied` 开头记为缺                                                                                      | 子账号授权（必需）                                                                                                      |

- 只读接口分不出「编辑」和「读取」：Cloudflare 的 Workers 脚本和 Workers 路由只选了「读取」也能通过检查，要到发布或绑定域名时才报错。能确认的办法是对不存在的名字发一次 DELETE，这会动用户账号的写权限，目前不做。
- 查不到的：EdgeOne 子账号策略里有没有 `teo:CreatePagesResources` 等写操作；Netlify 团队是否默认把新项目设为私有（接口没有这个字段）；Netlify 新建站点落在哪个团队，所以只在本人不是任何团队 Owner 时提示。
- Cloudflare 的 OpenAPI 把 `PUT /accounts/{id}/workers/domains`（Workers 自定义域名）列为接受 Workers 脚本编辑，没有列 Workers 路由；[Workers 角色与权限](https://developers.cloudflare.com/workers/authorization/workers/)写明 API Token 添加自定义域名还要「区域 › Workers 路由 › 编辑」，范围是相关区域，所以两项都检查。

## 获取凭据

设置 › 网站发布 的凭据弹窗里有「前往 … 创建 Token」按钮，用系统默认浏览器打开平台自己的 Token 页面。地址写死在主进程代码里；界面只传平台，由主进程用 `shell.openExternal` 打开。

| 平台           | 打开的页面                                                                                                      | 说明                                                                                                                                                                                                                                                                                                                   |
| -------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Cloudflare     | `https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=…&accountId=*&zoneId=all&name=Delion%20Bot` | 用户 Token 模板链接，预选 `workers_scripts` 编辑、`account_settings` 读取、`workers_routes` 编辑和 `zone` 读取。页面按键的级别自动建两条策略：帐户策略（所有帐户）和区域策略（所有区域），2026-12-17 在已登录的控制台核对。用户 Token 模板里对不上的权限键会被静默丢弃，只用文档列出的键，类型写 `edit` 不写 `write`。 |
| Netlify        | `https://app.netlify.com/user/applications/personal`                                                            | 直接打开「Create a new personal access token」表单。2026-12-17 核对：`description`、`name` 参数不会填进表单，名称和有效期没法预填。                                                                                                                                                                                    |
| Vercel         | `https://vercel.com/account/settings/tokens`                                                                    | 没有预填参数：2026-12-17 核对，加 `name` 参数后 Create Token 弹窗的 Token Name 仍是空的。Scope 选团队的 Token 不需要 `teamId`；Full Account Token 发布到默认团队以外的团队时才需要，Team ID 在团队 Settings › General。只限单个项目的 Token 用不了。                                                                   |
| EdgeOne 国际站 | `https://console.tencentcloud.com/edgeone/makers`                                                               | 国际站文档没有给 API Token 标签页的直达地址，打开 Makers 控制台后切到「API Token」。                                                                                                                                                                                                                                   |
| EdgeOne 中国站 | `https://console.cloud.tencent.com/edgeone/makers?tab=settings`                                                 | 直接打开 Makers「设置」›「API Token」列表。文档给的 `pages?tab=api` 打开后列表为空，看不到已有 Token。Token 没有权限可选；2026-12-17 核对，没有参数能直接打开「创建 API Token」弹窗。                                                                                                                                  |

Cloudflare 的 API Token 粘贴进来（或输入框失焦）后，主进程用这个 Token 只读调用 `GET /client/v4/accounts?per_page=50`，只取每个账号的 `id` 和 `name` 返回界面：只有一个账号就自动填好 Account ID；有多个就按名字选；调用失败或读不到账号时提示原因，仍可手动填写。只读第一页 50 个账号，更多的账号手动填。保存时照旧先用 `GET /workers/subdomain` 验证，验证失败不保存。
来源：

- [API token template URLs](https://developers.cloudflare.com/fundamentals/api/how-to/account-owned-token-template/)、[List Accounts](https://developers.cloudflare.com/api/resources/accounts/methods/list/)
- [Netlify：Get started with the API](https://docs.netlify.com/api-and-cli-guides/api-guides/get-started-with-api/)
- [Vercel：Access tokens](https://vercel.com/docs/accounts/access-tokens)、[Find your team ID](https://vercel.com/docs/accounts#find-your-team-id)
- [EdgeOne：API Token（国际站）](https://pages.edgeone.ai/document/api-token)、[API Token（中国站）](https://cloud.tencent.com/document/product/1552/127422)

### 以后改成浏览器授权

现在四个平台都用 Token。Cloudflare 和 Netlify 可以改成在默认浏览器里授权，前提是维护者先在这两个平台用自己的账号注册 Delion Bot 应用；Vercel 和 EdgeOne 暂时做不了。

- Cloudflare：在账号的 Manage Account › OAuth clients（或 `POST /client/v4/accounts/{account_id}/oauth_clients`）建自管 OAuth 客户端。桌面应用用 PKCE（`S256`）、`token_endpoint_auth_method: none`，不需要 client secret；`grant_types` 填 `authorization_code` 和 `refresh_token`。新客户端默认 private，只有本账号成员能授权；要让所有用户授权必须改成 public，这一步不可逆，并且要用 DNS TXT 记录（`cloudflare_oauth_client_publisher=…`）验证 `client_uri` 的域名，还要有名称、logo 和至少一个非身份 scope。Scope 名和 API Token 权限名一致，以 `GET /client/v4/oauth/scopes` 为准。文档没写授权与换 Token 的端点地址、`redirect_uris` 是否接受 `http://127.0.0.1:端口` 这类 loopback 地址、refresh token 有效期，注册后要先实测。
- Netlify：在 User settings › Applications 建 OAuth app 拿 Client ID。文档示例走 `https://app.netlify.com/authorize?client_id=…&response_type=token&redirect_uri=…&state=…`，Token 放在回调地址的 hash 里，本地回调页要用一小段脚本把它交回主进程，并核对 `state`。文档没提 PKCE、refresh token 和有效期，要实测。
- Vercel：Sign in with Vercel 能拿到身份和 refresh token，但调用 Deployments、Projects 等 API 的权限目前是 private beta，先不做。
- EdgeOne：`edgeone login` 只给自家 CLI 用，文档没有面向第三方应用的授权流程，保留 API Token。

实现时沿用现有做法：`src/core/capabilities/mcp-oauth.ts` 已有 loopback 回调（`listenForLoopbackSignIn`）和用 `hostPorts().secrets` 保存授权状态的写法；授权页地址同样只从主进程写死的表里打开；access token 和 refresh token 只存在主进程和系统钥匙串里，不进渲染进程、模型、对话记录和日志。授权失败时仍可手动填 Token。

来源：

- [Cloudflare：Create your OAuth client](https://developers.cloudflare.com/fundamentals/oauth/create-an-oauth-client/)、[Create OAuth Client API](https://developers.cloudflare.com/api/resources/iam/subresources/oauth_clients/methods/create/)
- [Netlify：Generating personal access tokens with Netlify OAuth](https://developers.netlify.com/guides/generating-personal-access-tokens-with-netlify-oauth/)
- [Vercel：Scopes and Permissions](https://vercel.com/docs/sign-in-with-vercel/scopes-and-permissions)
- [EdgeOne Pages CLI](https://pages.edgeone.ai/document/edgeone-cli)

## 敏感内容扫描

打包前扫描，命中时列出文件与规则名，要求用户确认后才继续；扫描结果写入站点登记的最近部署记录。命中的内容不进日志、不进工具结果。

- 文件名规则（本项目自定）：`.env*`（默认已忽略，不会进入清单）、`id_rsa`、`id_dsa`、`id_ecdsa`、`id_ed25519`、`*.p12`、`*.pfx`、`*.keystore`、`*.jks`、`.npmrc`、`.netrc`、`.pgpass`、`.git-credentials`。
- 内容规则取 [gitleaks v8.30.1 默认配置](https://github.com/gitleaks/gitleaks/blob/master/config/gitleaks.toml) 的子集，规则名沿用 gitleaks：`private-key`、`aws-access-token`、`github-pat`、`github-fine-grained-pat`、`github-oauth`、`github-app-token`、`github-refresh-token`、`gitlab-pat`、`slack-bot-token`、`slack-user-token`、`slack-app-token`、`stripe-access-token`、`openai-api-key`、`anthropic-api-key`、`gcp-api-key`、`npm-access-token`、`shopify-access-token`、`digitalocean-pat`、`huggingface-access-token`、`linear-api-key`、`sendgrid-api-token`、`alibaba-access-key-id`、`postman-api-token`、`databricks-api-token`、`pypi-upload-token`。正则从 Go RE2 语法改写为 JavaScript 等价写法，并用 gitleaks 的关键词先行过滤。`generic-api-key`、`jwt` 误报太多，不纳入。
- 只扫描 2 MiB 以内、不含 NUL 字节的文本文件。

## 验收记录

| 平台           | 首次发布 | 原地更新 | 删除   | 默认地址大陆直连 | 自定义域名大陆直连 |
| -------------- | -------- | -------- | ------ | ---------------- | ------------------ |
| Cloudflare     | 未验收   | 未验收   | 未验收 | 未验收           | 未验收             |
| Netlify        | 未验收   | 未验收   | 未验收 | 未验收           | 未验收             |
| Vercel         | 未验收   | 未验收   | 未验收 | 未验收           | 未验收             |
| EdgeOne 国际站 | 未验收   | 未验收   | 未验收 | 未验收           | 未验收             |
| EdgeOne 中国站 | 未验收   | 未验收   | 未验收 | 未验收           | 未验收             |

失败路径（Token 失效、超限额、站点名冲突、超时）各平台都需记录错误原文与「可重试」标注是否正确。

### 手动验收步骤

用自己的平台账号在打包好的应用里逐个平台执行，结果填进上表。Token 只在 设置 › 网站发布 里填写，不要贴进对话。

1. **凭据**：在 设置 › 网站发布 添加该平台凭据。故意填一个错的 Token，确认提示平台原文且没有保存；再填正确的，确认显示「已保存」。第一个保存的平台自动成为默认平台。
2. **准备站点**：在工作区建 `site-check/`，放 `index.html`、一张图片、一个子目录页面 `about/index.html`，再放一个 `.env` 和一个指向工作区外文件的符号链接。
3. **首次发布**：在对话里让 Delion 发布 `site-check`。确认它先说明网站会公开、问新建还是更新；审批卡显示平台、新建、文件数、总大小、已忽略 `.env`、跳过的符号链接。批准后打开返回的网址，三个页面都能访问，`.env` 和链接文件访问不到。「网站」页面和 资料 › 网站 出现这条记录。
4. **原地更新**：改 `index.html` 的文字，在「网站」页面点「更新」，确认弹窗写着覆盖已登记站点；发布后同一网址显示新内容，列表仍只有一条。
5. **名称冲突**：用平台控制台建一个同名项目（Netlify 用别人已占用的子域名），再让 Delion 新建同名站点，确认被拒绝且平台上的项目没被覆盖。
6. **敏感内容**：在页面里放一段明显伪造的、形如 GitHub Token 的字符串，确认完全访问模式下也会弹出「含疑似敏感内容」的审批，工具结果和日志里没有该字符串。
7. **超时与断网**：发布过程中断开网络，确认结果标为可重试、登记表没有新记录；恢复网络后重试成功。
8. **超限额**：Netlify 一分钟内连续发布 4 次，确认第 4 次被本机限流并标为可重试。
9. **删除**：在「网站」页面删除站点，确认平台上的项目被删掉、列表移除；再试一次平台删除失败的情况（先把 Token 撤销），确认可以选择「仅从列表移除」。
10. **中国大陆可达性**：在大陆网络下分别打开默认地址和已绑定的自定义域名，记录能否直连；EdgeOne 中国站区域含中国大陆时，确认返回了临时链接且能打开。
