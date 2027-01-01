<div align="center">

# ContribLens

**Evidence-first workspace for open-source contributions**

从发现有价值的 GitHub Issue，到准备一份有证据、有测试、可人工审核的 PR 草稿。

<code>v0.7.0</code> · React · TypeScript · Python · FastAPI

[快速开始](#quick-start) · [工作流程](#workflow) · [真实案例](#validation) · [完整文档](#documentation)

</div>

ContribLens 将 Issue 搜索、已有工作核查、源码调查、补丁编辑和回归验证整合到一个工作台。它帮助贡献者把「看起来值得修复的问题」变成可复核的贡献方案，但不会把模型猜测或演示结果当作真实修复。

## Workflow

```mermaid
flowchart LR
    A["Discover issues"] --> B["Check existing work"]
    B --> C["Inspect pinned source"]
    C --> D["Prepare patch"]
    D --> E["Validate and review"]
    E --> F["Prepare PR draft"]
```

| 能力 | 说明 |
| --- | --- |
| **Discover** | 按仓库、Issue、语言、主题和活跃度寻找贡献机会，核查已有 Issue 与 PR。 |
| **Investigate** | CodeGraph + Pi 调查固定提交中的符号、调用关系和源码行；保留可读的调查报告。 |
| **Build & verify** | 编辑多文件差异，带着未提交的修改交给本机 Codex，收回后继续编辑或独立复测。 |
| **Review & contribute** | 核对贡献指南、已有工作和测试证据，准备英文草稿；最终由用户在 GitHub 审核并发布。 |

## Quick start

### 体验离线 Demo

安装 Node.js 22.19+ 或 24，克隆源码并构建独立演示页：

```sh
git clone https://github.com/xuexia004/first.git
cd first
npm ci
npm run build:demo
```

打开生成的 `showcase/index.html`，在「演示指南」中体验 #218。

> Demo 使用虚构 Issue、代码和合并状态，不访问 GitHub 或模型；不会与完整版工作记录混用。

### 本地完整版（Windows）

需要 Python 3.13 和 Node.js 22.19+。在项目根目录执行：

```powershell
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
npm.cmd ci
npm.cmd run build
.\start-local.cmd
```

浏览器打开 <http://127.0.0.1:3000>。可先以游客模式搜索真实公开 GitHub Issue；本机登录、模型服务和同步均为可选配置。

- macOS / Linux 开发：[开发启动方式](USER_GUIDE.md#不使用-docker-的开发方式)
- Docker Compose：[安装和部署](USER_GUIDE.md#使用-docker-compose-启动完整版)
- 源码调查：[CodeGraph 使用说明](USER_GUIDE.md#试用-codegraph-调查)

## Architecture

| Layer | Stack & responsibilities |
| --- | --- |
| Web workspace | React + TypeScript + Vite：发现页、Issue 工作区、差异编辑、调查报告 |
| API | Python + FastAPI：GitHub 公开数据、索引、身份与同步 |
| Investigation | CodeGraph 1.6.7 + Pi Agent Core：固定提交、符号查询与受限工具调用 |
| Storage | IndexedDB、SQLite（本机）或 PostgreSQL（共享部署）：按模式保存任务和工作区 |
| Deployment | 本机服务、Docker Compose、独立离线 Demo |

CodeGraph 使用指定提交的公开源码建立静态索引，不执行目标仓库代码。默认可在不配置模型 API 的情况下查询符号；模型分析为可选功能。索引并不等于完整运行时依赖分析，结论仍需验证。

## Validation

v0.7.0 的两个真实调查案例来自 [公开验证记录](docs/launch-0.7.0.md)。补丁导出后在独立项目环境验证，并在干净源码上回放。以下数字是**目标仓库**的测试记录，不是 ContribLens 自己的单测数量。

| Case | Recorded result |
| --- | --- |
| [Loguru #1244](https://github.com/Delgan/loguru/issues/1244) | 两项新增回归先失败后通过；Linux 全套 1,866 passed / 48 skipped。损坏属性的原始来源尚未确定。 |
| [Pydantic #14563](https://github.com/pydantic/pydantic/issues/14563) | 四个回归场景修复后通过；相关套件 5,273 passed / 4 skipped / 6 xfailed。未跑全仓，受上游贡献政策限制，仅供本地学习。 |

这两项是调查与候选补丁验证，**未向上游发布 PR**。模型环节的模拟、真实工具调用及限制详见原始记录。

项目自身检查：

```sh
npm test
npm run build
```

完整浏览器、账号与数据库验收方法见 [测试与构建](USER_GUIDE.md#测试与构建)。

## Documentation

| Guide | Purpose |
| --- | --- |
| [完整使用与部署指南](USER_GUIDE.md) | 原有详细说明，包括登录、配置、数据边界、部署与回归方法 |
| [本机 Codex 与独立复测](USER_GUIDE.md#交给本机-codex-处理复杂-issue) | 网页与本机双向移交、跟踪任务、复核结果 |
| [v0.7.0 源码调查与案例](docs/launch-0.7.0.md) | CodeGraph、Pi、固定版本证据与局限 |
| [v0.6.0 与 mypy 实测](docs/launch-0.6.0.md) | 历史发布记录 |
| [v0.5.0 验收](docs/launch-0.5.0.md) · [性能基线](docs/launch-0.4.1.md) | 修复与历史评估 |
| [Edge 贡献流程验收 Skill](.agents/skills/contriblens-edge/SKILL.md) | 在 Codex 中走完工作流 |

**使用边界：** 不向工作区或模型写入真实凭据，不默认公开私有源码；在发布补丁前阅读上游贡献政策、核对测试和 AI 使用披露要求。
