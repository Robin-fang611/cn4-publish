# cn4-publish

[English](README.md) | **简体中文**

[![tests](https://github.com/Robin-fang611/cn4-publish/actions/workflows/test.yml/badge.svg)](https://github.com/Robin-fang611/cn4-publish/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#环境要求)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> 通过一个持久的 Chrome profile，在 **抖音、小红书、B站、视频号** 发布内容并做后台巡检。

`cn4-publish` 是给智能体和命令行用的自包含 **Skill + Node CLI**：同一条视频发四个中文平台。四个平台都没有可用的个人发布 API，所以它用 **唯一支持的浏览器：Google Chrome**，通过 Chrome DevTools Protocol（CDP）驱动各平台创作后台，登录态放在独立 profile 里。

安全上是刻意保守的：**默认 dry-run**；真发前写一枚确认令牌；失败不自动重试；每次发布后都去后台核对。

## 功能

- **四平台、一个发布包**：`cn4.json` 管四个平台的标题、正文、标签和画幅变体。
- **登录态持久**：独立 Chrome profile + Cookie 快照，重启后仍有效；本项目不保存账号密码。
- **先 dry-run**：填完表单停在发布键前，截图留证。
- **显式真发闸**：`confirm` 写 24 小时令牌，绑定文案、素材和平台集合；`publish --live --yes` 是唯一真发入口。
- **后台核对**：发布后读创作后台，按标题相似度 + 发布时间 + 时长三条件判断。
- **定时抽检**：每轮检查登录态、在架状态、列表解析和明显异常（不见了/受限/零播放）。
- **可移植**：macOS、Linux、Windows；launchd、crontab 或任务计划；不写死用户路径。
- **有测试**：89 条离线测试 + 5 条真浏览器测试，覆盖崩溃恢复和僵尸端口。

## 环境要求

| 要求 | 说明 |
|---|---|
| Node.js **22+** | 使用内置 `WebSocket` 和 `fetch`。 |
| Google Chrome | 支持的浏览器。macOS/Windows/Linux 自动探测；自定义安装用 `CN4_CHROME`。macOS 上如果 `~/.agents/chrome-for-testing/current` 有 Chrome for Testing，会优先用它（不自动下载）。 |
| ffmpeg / ffprobe | 可选。`media` 画幅变体和时长核对需要；没有也能发布。 |

**Linux：** 只支持官方 Google Chrome `.deb`/`.rpm`（`/usr/bin/google-chrome`、`google-chrome-stable` 或 `/opt/google/chrome/chrome`）。Snap/Flatpak 版不支持，因为沙盒不允许自定义 `--user-data-dir`。

## 安装

这是一个智能体 Skill。装到你的 skills 目录，例如：

```bash
git clone https://github.com/Robin-fang611/cn4-publish.git "$HOME/.agents/skills/cn4-publish"
cd "$HOME/.agents/skills/cn4-publish"
node scripts/cn4.mjs doctor
```

Windows PowerShell：

```powershell
git clone https://github.com/Robin-fang611/cn4-publish.git "$env:USERPROFILE\.agents\skills\cn4-publish"
cd "$env:USERPROFILE\.agents\skills\cn4-publish"
node scripts/cn4.mjs doctor
```

也可以把目录复制到任何读取 `SKILL.md` 的智能体里。不需要 `npm install`，项目没有运行时依赖。

## 快速开始

### 1. 检查浏览器

```bash
cd "$HOME/.agents/skills/cn4-publish/scripts"
node cn4.mjs browser status
```

路径应指向系统 Google Chrome；macOS 上如果装了 `~/.agents/chrome-for-testing/current`，会指向 Chrome for Testing。不对就安装 Chrome，或用 `CN4_CHROME` 指定可执行文件。

macOS 为什么优先 Chrome for Testing：系统 Chrome 无头常驻时，macOS 会认为 Chrome 已经打开，点 Dock、点链接都会被送到那个看不见的实例。Chrome for Testing 是独立的 App，不影响日常 Chrome。

### 2. 每个平台登录一次

```bash
node cn4.mjs login --platform douyin
node cn4.mjs login --platform xiaohongshu
node cn4.mjs login --platform bilibili
node cn4.mjs login --platform channels
node cn4.mjs keepalive --once --force   # 期望 4/4
```

`login` 开一个可见 Chrome 窗口，等扫码/密码登录完成后自动关闭。只对真正掉线的平台重新登录。

### 3. 安装定时检查

```bash
node cn4.mjs schedule install
node cn4.mjs schedule status
```

macOS 用 launchd（`io.cn4.*`），Linux 用 crontab 托管块，Windows 用任务计划（`schtasks`）。装不上就手动跑 `node cn4.mjs spotcheck`。

### 4. 发布一条视频

发布包就是一个目录：

```text
my-pack/
├── final.mp4
├── cover.jpg
├── work/qa.json
└── out/publish.md        # 可选，只在首次导入文案时用
```

完整的 `qa.json` 和四平台 `cn4.json` 样例见 [`references/pack-example.md`](references/pack-example.md)。

```bash
node cn4.mjs manifest --pack /path/to/my-pack --write
# 改 cn4.json：逐平台标题/正文/标签
node cn4.mjs media --pack /path/to/my-pack          # 可选 3:4 / 16:9
node cn4.mjs publish --pack /path/to/my-pack        # dry-run
node cn4.mjs confirm --pack /path/to/my-pack        # 人工明确同意后
node cn4.mjs publish --pack /path/to/my-pack --live --yes
node cn4.mjs verify --pack /path/to/my-pack
```

只发布你有权发布的内容。本项目不绕过验证码、风控或平台审核。

## 命令

| 命令 | 用途 |
|---|---|
| `doctor` | 检查 Node、Chrome、profile、ffmpeg、定时任务。 |
| `browser status` | 显示探测到的 Google Chrome 和期望路径。 |
| `profile [status\|new\|legacy\|use --path <p>]` | 查看/切换登录 profile。 |
| `login --platform <id>` | 开一个可见窗口扫码/密码登录。 |
| `keepalive [--once] [--force]` | 巡检四平台并快照 Cookie。 |
| `manifest --pack <dir> [--write]` | 生成或校验 `cn4.json`。 |
| `media --pack <dir>` | 生成 9:16 / 3:4 / 16:9 变体和封面。 |
| `publish --pack <dir> [--platforms a,b]` | 默认 dry-run；`--live --yes` 才真发。 |
| `confirm --pack <dir> [--platforms a,b]` | 写 24 小时确认令牌。 |
| `verify --pack <dir>` | 读后台核对。 |
| `spotcheck [--days 7] [--limit 3]` | 登录、在架和异常抽检。 |
| `report` | 最近一次抽检摘要。 |
| `metrics [--platforms a,b] [--days 7]` | 读每次抽检追加的指标时间序列（每条内容的最新值和增量），不开浏览器。 |
| `schedule install\|status\|uninstall` | 安装/查看定时任务。 |
| `inspect --platform <id>` | 平台改版时打印表单控件。 |
| `version` | 版本和实际路径。 |

## 配置

所有路径都可覆盖，默认值可移植。

| 变量 | 默认值 | 含义 |
|---|---|---|
| `CN4_HOME` | `~/.cn4` | 状态和新 profile 的根目录。 |
| `CN4_STATE` | `$CN4_HOME/state` 或已有的旧状态目录 | 登记簿、报告、日志、Cookie 快照。 |
| `CN4_PROFILE` | `$CN4_HOME/browser-profile` 或已有的 `~/.agents/browser-profile` | 专用 Chrome profile。 |
| `CN4_CHROME` / `CHROME_PATH` | 自动探测 Google Chrome | 浏览器可执行文件覆盖。 |
| `CN4_FFMPEG` / `CN4_FFPROBE` | `CN4_HOME/bin`、PATH 或 macOS 兜底 | 媒体工具。 |
| `CN4_LEGACY_LABELS` | 空 | 升级时用逗号分隔的旧定时任务 label，安装时清理。 |

## 工作原理

```mermaid
flowchart LR
  Pack[发布包] --> Manifest[cn4.json 校验]
  Manifest --> Gate[QA + 确认令牌]
  Gate --> Engine[平台引擎<br/>CDP + Chrome profile]
  Engine --> Verify[后台核对]
  Verify --> Registry[本地登记簿]
  Registry --> Spot[定时抽检<br/>登录 / 在架 / 指标]
  Profile[(Chrome profile)] --- Engine
  Profile --- Spot
```

- `scripts/cn4.mjs` 是唯一入口：校验发布包、调度引擎、记录结果、生成报告。
- `publish-cdp.mjs` 负责抖音、小红书、B站；`publish-channels.mjs` 负责视频号的 `wujie` shadow-DOM 编辑器。
- 文件锁把发布、抽检、保鲜串行到同一个浏览器 profile 上。
- `registry.json` 是只向前的状态机：`submitted` → `published`；`uncertain` 表示“页面走完但后台没核到”；`failed` 表示从未点过发布键。
- Cookie 快照轮转保存；新快照异常收缩时绝不覆盖旧快照。

## 安全模型

- **默认 dry-run。** 不带 `--live` 的 `publish` 停在发布键之前。
- **一次人工决策。** `confirm` 写令牌，绑定文案、素材和平台集合。改文案或换素材会让令牌失效。`--force` 只跳过重复发布闸，**不跳过**令牌和 QA。
- **失败不自动重试。** 失败会留下截图和状态文件。
- **不保存账号密码。** 登录在 Chrome 里完成；本项目不会把平台密码或 Cookie 存到 Chrome profile 之外。
- **不绕过验证码。** 平台要求验证就停。

## 测试

```bash
node tests/runs.mjs              # 89 条离线：契约、闸门、登记簿、匹配、锁、Cookie、路径、定时、模糊输入
node tests/runs.mjs --browser    # 5 条真浏览器：冷启动、僵尸端口、强杀恢复、Cookie 快照
```

离线测试在 GitHub Actions 的 Ubuntu、macOS、Windows 三端运行。

真浏览器测试需要 Google Chrome，默认不跑，因为它会用临时 profile 启动并杀掉无头 Chrome。

## 目录结构

```text
.
├── SKILL.md                     # 智能体操作手册
├── CHANGELOG.md
├── references/
│   ├── platforms.json           # 平台上限、选择器和文案规则
│   ├── pack-example.md          # 最小发布包、qa.json、cn4.json
│   └── runbook.md               # 排障
├── scripts/
│   ├── cn4.mjs                  # CLI 入口
│   ├── publish-cdp.mjs          # 抖音 / 小红书 / B站
│   ├── publish-channels.mjs     # 视频号
│   └── lib/                     # 路径、清单、闸门、登记簿、核对、抽检、媒体、定时
└── tests/
```

## 隐私

- 没有遥测、统计或远程日志。
- Cookie 和登录态只留在本机 Chrome profile；`reports/`、`logs/`、`registry.json` 在 `CN4_STATE` 下。
- 确认令牌和 QA 证据都是本地文件。
- 仓库里没有账号标识、Cookie、API key 或个人路径。

## 已知限制

- 四个平台的创作后台会改版；选择器可能需要 `inspect` + 更新 `references/platforms.json`。
- 当前实现里视频号不单独上传封面，平台从视频里截一帧。
- B站分区依赖页面默认值。
- `media` 的 3:4 / 16:9 是模糊背景补齐，不是原生重新构图。
- Windows 和 Linux 有测试和定时任务代码，但日常主要验证环境仍是 macOS。

## 贡献

欢迎 Issue 和 PR。提交 PR 前请先跑 `node tests/runs.mjs`，不要提交真实账号数据、Cookie 或含个人信息的截图。

## 许可证

[MIT](LICENSE)

## 免责声明

本项目与抖音、小红书、哔哩哔哩、腾讯无关。自动操作创作后台可能违反平台服务条款，可能导致限流或账号受限。请只在你有权操作的账号上使用，并在发布前核对各平台规则。
