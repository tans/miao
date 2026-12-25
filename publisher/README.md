# MIAO · 静态作品发布器

游客可以发布到 `/guest/<slug>`。浏览器保存单作品凭证，发布人可以备份，或登录后选择领取到 `/<space>/<slug>`。旧游客地址自动跳转，作品 ID、原目录和入口保持一致。作品通过空间路径公开，浏览器在无同源权限的沙箱中执行上传作品。

## 本地运行

需要 Node.js 24 或更新。进入本目录后执行：

```sh
npm ci
MIAO_V2=1 node server.mjs
```

打开 <http://localhost:7070>。游客发布无需账号。作品文件保存在 `miao-data/.v2`，不要把该目录暴露为静态目录。管理与发布使用同一个站点。受控资源位于 `/_content/<id>/`，便于同时撤销分享页和资源直链。

试运行账号由运营人员预先配置，空间名固定。每个账号需要独立的高熵令牌。以下命令创建包含 `lin`、`kai` 的私有示例文件，示例文件应留在仓库外：

```sh
umask 077
accounts_file="$(mktemp)"
node --input-type=module -e 'import {randomBytes} from "node:crypto"; const token=()=> "miao_account_" + randomBytes(32).toString("hex"); console.log(JSON.stringify({lin:token(),kai:token()}))' > "$accounts_file"
MIAO_V2=1 MIAO_ACCOUNTS_FILE="$accounts_file" node server.mjs
```

旧账号令牌仅用于已有 CLI/API 凭证，不再作为网页登录方式；既有作品与路径不迁移或删除。账号令牌可通过 `MIAO_ACCOUNT_TOKEN` 或受限文件交给既有 CLI。新浏览器账号只使用下述 OneAuth 登录；游客凭证仍应私下交接。

## Agent 与 API

```sh
export MIAO_URL=http://localhost:7070
node publish.mjs publish ./dist --guest --path spring-demo --json
node publish.mjs export w-实际作品ID --out /private/path/spring-demo.miao-key
node publish.mjs import /private/path/spring-demo.miao-key
node publish.mjs login --token-file /private/path/account-token
node publish.mjs claim w-实际作品ID --path spring-demo --yes --json
node publish.mjs publish ./manual --mine --entry README.md --path manual --json
node publish.mjs list --mine --json
node publish.mjs status w-实际作品ID --json
node publish.mjs unpublish w-实际作品ID --yes --json
node publish.mjs delete w-实际作品ID --yes --json
```

CLI 将凭证保存在按管理站区分的私有配置目录，默认 `~/.config/miao`，可用 `MIAO_CONFIG_DIR` 指定。发布前可加 `--dry-run` 只做本地检查。向远程 Agent 交付时用 `--receipt-out` 指定上传目录之外的新文件。标准输出为一个 JSON 对象，内含公开链接和凭证保存状态。网页自动读取本浏览器已有的游客凭证；跨设备领取仍可使用 API。

路径冲突会保留暂存。可执行 `node publish.mjs commit <id> --path <new-slug> --json`，用新请求键提交现有暂存。显式允许自动改名时用 `--on-conflict suffix`。领取冲突需要手动确认新名称。请求结果未知时先执行 `status`，可用原 `--idempotency-key` 和原参数执行 `commit`。

HTTP API 使用 JSON 和 Base64 文件字段，网页和 CLI 使用同一校验：

| 方法与地址 | 请求与响应 |
| --- | --- |
| `GET /v1/paths/<slug>?space=guest` | 返回规范地址、可用性和名称建议。账号使用 `space=mine` |
| `POST /v1/uploads` | 传 `space: "guest"` 或 `"mine"`、可选 `entry`、可选 `title` 和 `files: [{path,base64}]`。返回 ID、到期时间，游客只在此响应收到一次 `guest_token` |
| `POST /v1/works/<id>/publish` | 传 `{ "path": "spring-demo" }` 和 `Idempotency-Key`。省略路径可自动生成。返回入口校验结果与公开链接 |
| `GET /v1/works/<id>` | 返回状态、入口及清单。连接中断后先查询此接口 |
| `GET /v1/me/works?offset=0` | 账号作品、用量和下一页偏移 |
| `POST /v1/works/<id>/claim` | 使用账号授权、`X-Guest-Token` 及 `Idempotency-Key`，传 `{ "expected_space": "lin", "path": "spring-demo" }` |
| `POST /v1/works/<id>/unpublish` | 同时撤销新旧地址和内容直链，下架仍计入用量 |
| `DELETE /v1/works/<id>` | 放弃暂存或清理已下架作品，成功后释放字节，保留已使用路径 |
| `POST /v1/reports` | 传分享链接或内容直链 `url` 及 `reason` |

账号令牌和游客凭证可放在 `Authorization: Bearer <token>`。同时需要两者时把游客凭证放在 `X-Guest-Token`。网页通过同源会话和请求 Origin 校验授权。接口返回结构化 `error.code`、`error.message`、可选字段及 `request_id`。重试发布或领取时使用原请求键和原参数。变更参数后使用新键。限流响应带 `Retry-After`。

## 试运行部署

以单实例 Node 进程运行并挂载持久磁盘。反向代理将管理、作品和 `/_content/` 统一转发到发布端口，保留原始 Host，按 `Cache-Control: no-store` 直达源站。为 `/_content/` 保留响应级 CSP 和 CORS，代理上游时可剥离该路径上的 Cookie 和 Authorization。关闭代理缓存、CDN 缓存及旧响应兜底。

| 配置 | 作用 |
| --- | --- |
| `MIAO_V2=1` | 启用发布器和管理界面 |
| `MIAO_ADMIN_ORIGIN` | 单一公开站点，例如 `https://m.minapp.xin` |
| `MIAO_DATA_DIR` | 私有持久目录。只授予发布进程读写权 |
| `MIAO_ONEAUTH_ISSUER` | OneAuth HTTPS 源；生产 `https://m.minapp.xin` 默认 `https://oneauth.minapp.xin`，本地可显式配置 localhost。 |
| `MIAO_ACCOUNTS_FILE` | 旧 CLI/API 账号 JSON。形如 `{"lin":"miao_account_<64 个小写十六进制字符>"}` |
| `MIAO_OPERATOR_KEY` | 可选运营令牌，格式为 `miao_operator_` 加 64 个小写十六进制字符 |
| `MIAO_OPERATOR_KEY_FILE` | 从受限文件读取运营令牌，可用服务管理器注入 |
| `MIAO_ADMIN_PORT` / `MIAO_BIND` | 默认 `7070` / `127.0.0.1`。旧版监听参数见下方 |
| `MIAO_ACCOUNT_QUOTA_BYTES` / `MIAO_STORAGE_QUOTA_BYTES` | 默认每账号 500 MiB、全站 5 GiB |
| `MIAO_PAUSE_PUBLISH=1` / `MIAO_PAUSE_CLAIM=1` | 独立暂停新增发布或领取，已有访问和下架仍可用 |

代理允许管理上传请求最多 70 MiB，给公网入口配置按来源限流，并给内容请求设置独立并发限制。服务端默认每份作品最多 500 个文件、50 MiB，单文件最多 20 MiB。暂存 30 分钟到期，上传入口每分钟全站最多 30 次、并行 3 次。试运行先使用固定样例，监测 429、容量、响应时延和直链撤销。

使用运营令牌查询 `GET /v1/operator/reports`、`GET /v1/operator/metrics`。复核时对 `POST /v1/operator/review/<report-id>` 提交 `{ "action": "block", "reason": "复核说明" }`。另可选 `dismiss`，或对运营隔离选 `restore`。运营隔离覆盖作品的新旧分享地址和所有直链。代理日志应排除凭证请求头、Cookie、请求体和查询参数。响应指标为当前进程累计值，重启会清零。

停机备份整个持久目录，包含作品对象、路径占用记录和受限的 .v2/token-key（用于重获个人 Token）。正常 SIGTERM 会退出并释放写锁。若进程被强制终止，核对 `.v2/writer.lock` 所记 PID 及确无其它实例后，才可以移除锁并重启。备份恢复时使用同一组域名。发布过的地址在下架和删除后仍保留占用。

## 验收

```sh
node --test publisher.test.mjs
```

v2.1 的浏览器、CLI、API 和异常流程查看 [产品验收表](../docs/PRODUCT-REQUIREMENTS-v2.1.md#16首版验收用例--正常流程)。代理接通后，分别从干净浏览器、管理会话和外部网络打开分享地址。重点检查根相对资源、深层 Markdown 链接、领取后带查询参数和锚点的旧址，以及下架或隔离后的直链。

## v1 兼容

旧版内容端口由 `MIAO_CONTENT_PORT` 设置，默认 `7071`，已有部署可保留独立的 `MIAO_CONTENT_ORIGIN`。按旧方式运行 `MIAO_ANONYMOUS=1 node server.mjs`，浏览器访问原发布页，Agent 使用 `node publish.mjs http://localhost:7070 ./作品 workshop-demo`。已有作品继续由旧内容域的原地址读取。v2.1 服务可用 `MIAO_ADMIN_KEY` 启用团队旧入口 `/legacy`，保留 `/publish`。根目录静态工作台仍按原方式发布。


### 发布版本
页脚显示 `publisher/package.json` 中的产品版本（如 v2.1.1）及部署提交号。`GET /version` 返回 `version`（数字版本）与 `commit`（完整 SHA；开发环境无 REVISION 时为 null）。发布应用变化时同步更新 package.json / package-lock.json，部署健康检查仍只比较 commit。


## OneAuth 网页账号
- 点击登录 → MIAO 生成一次性浏览器 state（10 分钟），跳转 OneAuth 的 `/login?return_to=...` → 已验证邮箱、用户确认 → 回调 `/auth/oneauth/callback?state=...&token=...`。
- MIAO 服务端仅向预设 issuer 的 `/public-key.pem` 取公钥，独立验证 Ed25519 签名、issuer、完整回调 audience、iat/exp（60 秒）、一次性 state 和浏览器 HttpOnly Cookie。成功后创建自己的 HttpOnly 会话，并立即 303 返回干净的本地路径；不将原 JWT 保存在浏览器。会话摘要和有效期保存在私有 catalog 中，更新或重启不会清除 12 小时内的登录状态，退出登录立即撤销。
- 按 issuer 与规范化邮箱的哈希在私有 catalog 中绑定个人空间，初始名称随机分配。已登录用户可在「设置」改名，自动补齐 u- 前缀（总长度 3–48 个字符）。首次登录无需填写空间名。系统检查冲突并保留旧空间名。已有作品保留 ID，旧路径的子路径和查询参数会随 302 跳转到新地址。个人 Token 在改名后仍可用。
- 生产站默认 issuer 即 `https://oneauth.minapp.xin`，无需注册 client ID、密钥或另做配置。自托管环境可用 `MIAO_ONEAUTH_ISSUER` 配置自己的 OneAuth 源，空值关闭（不恢复旧网页登录）。
- 接收站的反代必须不记录回调 query/token。当前生产 MIAO 上游是 `http://127.0.0.1:17670`：如使用 Nginx/OpenResty，请在实际 vhost 增加精确的 `location = /auth/oneauth/callback`，继承现有安全配置及代理头，设置 `access_log off;`，代理至该上游；其他日志、监控也需脱敏查询。这个服务器配置不由代码推送自动修改，需操作者核对。OneAuth 管理员默认密码应在真实对外使用前修改。
- 测试：`node --test oneauth.test.mjs` 不需 npm 依赖；完整 HTTP/领取/持久化验收需先 `npm ci`，再 `node --test oneauth-http.test.mjs publisher.test.mjs release.test.mjs`。真实 SMTP、线上回调和现有旧账号的显式迁移均不假定已完成。


### 个人 Agent Token 与已有空间绑定
- 登录后无发放记录的个人账号默认获得一个 API Token，新发放的 Token 可在「设置」重新查看；服务端保存摘要和 AES-GCM 密文，密钥保存在私有持久目录 .v2/token-key。旧版仅存摘要的 Token 在该账号下次登录时自动替换为可重新查看的 Token，原 Token 失效。分别复制 Token 和 Agent 提示词，通过私有环境给 Agent 设置 `MIAO_TOKEN`。生产站的 [Agent 接入](https://m.minapp.xin/agent) 提供游客和个人空间的 curl 示例。已可查看的令牌不会重复生成。
- 在「设置 → API Token」可轮换或撤销。撤销后可以手动生成新令牌。
- `GET /v1/me/token` 查询状态，`POST /v1/me/token` 用 `expected_space` 发放（登录初始化另传 `default: true`，轮换另传 `replace: true`），`DELETE /v1/me/token` 用 `expected_space` 撤销。用 `PATCH /v1/me/space` 传 `expected_space` 和新 `space` 改名。账号设置要求 OneAuth 浏览器会话，修改操作校验同源。
- 旧空间绑定（可选）：当前空间没有任何作品且已撤销个人 API Token 时，可通过受保护的 POST /v1/me/link-legacy 接口，提交原空间名、原账号令牌及明确确认后绑定已有空间（不在日常界面展示）。不会合并、移动作品或改链接，旧令牌随即失效；手动生成个人 Token 交给 Agent。不能证明本人空间、已绑定他人、或新空间非空时拒绝，不提供自动迁移或重置。
- `npm ci` 后运行 `node --test account-credentials.test.mjs oneauth.test.mjs oneauth-http.test.mjs publisher.test.mjs release.test.mjs`；前两项可不安装依赖直接执行。

网页「空间」以在线、未发布、已删除、游客四个标签分别展示内容；在线文件可点击独立公开链接，下架或删除后仍禁止访问。
