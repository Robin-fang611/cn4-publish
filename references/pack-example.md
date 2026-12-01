---
type: 参考
status: active
updated: 2026-12-01
---

# 发布包最小样例

谁读：第一次准备发布包的人或智能体。照抄目录结构和两个 JSON，再改文案即可。

## 目录

```text
my-pack/
├── final.mp4            # 9:16 母版（1080×1920）
├── cover.jpg            # 封面
├── work/qa.json         # studio 产出的 QA；也可以放根目录 qa.json
└── out/publish.md       # 可选，只在首次导入文案时用
```

`cn4 media --pack my-pack` 会补 `final-34.mp4`（小红书）、`final-169.mp4`（B站）和对应封面；有这些变体时 `manifest` 会自动按平台挑选。

## qa.json（最小可过样例）

```json
{
  "status": "PASS",
  "createdAt": "2026-12-01T09:00:00.000Z",
  "checks": [{ "id": "manual-pass", "level": "PASS" }]
}
```

要求：`status:"PASS"` 或 `pass:true`；`checks` 里不能有 `FAIL`；`createdAt` 要晚于母版 `final.mp4` 的修改时间（画幅变体晚于 QA 不算）。

## cn4.json（字段与继承）

`node cn4.mjs manifest --pack my-pack --write` 会生成骨架；平台字段留空就继承顶层，写了就覆盖。

```json
{
  "version": 1,
  "pack": "my-pack",
  "qa": "work/qa.json",
  "title": "顶层标题（会被各平台覆盖）",
  "body": "顶层正文",
  "tags": "#AI #代码视频",
  "platforms": {
    "douyin": {
      "title": "30 字内的抖音标题",
      "body": "一句一行，前两行是列表摘要",
      "tags": "#AI #代码视频",
      "video": "final-916.mp4",
      "cover": "cover-916.jpg",
      "aiLabel": true
    },
    "xiaohongshu": {
      "title": "20 字内",
      "body": "短段落，场景先行",
      "tags": "#AI #代码视频 #工具",
      "video": "final-34.mp4",
      "cover": "cover-34.jpg",
      "aiLabel": true
    },
    "bilibili": {
      "title": "做了什么 + 结果，建议 25–40 字",
      "body": "工具、耗时、失败次数",
      "tags": "#AI #代码视频",
      "video": "final-169.mp4",
      "cover": "cover-169.jpg",
      "aiLabel": true
    },
    "channels": {
      "title": "16 字内",
      "body": "像发微信一样收着写",
      "tags": "#AI #代码视频",
      "video": "final-916.mp4",
      "cover": "cover-916.jpg",
      "aiLabel": true
    }
  }
}
```

改完跑 `node cn4.mjs manifest --pack my-pack`，没有报错才进 dry-run。硬规则：标题/正文/标签超限、缺成片、缺 AI 声明都会直接拦；不要靠截断绕过。
