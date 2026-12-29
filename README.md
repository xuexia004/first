# ContribLens v0.7.0

ContribLens 是支持桌面和移动浏览器的开源贡献工作台。你可以发现 GitHub Issue、核对已有工作、调查源码、制作多文件补丁、记录回归结果，再准备和跟进 PR。**留言、提交代码、推送分支和发布 PR 均由你完成。**

[v0.7.0 CodeGraph 调查与两个真实案例](docs/launch-0.7.0.md) · [v0.6.0 变更与 mypy 实测](docs/launch-0.6.0.md) · [v0.5.0 修复清单与验收结果](docs/launch-0.5.0.md) · [上一版性能基线](docs/launch-0.4.1.md)

## 直接体验演示

双击下载包中的 `showcase/index.html`，或在演示站点中点「演示指南 → 体验 #218」。Pi 可以预览修改建议、生成差异和检查文档。核对三项证据后，确认 PR 草稿并模拟合并。演示版只用虚构样例，所有操作都在浏览器内完成，不调用 GitHub、模型或后端。进度只存储在当前浏览器，换电脑或修改本地文件路径可能无法恢复。在手机上，点选一条 Issue 即可原位展开详情并进入工作区。

要搜索真实仓库或查看趋势，请按下面的方式启动完整版。下载包解压后也可直接在项目根目录用 Python 3.11+ 运行 `python3 server.py`，打开 <http://127.0.0.1:3000> 进入游客模式。两个版本使用不同的存储键，演示版不会读取完整版的工作记录。

## 试用 CodeGraph 调查

下载包已包含构建结果。使用 Python 3.11+ 和 Node.js 22.19+ 或 24，在解压后的项目目录运行下列命令，即可以游客模式体验真实调查。

```sh
npm ci --omit=dev
python3 server.py
```

打开 <http://127.0.0.1:3000>，搜索 `repo:Delgan/loguru 1244`。如果该任务已关闭，请选择另一条开放且有报错栈的 Issue。进入工作区，点「源码调查 → Pi 深度调查」。线索栏可填 `get_ctime_linux` 等标识符。点击两侧节点切换视角，点「查看源码」核对具体行。报告可导出为 Markdown。

- 源码仓库没有预构建文件，按下方「不使用 Docker 的开发方式」执行完整的 `npm ci` 和 `npm run dev`。单独启动 Vite 需要另行启动 Python 接口。
- 后端使用 [CodeGraph 1.6.7](https://github.com/colbymchenry/codegraph) 建索引。请保留 npm 可选依赖，或用 `CODEGRAPH_BIN` 指向同版本的可执行文件绝对路径。Docker API 镜像包含该工具。无需向浏览器、Pi 或 GitHub 安装插件。
- 默认 Pi 根据符号和静态调用关系选择下一步。配置 Ollama 后，在 Pi 侧栏选中模型，**手动输入**「深度调查源码」和线索可启用模型选择和解读。未配置模型时也能追查并导出报告。验收中用的子 Agent 只参与了本次测试。
- 仅完整版的公开 GitHub Issue 支持调查。独立演示无外部网络，Vercel 游客包和设置 `CODEGRAPH_DISABLED=1` 的站点保留目录浏览。

## 启动完整版

### 用 Docker Compose 运行

下载包已有 `dist/`。从源码开发时，先用 Node.js 22.19+ 或 24 执行 `npm ci` 和 `npm run build`。安装 Docker Compose v2 后，在项目根目录用 Python 3.11+ 初始化配置。

```sh
python3 scripts/init_compose.py
docker compose up -d --build --wait
```

打开 <http://127.0.0.1:3000>。首次启动会生成 PostgreSQL 17 数据卷，执行 Alembic 迁移并向受限应用角色授权。数据库不映射主机端口，网页仅绑定本机。已有 `.env` 时跳过初始化脚本。若端口被占用，在 `.env` 中修改 `APP_PORT` 后重新启动。请单独保管数据库密码。执行 `docker compose down` 保留数据卷，带 `-v` 会删除数据。更换 PostgreSQL 管理员密码时需同步更新数据库本身，修改环境变量不会重置已有数据卷。

若网络使用自定义 TLS 根证书，构建或查询 GitHub 出现证书错误，可以提供受信任的完整 CA 证书包。以下命令同时将其挂载到依赖安装步骤和运行时。保持 TLS 校验开启，勿把私钥放进该文件。

```sh
export CONTRIBLENS_CA_BUNDLE=/etc/ssl/certs/ca-certificates.crt
docker compose -f compose.yaml -f deploy/compose.ca.yaml up -d --build --wait
```

### HTTPS 与公开部署

个人预览继续使用平台的 HTTPS 和所有者验证。公开完整版请先准备独立域名和服务器，将 DNS 指向该服务器，开放 TCP 80、443 端口，并安装 Docker Compose 2.24.4 或更新版本。先按上文初始化配置并构建前端，将 `SITE_HOST` 设为域名，不带协议、路径和端口。配置 GitHub 登录时使用同一 HTTPS 源地址。通过以下方式启动，后续更新服务时也保留两个 Compose 文件。

```sh
docker compose -f compose.yaml -f deploy/compose.https.yaml up -d --build --wait
```

只有 Caddy 对公网开放。它会申请和续签证书，普通 HTTP 页面跳转至 HTTPS，明文 API 及写入请求会被拒绝。转发仅信任指定的内部代理。不要在公共部署中加载 `deploy/compose.personal.yaml`，也不要公开应用容器的 3000 端口。开发服务器、标准库游客版和单文件演示均不属于这套生产部署。

- 在 `/privacy.html` 和 `/terms.html` 检查政策与条款。个人预览默认不展示联系方式。公开前用 `SITE_OPERATOR` 和 `SITE_CONTACT_EMAIL` 设置运营主体和公开邮箱，按实际运营地区、服务和数据流复核文本。现有版本仅使用必要的认证 Cookie。添加广告或非必要追踪前请重新评估同意义务。
- 默认禁用索引。在准备好公开收录的 HTTPS 网站上显式设置 `SITE_INDEXABLE=1`。检查 `/robots.txt`、`/sitemap.xml`、首页规范地址和 `/share.jpg`。网站地图只含首页、隐私和条款。个人预览保持禁止收录。访问控制由上游身份验证完成。
- 公开只读响应启用压缩，带内容指纹的静态资源长期缓存。API 按请求类型限制每分钟频率，搜索、按 Star 找仓库、扫描和推荐共享每个来源每分钟 12 次的额度，趋势和批量 Star 查询共享每分钟 20 次的额度，超限返回 429 和 `Retry-After`。计数保存在单个后端进程中。使用多个进程或实例时，请在共享网关或集中存储中实施统一限流。
- 完整版和离线版的构建命令均会运行 `scripts/check-frontend.mjs`，检查常见凭据格式、敏感文件与构建环境中已知的密钥值。密钥仅配置在服务端，请勿通过 `VITE_*` 变量注入客户端。检查无法识别所有秘密，已经泄露的密钥应立即撤销并轮换。

### 可选的独立游客包

需要完整的账号与同步功能时，使用上面的 Docker Compose 方式。只需演示真实 GitHub 只读功能时，也可在已构建的项目根目录运行 `python3 scripts/stage_public.py ../contriblens-guest`，将前端和 Python 函数导出到仓库外的新目录。脚本只复制列出的运行文件，不上传或发布。不要在输出目录内存放凭据或数据库备份。

该目录带有 Vercel 配置，入口为 `api/index.py`。生产域名可用 `APP_ORIGIN` 指定，否则读取平台的部署域名。此入口禁用数据库登录、GitHub App 注册、统计报表和本机模型，所有进度保存在当前浏览器。公开服务仍受 GitHub API 配额和托管平台超时限制。

### 访问统计

Compose 默认将每日计数写入独立的 `statistics` 卷。直接运行 Python 时，只有配置 `CONTRIBLENS_ANALYTICS_DB` 后才启用。服务器按 UTC 日期和固定功能名累计成功 GET 请求，启动、读取或写入时清理超过 30 天的计数。不会在统计表中写入账号、IP、搜索参数或 Issue 内容。刷新、预加载、自动测试也会计数，数据不能用作独立访客数或用户转化率。

个人部署可通过 `/_reports/usage` 查看汇总。公开部署未提供这个页面，管理员可在项目目录查看数据。

```sh
docker compose -f compose.yaml -f deploy/compose.https.yaml exec -T web python -m backend.analytics
```

### 启用 GitHub 登录

未配置 OAuth 时可用游客模式。要在两台设备上同步，需要两台设备访问同一个后端。共享部署应把本地端口置于 HTTPS 反向代理后，并使用固定域名。

#### 仅限环境所有者访问的个人站点

站点已有 HTTPS 和上游身份校验，并且只有拥有者可以访问时，可通过 [GitHub App 清单](https://docs.github.com/en/apps/sharing-github-apps/registering-a-github-app-from-a-manifest) 开通登录。**不要在公开、共享或可绕过上游身份校验的服务上启用此入口**，首次访问者可能抢先配置登录应用。该模式仅支持一个后端进程。保留稳定的源地址和数据卷。

```sh
export APP_ORIGIN=https://your-private-host.example
docker compose -f compose.yaml -f deploy/compose.personal.yaml up -d --build --wait
```

打开「个人空间 → 创建 GitHub App」，在 GitHub 核对名称和网站地址，确认创建并授权。创建请求与当前浏览器绑定，30 分钟内有效。应用不申请仓库权限，不订阅事件。登录只使用 GitHub 身份。服务端将源地址与客户端凭据写入独立的 `github_identity` 卷，丢弃应用私钥和 webhook 密钥。该卷包含明文凭据，请限制主机和备份的访问权限。配置成功后入口切换为「GitHub 登录」。更换域名或重新部署前，请同步核对 GitHub 回调地址及凭据配置。

#### 共享部署或本机开发

1. 在 [GitHub OAuth Apps](https://github.com/settings/applications/new) 创建应用。Homepage URL 填网站源地址，例如 `http://127.0.0.1:3000`，Authorization callback URL 填 `http://127.0.0.1:3000/api/auth/github/callback`。换成线上站点时，两项都需替换为真实 HTTPS 地址。
2. 将 `GITHUB_CLIENT_ID` 和 `GITHUB_CLIENT_SECRET` 写入本机 `.env` 或部署平台的后端密钥配置。设置 `APP_ORIGIN` 为浏览器访问的精确源地址，包含非默认端口，末尾不加斜杠。Compose 留空时使用本机地址和 `APP_PORT`。不要将密钥写入前端、提交仓库或发到聊天中。
3. 运行 `docker compose up -d --wait`。点击「个人空间 → GitHub 登录」，授权后核对账号和同步状态。授权仅用于读取 GitHub 数字 ID 与登录名，不申请仓库写权限，不持久化 GitHub 访问令牌。
4. 进入「账户与同步」即可手动同步、设置 Pi 对话同步或退出当前浏览器的会话。退出后可继续编辑原游客草稿。其他设备需单独退出。

使用 GitHub 授权码流程、一次性 state、PKCE、HttpOnly 会话 Cookie 与写请求来源检查。授权尝试 10 分钟有效，会话 7 天有效。线上启用 Secure Cookie。请为代理配置 HTTPS、请求限流、超时、数据库备份及恢复演练，避免将查询参数、Cookie、请求体或令牌写入访问日志。尤其要限制登录入口、GitHub 查询和模型端点。服务健康检查 `/api/health` 仅指示 HTTP 进程状态。

### 同步范围

| 数据 | 游客 | 登录后 |
| --- | --- | --- |
| 个人资料、偏好、收藏、公开 Issue 快照、任务来源及归档状态、核对进度、英文草稿、调查摘要、PR 草稿和跟进 | 此浏览器 | 按 GitHub 账号同步 |
| Pi 问答 | 此浏览器 | 每台设备默认关闭。开启后进入独立云端会话，每个上下文最多 10 轮问答，不迁移原有本机对话 |
| 最近搜索、源码副本、CodeGraph 图谱及报告、补丁、运行命令、原始输出、验证详情、旧版未分离的 PR 正文 | 此浏览器 | 不加入账号同步，换设备后重新载入并验证 |

登录不会上传游客记录。关闭 Pi 同步会恢复本机对话，已有云端对话仍保留。若要删除某条云端会话，在开启同步时进入对应 Issue，点击「清空当前对话」并等待同步完成。不要将私有信息写入问答或手填的同步字段。源码检查和模型请求的处理范围另见下方。

编辑会先在本机保存。在线时自动同步，窗口可见时约每 8 秒检查更新，网络恢复或切回页面会重试。离线期间已打开的工作区可以继续编辑，重新打开时需要联网确认登录身份。两端同时修改同一任务时可下载两个版本并选择其一。偏好和 Pi 对话的冲突在「账户与同步」里处理。单条同步请求上限 512 KiB，单账号上限 4,096 个键及 32 MiB 内容。删除后保留空值和版本号，防止旧设备重新写回已删除的内容。

账号和游客使用独立的浏览器存储空间。退出登录会撤销当前浏览器会话并保留按账号区分的缓存和未上传修改。能访问浏览器配置文件的人仍可能读取这些数据。请只在可信设备上使用，公用电脑上应在确认同步及备份后清除站点数据。

### 不使用 Docker 的开发方式

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install -r requirements.txt
npm ci
npm run dev -- --host 127.0.0.1
```

Vite 将 `/api` 代理到本机 FastAPI。若启用账号，启动前在进程环境中提供 `DATABASE_URL`、`APP_ORIGIN`、`GITHUB_CLIENT_ID`、`GITHUB_CLIENT_SECRET`。此方式不会自动读取 Compose 的 `.env`。开发地址通常为 `http://127.0.0.1:5173`，需同步调整 OAuth 回调。数据库 URL 支持 `postgresql://` 和 `postgresql+psycopg://`。先用迁移角色执行 `alembic upgrade head`，再把 `DATABASE_URL` 切换到无超级用户和 BYPASSRLS 权限的应用角色。最小授权见 `deploy/bootstrap.py`。应用按会话所属用户过滤，同时在 PostgreSQL 事务内设置行级安全策略所用的用户 ID。

使用构建好的页面时运行 `python -m backend.app --port 3000` 或 `npm start`。只想在单机以游客身份查询真实仓库时，下载包仍支持 Python 标准库入口 `python3 server.py`，该入口不启用账号。

## 找到适合你的 Issue

首页按偏好语言和轮换语言向 GitHub 查询公开、开放、未指派的 Issue。每批最多查询三个语言窗口，每个仓库最多两条，合计最多 48 条。查询缓存约五分钟。「换一批」在当前候选中打乱推荐顺序，尽量避开刚看过的任务，不额外发起搜索。可切换到「推荐分」按分数排序。遇到 API 限流时，可选择「演示练习」继续体验。

1. 在「个人空间 → 推荐偏好」选择技术栈、贡献方向、参与经验和可投入时间。也可添加自己的标签。默认选择 Python、TypeScript 和文档。
2. **手动搜索**　点击「GitHub 搜索」，输入关键词，选择语言、任务方向、新手友好或未指派，也可以直接输入 GitHub 搜索条件，例如 `MCP language:Python label:"good first issue" no:assignee`。点击「套用我的偏好」可预填条件。旁边的「在列表中搜索」只筛选已加载的内容。
3. **请 Pi 查找**　打开「Pi 助手」，选择「按偏好搜索 GitHub」或输入「帮我找适合新手的 Python 文档 Issue」。偏好搜索用第一种已知语言和一个任务标签缩小范围，默认限定未指派。当前最多取 12 条开放 Issue，再按全部偏好重排。Pi 推荐其中最多 3 条，排除已知已指派或已有相关 PR 的任务。排名只反映本次结果窗口。
4. 查看匹配项和分值。总分由技术栈（30）、贡献方向（22）、经验（16）、可投入时间（12）、收藏过该仓库的任务（10）和近期更新（10）组成。仅命中标题或仓库名关键词时技术栈得 18 分。难度和范围按标题与标签估算，匹配分不代表可以认领。选中搜索结果后，点「核实并进入工作区」获取最新仓库语言、负责人、PR 和讨论。搜索结果需进一步核实。新证据可能改变推荐分或分类。

搜索通过 [GitHub Search API](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests) 读取公开数据，无需提供令牌。一个新查询通常消耗一次搜索请求，同一分钟内重复条件使用短期缓存。单条任务核查通常需要 4 到 6 次常规请求。搜索和常规接口各有配额，可能受共享出口和二级限流影响。遇到限制请等待后再试，参见 [GitHub REST API 请求限制](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)。

### 按 Star 找仓库或筛选 Issue

- **从项目入手**　打开「GitHub 搜索」，选择项目语言，设置仓库 Star 上下限或点「10k+」，点击「先按 Star 找仓库」。此时只按范围和项目语言查询 GitHub 仓库，最多展示 12 个可用候选。选择一个仓库会填入仓库限定词，原有关键词、标签和负责人条件仍用于下一步的 Issue 搜索。已输入仓库限定词时会直接在该仓库搜索。
- **从 Issue 入手**　直接点「搜索 Issue」时，先获取最多 12 条匹配结果，再按 Star 范围筛选。发现、收藏和草稿列表也可通过「筛选」设置范围或按 Star 数排序。上下限均包含端点。未知数值会在排序中排在末尾，设置了区间时被排除，可以重试。演示仓库使用样例数值。

### 仓库趋势

选择顶部「趋势」，可查看近 24 小时、7 天或 30 天内新建 Issue 或新增 Star 最多的 30 个仓库。默认展示近 7 天新建 Issue 榜。关闭「至少 5 个账号参与」会纳入单个账号批量创建的记录。点击仓库名可查看 GitHub 原站，点「查看 Issue」可搜索当前仍开放的任务，点「返回趋势」保留原榜单条件。

数据来自 [ClickHouse Playground](https://play.clickhouse.com/) 的 GitHub 公开事件镜像。时间窗口截至镜像最近完整分钟，按本地时间显示。Issue 按仓库与编号去重，包含后来关闭的任务，不含 PR。Star 统计加星事件，未扣除取消加星。该榜单与 GitHub Trending 的算法不同。数据可能延迟或包含自动化账号，请结合维护者反馈和贡献指南判断项目是否适合参与。

## 阅读与追踪 Issue

进入工作区会把任务加入「进行中」。可切换任务、回到「发现 Issue」继续浏览，或将任务归档到「贡献记录」。从记录继续时会恢复任务。已合并的 PR 仍可在贡献记录查看。

- 「要解决什么」按原文标题、段落和清单提取问题、复现步骤、预期和验收条件，另列讨论摘录。普通待办与明确验收分开标识。缺失的目标需要向维护者确认。此处采用本地规则，保留原文语言。
- 页面提供原文、作者、仓库链接与元数据、关联 PR 和讨论时间线。实际 GitHub 原文采用 Markdown 渲染，外部图片只显示链接。时间线每页最多 50 个事件，可翻页或仅看评论。遇到缺失或限流时，请对照 GitHub 原文核实。
- 「进行中」的追踪按钮按需获取状态、标题和评论数。工作区的「刷新动态」重读当前时间线页，缓存约 30 秒。「刷新证据」另外核对负责人和 PR，证据变化后需重新核对。仓库元数据缓存约 10 分钟。站点不会在后台代用户发言。

## Pi 助手

Pi 助手在桌面使用侧栏，在手机使用全屏对话框。打开时按需加载开源 [Pi Agent Core](https://github.com/earendil-works/pi/tree/v1.12.0/packages/agent)（MIT，`@earendil-works/pi-agent-core@1.12.0`）。在「演示练习」中选中 #218，打开「Pi 助手」，点「演练修复与验证」。Pi 会读取证据、定位演示文件、准备修改、生成差异并对比检查。点击「采纳补丁并查看验证」后才写入当前浏览器。此时完成 3 项准备，你仍需人工核对三处证据。

| 你可以输入 | 操作 |
| --- | --- |
| 推荐当前列表前 3 条 | 根据偏好重排当前已加载的候选项 |
| 分析当前 Issue | 汇总证据、分工和下一步 |
| 起草英文留言 | 预览并选择是否保存到草稿箱 |
| 调查相关源码 | 读取候选文件与贡献指南片段，定位源码行，供你选择目标 |
| 深度调查源码 get_ctime_linux | 追查公开源码、调用关系、候选测试、历史 PR 与贡献限制，先预览再保存报告 |
| 生成修改建议 | 演示使用样例，真实仓库需先选定文件并启用本机模型 |
| 检查当前补丁 | 生成差异、静态检查，列出已有回归记录或提示运行测试 |
| 下一步做什么 | 根据实际进度查找最先缺少的准备工作 |
| 准备 PR 草稿 | 检查提交前缺口，预览英文草稿 |
| 跟进 PR #123 | 获取当前仓库对应 PR 的真实状态与评论数量，演示使用本地模拟数据 |

- **快捷任务**用规则匹配常见指令，交给 Pi 执行受限工具。无需 API 密钥或大模型。快捷按钮始终执行指定操作。
- **本机模型**用于自由问答和选择工具。按照下方 Ollama 说明配置后，在侧栏输入框左下角切换。Pi 只接受已注册的工具名，参数来自当前页面和用户输入。任务可停止。模型没有终端、任意网络请求或 GitHub 写入权限。
- 每条 Issue 分开保留最近 10 轮文字记录，可在侧栏顶部清空。候选改动只保留在当前会话中。切换 Issue 或关闭侧栏会放弃未采纳的建议。如果你编辑过工作区，旧建议会失效。Agent 不会替你勾选证据、确认审核、运行真实仓库的测试、发表评论或发布 PR。

## 用演示 Issue #218 走完流程

演示不需要 GitHub、Docker 或模型。54 条样例的分类数量参考历史扫描，Issue 内容、人物、PR 和练习文件均为虚构。下面的超时设置只适用于演练。

1. 完整版先选「演示练习」。在「发现 Issue」搜索 `#218`，选中 **Document client timeout defaults**，点击「进入贡献工作区」。依次展开 Issue 原文、负责人和关联 PR、近期讨论，逐项核对并勾选。编辑英文留言，可保存到「草稿箱」。
2. 进入「源码调查」，点击「载入演示文件」。阅读贡献指南、`docs/client.md` 和预填的修改计划。
3. 在「复现与修改」点击「运行原文检查」，观察缺少默认值和覆盖示例的提示。点击「采用示例修改」，再点「生成补丁并检查」。
4. 在「回归验证」对照差异和前后输出。内置检查应找到默认 30 秒的说明和 `client = DemoClient(timeout=60)`。它只检查示例文档，未运行上游 SDK。
5. 在「PR 与跟进」核对标题、正文和验证结果，勾选审核后点击「模拟提交 PR」。切换模拟状态，写下跟进备忘。可从「贡献记录」继续任务，或在工作区「导出记录」为 Markdown。演示不会向 GitHub 发布内容。

## 参与真实项目

1. 在「个人空间」中设置「推荐偏好」，再用「扫描仓库」输入公开仓库名（如 `modelcontextprotocol/python-sdk`）或 GitHub 仓库网址。按关键词、标签和语言筛选，可收藏候选 Issue。
2. 对照 GitHub 原文核实三项证据后逐项勾选。工作台交叉检查时间线与最近更新的最多 100 个开放 PR，展示明确引用，单列相似标题。在「负责人和关联 PR」中，可以通过 GitHub 再按编号、模块名或错误信息检索 PR。标题相似、查询不完整、暂未发现引用均不能保证无人处理。匹配分与任务状态独立。认领前请点击「刷新证据」，结果变化会清除旧勾选并保留草稿。英文留言来自模板，请按项目规范修改并自行发布。
3. 在「源码调查」点击「Pi 深度调查」查看调用图和报告，或点击「查找相关源码」浏览文件。工作台按 Issue 关键词排列默认分支指定提交的候选路径，最多显示 5,000 条。阅读贡献指南，点击行号定位原文，选择「设为修改目标」。也可直接点「浏览目录」逐级查找，切换目录按需获取内容。选定目标后可用「保留改动并添加文件」纳入同一提交中的其他文件。每份补丁最多修改 8 个已有的 UTF-8 文本文件，每个原文件读取上限 100 KiB，补丁总计最多 1 MiB。建议用英文填写调查结论与修改计划，它会进入 PR 正文。
4. 在「复现与修改」展开「如何取得相同版本的源码」，按提示检出对应提交。在项目环境复现问题，记录命令和现象。完成编辑后，等到「已保存到本机」再刷新或关闭页面。生成补丁并审阅差异，下载 `contriblens.patch`。静态检查包含变更、冲突标记、常见凭证格式，以及 Python、JSON、TOML 的语法检查。网页不会执行仓库代码。
5. 在自己的分支上应用补丁并按贡献指南运行测试。在「回归验证」填写实际命令、修改前后结果和结论，或导入下方 CLI 记录。若确实无法运行，填写原因并选择「说明原因后跳过」。跳过会单独标记。修改文件后需重新生成补丁和验证。

假设补丁放在目标仓库的上一级目录，在目标仓库根目录执行以下命令。若已在本地做了相同修改，直接审阅差异即可。

```sh
git apply --check ../contriblens.patch
git apply ../contriblens.patch
git diff
```

**发布和跟进**　完成前四步后，将审阅后的改动提交并推送到自己的 Fork。在「PR 与跟进」核对草稿、填写 Fork 用户名和已推送的分支，勾选审核后打开 GitHub 比较页。正文过长时按提示手动复制。确认目标分支和差异后，在 GitHub 发布。回到「跟进 PR」输入同一上游仓库的 PR 链接或编号，点击「关联 PR」。用「刷新状态」查看 PR 状态及评论数，手动记录反馈。

## 可选工具

### Docker 回归对比

需要 Git、可用的 Docker 引擎和**已在本地准备好的 Linux 镜像**，镜像须包含 `/bin/sh`、`tar` 和项目测试依赖。CLI 不拉取镜像。将目标仓库的 `HEAD` 对齐工作台选定的基线提交，在 ContribLens 目录运行以下示例。按实际项目替换仓库路径、镜像和测试命令，输出文件须尚不存在。

```sh
python3 contriblens_cli.py --repo ./project --patch contriblens.patch --image python:3.12-slim --output result.json -- python -m unittest discover
```

CLI 支持工作台生成的单个或多个文件的统一差异，拒绝重复路径、新建、删除、重命名及模式变更。CLI 从 `HEAD` 导出普通文件，忽略未提交修改，在两个独立的断网容器中测试原版和打补丁后的副本，不改动目标仓库。上限为 20,000 个文件、128 MiB，每次运行限时 120 秒，不支持符号链接和子模块。检查输出是否运行了预期测试，再在「回归验证」点击「导入回归记录」选择 `result.json`。工作台会比对提交和补丁摘要。

### 每日巡检

本地运行 `python3 -B scout.py modelcontextprotocol/python-sdk` 即可生成 Markdown 扫描摘要。可替换成其他公开仓库的 `owner/repo`。

仓库中包含 `.github/workflows/scout.yml`。在 GitHub 默认分支上使用此工作流时，可在 Actions 的 ContribLens Scout 中手动输入 `repo`。如需每天巡检，设置仓库变量 `CONTRIBLENS_REPO` 为 `owner/repo`。计划运行时间为北京时间每天 09:17，实际启动时间可能延后。未设置变量时，定时任务会跳过扫描。结果写入本次运行摘要，不会留言或创建 PR。

### MCP 客户端

在支持 stdio 的客户端配置启动命令 `python3 -B /绝对路径/ContribLens/mcp_server.py`，将路径替换为实际位置。无需启动网页。客户端可调用以下只读工具。

| 工具 | 用途 |
| --- | --- |
| `search(query)` | 跨仓库搜索公开 Issue |
| `evidence(repo, number)` | 按需核实负责人、关联 PR 和讨论 |
| `scan(repo)` | 读取公开 Issue 和相关证据 |
| `context(repo, number)` | 查找候选路径、贡献指南和基线提交 |
| `file(repo, ref, path)` | 按 `context` 返回的 40 位提交 SHA 读取文件 |
| `check_patch(path, original, edited)` | 比较传入的两份文本，生成差异并静态检查 |
| `pr(repo, number)` | 查询 PR 状态与评论数 |

### 本机 Ollama

在运行 Python 服务的机器上启动 Ollama，并用 `ollama list` 确认已安装的模型。以类 Unix 终端和已构建的应用为例，将下列模型名替换成实际名称。

```sh
CONTRIBLENS_OLLAMA_MODEL=qwen2.5-coder:7b python3 -m backend.app
```

请使用支持结构化 JSON 输出的本地模型。Pi 的本机模型模式会把最近对话、当前任务摘要、偏好和工具输出交给运行服务的机器上的 Ollama（`127.0.0.1:11434`）。模型可以看到搜索结果、源码片段和贡献指南节选。生成真实代码建议时，另将 Issue 标题、描述节选、路径和所选文件原文交给同一服务。原文限 24,000 字符。建议需人工采纳，再检查差异和测试结果。未配置模型时可直接编辑。

## 数据与边界

- 真实扫描通过 `api.github.com` 匿名读取最近更新的最多 120 条开放记录，排除 PR 后最多返回 15 条 Issue。每条在扫描时最多检查 200 个时间线事件，核对面板保留最近 3 条留言。工作区的讨论时间线另按页查询。匿名限额通常为每个出口 IP 每小时 60 次请求，源码调查和 PR 刷新也会消耗配额。
- 浏览器本地数据存放于 IndexedDB 和 localStorage。清除站点数据会删除游客记录、本地证据和未同步修改，已上传的账号数据仍会保留。搜索条件会发送给 GitHub，勿输入密钥或私人信息。验证命令、原始输出和跳过原因不会自动进入真实项目的 PR 正文、预填链接或常规导出文件。原始记录仍保存在此浏览器。公开摘要、调查计划及手写内容需自行脱敏，工作记录导出会包含补丁和备忘。链接里可能包含完整 PR 正文。
- 验证变化后，工作台会重置审批，更新可识别的验证段，并尽量保留手写说明。无法合并的旧稿会保留在本机，请核对差异后再批准。只有用户在 GitHub 上确认才会真正发布。
- 首次打开会把旧的任务记录逐条迁移。升级前请退出仍运行旧版的标签页。每条任务单独保存。同一任务出现并发编辑时，可备份两个版本，再选择要保留的版本。冲突备份包含完整私有记录，请勿分享。版本核对与写入使用同一个 IndexedDB 事务。浏览器提供 Web Locks 时还会合并排队中的编辑。
- 完整版的源码检查会把原文和修改稿发到运行 Python 的机器上。使用共享服务器时请先了解其隐私策略。GitHub 账号用于数据同步，游客也能使用扫描、检查和已配置的模型服务。共享部署需另外配置使用配额。

## 测试与构建

运行 `npm test` 执行离线测试，`npm run build` 完成类型检查和前端构建，`npm start` 启动构建后的应用。若已安装 Python Playwright 和 Chromium，可在构建后运行 `python3 tests/desktop.py`，或指定系统浏览器路径，例如 `python3 tests/desktop.py /usr/bin/chromium`。

运行 `python3 tests/agent_desktop.py /usr/bin/chromium` 可检查助手的补丁审批、对话隔离、工具回合和搜索核实。此测试模拟 Ollama 与 GitHub，无需模型或网络。


### 移动端、无障碍与加载速度

构建完整版后，使用 Python Playwright 和本地 Chromium 运行。对比度测试需要独立的 axe-core 4.11.1 文件，仅用于测试。最后两项需要启动 FastAPI 服务，请按实际端口修改地址。

```sh
python3 -B tests/mobile.py /usr/bin/chromium
python3 -B tests/trend_journey.py /usr/bin/chromium
python3 -B tests/tree_journey.py /usr/bin/chromium
python3 -B tests/contrast.py /path/to/axe.min.js
python3 -B tests/release_links.py http://127.0.0.1:3000
python3 -B tests/page_speed.py 'http://127.0.0.1:3000/?demo=1'
```

速度脚本默认在 1440 和 390 像素宽度分别建立 3 个独立浏览器上下文，输出传输量、首屏内容绘制、最大内容绘制和布局偏移的中位数。使用演示数据可减少 GitHub 延时对比较的影响。去掉 `?demo=1` 可测试真实推荐加载。重新生成社交分享图和桌面图标可运行 `python3 scripts/share_card.py /usr/bin/chromium`，然后重新构建。

### 账号与数据库验收

使用**专用测试数据库**，先设置 `DATABASE_URL` 并执行 `alembic upgrade head`。浏览器验收会写入随机测试用户及样例记录。测试进程临时替换 GitHub 授权页面、令牌交换和模型响应，实际运行 FastAPI、PostgreSQL、Pi 工具和 Chromium，不需要真实 OAuth 密钥。替身不包含在部署镜像里。

```sh
python -m pip install playwright
alembic check
TEST_DATABASE_URL="$DATABASE_URL" python -m unittest discover -s tests/accounts -v
python -B tests/accounts/profile_journey.py /usr/bin/chromium /tmp/contriblens-qa
python -B tests/accounts/run_journey.py /usr/bin/chromium /tmp/contriblens-qa
python -B tests/accounts/conflict_journey.py /usr/bin/chromium /tmp/contriblens-qa
python -B tests/accounts/privacy_journey.py /usr/bin/chromium /tmp/contriblens-qa
python -B tests/accounts/recovery_journey.py /usr/bin/chromium /tmp/contriblens-qa
```

将 Chromium 路径换成本机安装位置。设置 `TEST_RLS_ROLE=1` 可额外检查受限数据库角色的行级安全策略。该用例需测试管理员能创建临时角色并切换角色，测试结束后回滚。

## 发布公开演示站

使用 Node.js 22.19+ 或 24 执行 `npm ci` 和 `npm run build:demo`。将单个文件 `showcase/index.html` 发布到静态 HTTPS 站点即可，支持子目录。该文件内含字体、插图、脚本和第三方许可。完整版构建目录 `dist/` 依赖 Python API。

也可在项目根目录将演示站部署到 Docker。镜像中仅添加演示 HTML 和 Nginx 配置，使用非特权用户，容器健康检查直接读取首页。

```sh
docker build -f deploy/Dockerfile -t contriblens:0.6.0 .
docker run -d --name contriblens-v05 --restart unless-stopped \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m --cap-drop ALL \
  --security-opt no-new-privileges -p 127.0.0.1:3100:3100 contriblens:0.6.0
```

容器监听 3100，外部访问还需对应的托管入口和 HTTPS 证书。网站根路径为 `/`，探活地址为 `/healthz`。更新时可先把新镜像部署到备用端口，通过验收后再切换入口，保留上一版镜像以便回滚。

### 桌面浏览器回归

在完整版构建后，运行以下用例。最后一项针对上面部署的独立演示站。需要 Python Playwright 和 Chromium。

```sh
python3 -B tests/graph_journey.py /usr/bin/chromium
python3 -B tests/agent_desktop.py /usr/bin/chromium
python3 -B tests/feed_desktop.py /usr/bin/chromium
python3 -B tests/menus_desktop.py /usr/bin/chromium
python3 -B tests/notes_desktop.py /usr/bin/chromium
python3 -B tests/pr_safety_desktop.py /usr/bin/chromium
python3 -B tests/workflow_desktop.py /usr/bin/chromium
python3 -B tests/search_journey.py /usr/bin/chromium
python3 -B tests/navigation.py /usr/bin/chromium
python3 -B tests/showcase_desktop.py /usr/bin/chromium http://127.0.0.1:3100/
```
