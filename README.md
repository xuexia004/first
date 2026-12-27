# ContribLens v0.2.0

ContribLens 是面向桌面浏览器的开源贡献工作台。你可以发现 GitHub Issue、核对已有工作、调查源码、制作单文件补丁、记录回归结果，再准备和跟进 PR。**留言、提交代码、推送分支和发布 PR 均由你完成。**

## 直接体验桌面演示

双击下载包中的 `showcase/index.html`，或在演示站点中点「演示指南 → 体验 #218」。Pi 可以预览修改建议、生成差异和检查文档。核对三项证据后，确认 PR 草稿并模拟合并。演示版只用虚构样例，所有操作都在浏览器内完成，不调用 GitHub、模型或后端。进度只存储在当前浏览器，换电脑或修改本地文件路径可能无法恢复。建议用桌面版 Chrome 或 Edge。

要搜索真实仓库，请按下面的方式启动完整版。两个版本使用不同的存储键，演示版不会读取完整版的工作记录。

## 启动完整版

**下载包**含 `dist/index.html` 时，只需 Python 3.11+。在解压目录运行 `python3 server.py`（Windows 可用 `py server.py`），打开 <http://127.0.0.1:3000>。可用 `python3 server.py --host 127.0.0.1 --port 3100` 更换端口。

**源码开发**需要 Node.js 22.19+ 或 24、npm 和 Python 3.11+。在项目根目录运行以下命令，打开 Vite 显示的地址。开发命令会同时启动 Python API，后端只用标准库。

```sh
npm ci
npm run dev
```

## 找到适合你的 Issue

1. 在右上角头像的「推荐偏好」选择技术栈和贡献方向，也可添加自己常用的标签。默认偏好为 Python、TypeScript、文档。
2. **手动搜索**　点击「GitHub 搜索」，输入关键词，选择语言、任务方向、新手友好或未指派，也可以直接输入 GitHub 搜索条件，例如 `MCP language:Python label:"good first issue" no:assignee`。点击「套用我的偏好」可预填条件。旁边的「在列表中搜索」只筛选已加载的内容。
3. **请 Pi 查找**　打开「Pi 助手」，选择「按偏好搜索 GitHub」或输入「帮我找适合新手的 Python 文档 Issue」。偏好搜索用第一种已知语言和一个任务标签缩小范围，默认限定未指派。当前最多取 12 条开放 Issue，再按全部偏好重排。Pi 推荐其中最多 3 条，排除已知已指派或已有相关 PR 的任务。排名只反映本次结果窗口。
4. 查看匹配项和分值。技术栈与标签匹配最高 40 分，缺少精确匹配时标题或仓库名中的相关关键词可得 24 分。任务类型和参与指引各占 30 分。选中搜索结果后，点「核实并进入工作区」获取最新仓库语言、负责人、PR 和讨论。搜索结果需进一步核实。新证据可能改变推荐分或分类。

搜索通过 [GitHub Search API](https://docs.github.com/en/rest/search/search#search-issues-and-pull-requests) 读取公开数据，无需提供令牌。一个新查询通常消耗一次搜索请求，同一分钟内重复条件使用短期缓存。单条任务核查通常需要 4 到 6 次常规请求。搜索和常规接口各有配额，可能受共享出口和二级限流影响。遇到限制请等待后再试，参见 [GitHub REST API 请求限制](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api)。

## Pi 助手

桌面侧栏按需加载开源 [Pi Agent Core](https://github.com/earendil-works/pi/tree/v1.12.0/packages/agent)（MIT，`@earendil-works/pi-agent-core@1.12.0`）。在「发现 Issue」选中 #218，打开「Pi 助手」，点「演练修复与验证」。Pi 会读取证据、定位演示文件、准备修改、生成差异并对比检查。点击「采纳补丁并查看验证」后才写入当前浏览器。此时完成 3 项准备，你仍需人工核对三处证据。

| 你可以输入 | 操作 |
| --- | --- |
| 推荐当前列表前 3 条 | 根据偏好重排当前已加载的候选项 |
| 分析当前 Issue | 汇总证据、分工和下一步 |
| 起草英文留言 | 预览并选择是否保存到草稿箱 |
| 调查相关源码 | 读取候选文件与贡献指南片段，定位源码行，供你选择目标 |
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

1. 在「发现 Issue」搜索 `#218`，选中 **Document client timeout defaults**，点击「进入贡献工作区」。依次展开 Issue 原文、负责人和关联 PR、近期讨论，逐项核对并勾选。编辑英文留言，可保存到「草稿箱」。
2. 进入「源码调查」，点击「载入演示文件」。阅读贡献指南、`docs/client.md` 和预填的修改计划。
3. 在「复现与修改」点击「运行原文检查」，观察缺少默认值和覆盖示例的提示。点击「采用示例修改」，再点「生成补丁并检查」。
4. 在「回归验证」对照差异和前后输出。内置检查应找到默认 30 秒的说明和 `client = DemoClient(timeout=60)`。它只检查示例文档，未运行上游 SDK。
5. 在「PR 与跟进」核对标题、正文和验证结果，勾选审核后点击「模拟提交 PR」。切换模拟状态，写下跟进备忘。可从「贡献记录」继续任务，或在工作区「导出记录」为 Markdown。演示不会向 GitHub 发布内容。

## 参与真实项目

1. 点击右上角头像设置「推荐偏好」，再用「扫描仓库」输入公开仓库名（如 `modelcontextprotocol/python-sdk`）或 GitHub 仓库网址。按关键词、标签和语言筛选，可收藏候选 Issue。推荐分由技术栈匹配、任务类型、参与指引三项本地规则组成，上限分别为 40、30、30 分。
2. 对照 GitHub 原文核实三项证据后逐项勾选。工作台交叉检查时间线与最近更新的最多 100 个开放 PR，展示明确引用，单列相似标题。标题相似、查询不完整、暂未发现引用均不能保证无人处理。匹配分与任务状态独立。认领前请点击「刷新证据」，结果变化会清除旧勾选并保留草稿。英文留言来自模板，请按项目规范修改并自行发布。
3. 在「源码调查」点击「查找相关源码」。工作台按 Issue 关键词排列默认分支指定提交的候选路径，最多显示 5,000 条。阅读贡献指南，点击行号定位原文，选择「设为修改目标」。每次处理一个已有的 UTF-8 文本文件，读取上限 100 KiB。建议用英文填写调查结论与修改计划，它会进入 PR 正文。
4. 在「复现与修改」展开「如何取得相同版本的源码」，按提示检出对应提交。在项目环境复现问题，记录命令和现象。编辑文件、生成补丁并审阅差异，下载 `contriblens.patch`。静态检查包含变更、冲突标记、常见凭证格式，以及 Python、JSON、TOML 的语法检查。网页不会执行仓库代码。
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

CLI 从 `HEAD` 导出普通文件，忽略未提交修改，在两个独立的断网容器中测试原版和打补丁后的副本，不改动目标仓库。上限为 20,000 个文件、128 MiB，每次运行限时 120 秒，不支持符号链接和子模块。检查输出是否运行了预期测试，再在「回归验证」点击「导入回归记录」选择 `result.json`。工作台会比对提交和补丁摘要。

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
CONTRIBLENS_OLLAMA_MODEL=qwen2.5-coder:7b python3 server.py
```

请使用支持结构化 JSON 输出的本地模型。Pi 的本机模型模式会把最近对话、当前任务摘要、偏好和工具输出交给运行服务的机器上的 Ollama（`127.0.0.1:11434`）。模型可以看到搜索结果、源码片段和贡献指南节选。生成真实代码建议时，另将 Issue 标题、描述节选、路径和所选文件原文交给同一服务。原文限 24,000 字符。建议需人工采纳，再检查差异和测试结果。未配置模型时可直接编辑。

## 数据与边界

- 真实扫描通过 `api.github.com` 匿名读取最近更新的最多 120 条开放记录，排除 PR 后最多返回 15 条 Issue。每条最多检查 200 个时间线事件，展示最近 3 条留言。匿名限额通常为每个出口 IP 每小时 60 次请求，源码调查和 PR 刷新也会消耗配额。
- 最近扫描或搜索、偏好、Pi 对话、收藏、草稿、源码副本和验证记录保存在当前浏览器的 IndexedDB 与本地存储中。不同端口不共享，清除站点数据会删除记录。搜索条件会发送给 GitHub，勿输入密钥或私人信息。验证命令、原始输出和跳过原因不会自动进入真实项目的 PR 正文、预填链接或常规导出文件。原始记录仍保存在此浏览器。公开摘要、调查计划及手写内容需自行脱敏，工作记录导出会包含补丁和备忘。链接里可能包含完整 PR 正文。
- 验证变化后，工作台会重置审批，更新可识别的验证段，并尽量保留手写说明。无法合并的旧稿会保留在本机，请核对差异后再批准。只有用户在 GitHub 上确认才会真正发布。
- 首次打开会把旧的任务记录逐条迁移。升级前请退出仍运行旧版的标签页。每条任务单独保存。同一任务出现并发编辑时，可备份两个版本，再选择要保留的版本。冲突备份包含完整私有记录，请勿分享。版本核对与写入使用同一个 IndexedDB 事务。浏览器提供 Web Locks 时还会合并排队中的编辑。
- 完整版的源码检查会把原文和修改稿发到运行 Python 的机器上。使用共享服务器时请先了解其隐私策略。内置 Python 服务默认仅供本机使用，未提供多租户认证和托管模型配额。

## 测试与构建

运行 `npm test` 执行离线测试，`npm run build` 完成类型检查和前端构建，`npm start` 启动构建后的应用。若已安装 Python Playwright 和 Chromium，可在构建后运行 `python3 tests/desktop.py`，或指定系统浏览器路径，例如 `python3 tests/desktop.py /usr/bin/chromium`。

运行 `python3 tests/agent_desktop.py /usr/bin/chromium` 可检查助手的补丁审批、对话隔离、工具回合和搜索核实。此测试模拟 Ollama 与 GitHub，无需模型或网络。


## 发布公开演示站

使用 Node.js 22.19+ 或 24 执行 `npm ci` 和 `npm run build:demo`。将单个文件 `showcase/index.html` 发布到静态 HTTPS 站点即可，支持子目录。该文件内含字体、插图、脚本和第三方许可。完整版构建目录 `dist/` 依赖 Python API。

也可在项目根目录将演示站部署到 Docker。镜像中仅添加演示 HTML 和 Nginx 配置，使用非特权用户，容器健康检查直接读取首页。

```sh
docker build -f deploy/Dockerfile -t contriblens:0.2.0 .
docker run -d --name contriblens-v02 --restart unless-stopped \
  --read-only --tmpfs /tmp:rw,noexec,nosuid,size=16m --cap-drop ALL \
  --security-opt no-new-privileges -p 3100:3100 contriblens:0.2.0
```

容器监听 3100，外部访问还需对应的托管入口和 HTTPS 证书。网站根路径为 `/`，探活地址为 `/healthz`。更新时可先把新镜像部署到备用端口，通过验收后再切换入口，保留上一版镜像以便回滚。

### v0.2 浏览器验收

在完整版构建后，运行以下用例。最后一项针对上面部署的独立演示站。需要 Python Playwright 和 Chromium。

```sh
python3 -B tests/agent_desktop.py /usr/bin/chromium
python3 -B tests/notes_desktop.py /usr/bin/chromium
python3 -B tests/pr_safety_desktop.py /usr/bin/chromium
python3 -B tests/showcase_desktop.py /usr/bin/chromium http://127.0.0.1:3100/
```
