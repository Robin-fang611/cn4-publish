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
- 登录探测修假阳性：抖音创作者中心先渲染带「作品管理」的营销页，约 6 秒后才盖出扫码登录弹窗，旧判定会在 3 秒时判「已登录」。现在等正文长度稳定、判真后隔 2 秒复核。

**数据回流**

- `spotcheck` 把后台列表里每一行的指标写进 `observations.jsonl`，不再只记登记簿里的条目（登记簿为空时以前一条数据都不留）。
- 新增 `metrics` 命令：只读时间序列，按内容给最新值和增量。
- 小红书笔记数据解析修错位：被打回的笔记多出「查看修改建议」，后面各列整体错一位；同时识别「未通过」等状态。

更早的版本见 [docs/changelog-archive.md](docs/changelog-archive.md)。
