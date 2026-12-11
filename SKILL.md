---
name: cn4-publish
description: 抖音 / 小红书 / 视频号 / B站 四平台的自动发布、登录态固定与定期抽检。用于「发到四个平台」「把这条发抖音小红书视频号B站」「dry-run 看一下」「检查发出去的内容还在不在」「登录态掉了」；含统一发布包 cn4.json、确认令牌、后台核对、launchd/cron/任务计划定时抽检。
type: 操作手册
status: active
updated: 2026-12-01
version: 1.1.0
---

# 四平台发布与抽检（cn4 1.1）

一句话：**唯一浏览器 = 系统 Google Chrome；登录扫一次；真发一次口头确认。** 全新机器看「首次使用」，已装好直接看「六步」。

## 前置

- Node 22+；Google Chrome（唯一浏览器，三端自动探测；Linux 只支持官方 deb/rpm，Snap/Flatpak 不支持；企业环境用 `CN4_CHROME`）。
- ffmpeg/ffprobe 只有 `media` 和时长核对用；没有也能发，只是不生成 3:4 / 16:9。

```bash
# macOS / Linux
cd "$HOME/.agents/skills/cn4-publish/scripts"
```

```powershell
# Windows PowerShell
cd "$env:USERPROFILE\.agents\skills\cn4-publish\scripts"
```

```bat
:: Windows cmd
cd "%USERPROFILE%\.agents\skills\cn4-publish\scripts"
```

## 首次使用（换机器也只做一次）

```bash
node cn4.mjs browser status
node cn4.mjs login --platform douyin
node cn4.mjs login --platform xiaohongshu
node cn4.mjs login --platform bilibili
node cn4.mjs login --platform channels
node cn4.mjs keepalive --once --force   # 4/4 才算齐
node cn4.mjs schedule install
node cn4.mjs schedule status
```

扫码只开一个窗口，成功后命令自己关窗；一次一个平台，只对掉线的平台重扫。默认复用 `~/.agents/browser-profile`；仍弹密码就 `node cn4.mjs profile new`，先 `node cn4.mjs profile` 确认「来源 new」再四平台各扫一次。优先级：`CN4_PROFILE` > `profile.json` > 旧 profile > 新 profile。

## 发布包

最小：`final.mp4`、`cover.jpg`、`qa.json`（`status:"PASS"` 或 `pass:true`）。`cn4.json` 是文案真源，`manifest --write` 生成，已存在不覆盖。完整样例：[`references/pack-example.md`](references/pack-example.md)。

## 六步

```bash
node cn4.mjs doctor                         # Node/Chrome/profile 自检
node cn4.mjs manifest --pack <包> --write   # 生成 cn4.json，再逐平台改写
node cn4.mjs media --pack <包>              # 只有 9:16 母版时补 3:4 / 16:9
node cn4.mjs publish --pack <包>            # dry-run：填表停在发布键前
node cn4.mjs confirm --pack <包>            # 账号所有者说「发」之后写 24h 令牌
node cn4.mjs publish --pack <包> --live --yes
node cn4.mjs verify --pack <包>             # 逐平台看结果
```

| 平台 | 标题上限 | 画幅 | 标签 | 备注 |
|---|---|---|---|---|
| 抖音 | 30 字 | 9:16 | ≤5 | 自动勾「内容由AI生成」 |
| 小红书 | 20 字 | 3:4 | ≤10 | 自动勾 AI 声明 |
| B站 | 80 字（建议 25–40） | 16:9 | ≤10 | 自动选创作声明；分区依赖页面默认 |
| 视频号 | 16 字 | 9:16 | 2–4 | 不自传封面，平台截首帧 |

AI 声明由引擎自动完成，dry-run 截图里能看到。

## 同意与结果

- 唯一一次人工确认：所有者明确说「发」。随后 `confirm` 写令牌，再 `publish --live --yes`；`--yes` 只是执行标记。
- `--force` 只越过重发闸，不越令牌、不越 QA；`confirm` 后改文案/素材，令牌立即失效。
- `published` 完成；`uncertain` 先 `verify`，确认没有才 `--force`；`failed`（从未点过发布键）修完直接重跑。
- 只发一个平台：`confirm` / `publish` 都加 `--platforms xiaohongshu`。

## 抽检

```bash
node cn4.mjs spotcheck --days 7 --limit 3
node cn4.mjs report
node cn4.mjs metrics --days 7
```

登录失效 P0 → 在架/受限/不见了 P1 → 24h 播放为 0 P2 → 解析失败或 0 行 P1（可能改版）。报告在状态目录 `reports/spotcheck-latest.md`。

每次抽检都把后台列表里每一行的指标写进 `observations.jsonl`（不依赖登记簿）；`metrics` 只读这份时间序列，按内容给最新值和窗口增量，不开浏览器。

## 跨平台与测试

macOS launchd / Linux cron / Windows 任务计划，`schedule install` 后必须 `status`；装不上就手动每周 `spotcheck`。登录态、密码、定时细节和 `inspect` 校准见 [`references/runbook.md`](references/runbook.md)。测试：`node tests/runs.mjs`（离线）、`node tests/runs.mjs --browser`（真浏览器）。
