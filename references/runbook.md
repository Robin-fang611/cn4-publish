---
type: 排障手册
status: active
updated: 2026-12-01
---

# cn4 排障

谁读：发布或抽检报错时，按症状找一条照着做。命令在技能目录 `scripts/` 下跑（macOS/Linux `cd "$HOME/.agents/skills/cn4-publish/scripts"`；Windows PowerShell `cd "$env:USERPROFILE\.agents\skills\cn4-publish\scripts"`）。

## 反复弹密码 / Keychain 授权

- 本版唯一浏览器是**系统 Google Chrome**；不再下载第二个浏览器，避免 macOS 两套 Keychain。
- `node cn4.mjs browser status` 的期望路径：
  - macOS：`/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`
  - Windows：`%ProgramFiles%\Google\Chrome\Application\chrome.exe`
  - Linux：`/usr/bin/google-chrome`、`/usr/bin/google-chrome-stable` 或 `/opt/google/chrome/chrome`
- Linux 的 Snap/Flatpak 版 Chrome 不支持（沙盒不允许自定义 profile 路径）；换成官方 deb/rpm。
- 优先级：`CN4_PROFILE` > `CN4_HOME/profile.json` > 旧 profile `~/.agents/browser-profile` > 新 profile `~/.cn4/browser-profile`。
- 默认复用旧 profile：同一支 Chrome 已授权过钥匙串，正常不再弹。
- 如果还在问：`node cn4.mjs profile new`，然后 `node cn4.mjs profile` 必须显示「来源 new」；确认后再四个平台各 `login` 一次。之后不再问 macOS 密码。不要删 profile 目录，也不要把 `CN4_CHROME` 指向第二支浏览器。
- 如果 `profile new` 后仍显示 `legacy`：说明有 `CN4_PROFILE` 环境变量或 `profile.json` 指向别处，先 `node cn4.mjs profile --json` 看来源，再清掉冲突。

## 登录失效（抽检 P0）

- `node cn4.mjs login --platform <id>`；扫码一次，之后靠 profile 和 Cookie 快照。
- 复核：`node cn4.mjs keepalive --once --force`，`4/4` 才算齐。
- 不要删正在用的 profile；Cookie 快照在状态目录 `browser-cookies.json`，轮转 `.bak.1..3`。

## 发布结果动作表

| 状态 | 能不能重跑 | 怎么做 |
|---|---|---|
| `failed`（从未点过发布键） | 能 | 修登录/素材/文案后直接重跑，不用 `--force` |
| `uncertain`（点过发布键/页面走完） | 先查 | `node cn4.mjs verify --pack <包>`；确认没有这条，才 `publish --force` |
| `published` | 不重发 | 完成；要改内容先删旧稿 |
| 令牌失效/过期 | 能 | 重新 `node cn4.mjs confirm --pack <包>` |

`--force` 只越过重发闸；不越确认令牌，也不越 QA。确认令牌还绑定平台集合。

## 发布失败

- 看 `<包>/.cn4/publish-<平台>.json` 的 `steps` 和同目录截图，定位是登录、上传还是页面校验。
- 不自动重试；登录页/验证码/滑块就停，先 `login`，不绕风控。
- 平台改版导致按钮找不到：`node cn4.mjs inspect --platform <id>` 看控件，再改 `references/platforms.json` 或对应分支。

## uncertain / 待核

- 页面走完但后台没核到，不等于没发；先 `node cn4.mjs verify --pack <包> --platforms <id>`。
- 平台列表有延迟；过 10 分钟再 `verify` 一次。
- `verify` 返回「解析失败 / 后台 0 行」是无法确认，不是「确认没发」；先 `inspect`，别直接 `--force`。
- 发布 6 小时仍 `uncertain`，抽检会报 P1。

## 抽检 P1 / P2

- 不见了/受限：先看状态目录 `reports/spotcheck-latest.md` 和截图；可能审核中、仅自己可见、下架或删除。不自动删、不自动重发。
- 后台 0 行或解析失败：平台可能改版；`inspect` 后改 `references/platforms.json`，再跑 `spotcheck`。
- P2（24h 播放为 0）：先确认后台行数正常、状态在架，才算真 0；处理是换封面/改标题。

## 定时任务

```bash
node cn4.mjs schedule status       # 装完必须确认 loaded
node cn4.mjs schedule install      # macOS launchd / Linux cron / Windows schtasks
node cn4.mjs schedule uninstall    # 只卸 cn4 的任务
```

- Linux 没有 `crontab` 或权限不足：不装，降级为每周手动 `node cn4.mjs spotcheck`。
- Windows 任务计划需要交互登录或权限不足：同样降级手动跑。
- 日志在状态目录 `logs/`；`node cn4.mjs version` 看状态目录与 profile 实际位置。

## 测试

```bash
node tests/runs.mjs              # 离线：契约/闸门/登记簿/抽检/锁/Cookie/模糊输入
node tests/runs.mjs --browser    # 真浏览器：冷启动/僵尸端口/强杀恢复/Cookie
```

## 已知限制

- 视频号不单独上传封面，平台从首帧自动截。
- B站分区依赖页面默认；分区不通过会在发布时失败，需在 `publish-cdp.mjs` 校准。
- `cn4 media` 的 3:4 / 16:9 是模糊背景兜底，不是原生构图。
- 抖音/小红书/视频号没有个人发布 API，全部走网页后台；平台改版会让选择器失效。
