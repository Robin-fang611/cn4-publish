---
type: 变更记录
status: active
updated: 2026-12-11
---

# cn4-publish 变更记录

## 未发版 · 2026-12-11

**浏览器**

- macOS 上优先用 `~/.agents/chrome-for-testing/current` 下的 Chrome for Testing，找不到再用系统 Chrome；仍不自动下载。原因：系统 Chrome 无头常驻时，macOS 把 Dock 和链接点击路由到那个看不见的实例。
- `browser status` / `status` 显示实际用的是 Chrome for Testing 还是 Google Chrome。

**稳定性**

- 视频号引擎尾部强制收尾，修连跑多平台挂死。

## 1.1.0 · 2026-12-01

**可移植**

- 自包含目录 `~/.cn4`（`CN4_HOME` 可改），不再依赖项目路径或固定用户名。
- 自动复用已有 `~/.agents/browser-profile` 与 `~/.agents/state/cn4-publish`；新机器落到 `CN4_HOME` 下。
- 路径全部走 `paths.mjs`；Windows/macOS/Linux 的 Chrome、ffmpeg 自动探测。

**浏览器**

- 唯一浏览器改为**系统 Google Chrome**：三端路径自动探测，`CN4_CHROME` 可覆盖。
- 移除 Chrome for Testing 自动下载：两套浏览器会触发 macOS Keychain 反复要密码。
- 新 profile 自动加 `--use-mock-keychain`（macOS）/ `--password-store=basic`（Linux）；老 profile 保持系统钥匙串，不重复弹窗。

**稳定性（压测发现并修复）**

- 文件锁改为 `O_EXCL` 原子创建；修复 6 个进程同时抢锁全部成功的问题。
- `confirm` 令牌绑定平台集合；损坏/无效 `expiresAt` 不再被当成永久有效。
- live 模式没有状态文件时记为 `uncertain`，不再按 `failed` 自动重跑。
- 点击发布键之后出错（含超时）一律 `uncertain`；`failed` 只表示从未点过发布键。
- Cookie 快照先建目录再原子写；异常收缩仍保留旧快照。
- B站/视频号登录判断加入关键 Cookie（`SESSDATA` / `sessionid`），游客页不再误报“正常”。
- `writeJson` Windows 上 rename 失败时回退删除重建。

**定时**

- macOS `launchd`：`io.cn4.keepalive` / `io.cn4.spotcheck`；旧 label 用 `CN4_LEGACY_LABELS` 指定后自动清理。
- Linux：`crontab` 托管块；Windows：`schtasks` + `.cmd` 包装。

**测试**

- 新增 `tests/`：89 条离线用例（契约/闸门/登记簿/匹配/抽检/锁/Cookie/路径/定时/模糊输入）+ 5 条真浏览器用例（冷启动、僵尸端口、强杀恢复、Cookie 快照）。
- `node tests/runs.mjs` / `node tests/runs.mjs --browser`，全部通过。

## 1.0.0 · 2026-12-01

- 从旧工作台抽出四平台发布能力：抖音、小红书、B站、视频号。
- dry-run 默认、确认令牌、后台核对、定期抽检、登录态保鲜。
