# cn4-publish

**English** | [简体中文](README.zh-CN.md)

[![tests](https://github.com/Robin-fang611/cn4-publish/actions/workflows/test.yml/badge.svg)](https://github.com/Robin-fang611/cn4-publish/actions/workflows/test.yml)
[![Node](https://img.shields.io/badge/node-%3E%3D22-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Linux%20%7C%20Windows-lightgrey)](#requirements)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

> Publish and audit content on **Douyin (抖音), Xiaohongshu (小红书), Bilibili (B站) and WeChat Channels (视频号)** through one persistent Chrome profile.

`cn4-publish` is a self-contained **agent skill + Node CLI** for creators who publish the same video to four Chinese platforms. The platforms do not offer a usable personal publishing API, so this project drives their web creator backends through the Chrome DevTools Protocol (CDP) using **one supported browser: Google Chrome** with a dedicated profile.

It is deliberately boring about safety: **dry-run by default**, one explicit confirmation token before any live publish, no automatic retries, and backend verification after every publish.

## Features

- **Four platforms, one package** — one `cn4.json` manifest holds the per-platform title, body, tags and media variants.
- **Persistent login state** — a dedicated Chrome profile plus cookie snapshots survive restarts. No credentials are stored by this project.
- **Dry-run first** — fills the creator form and stops before the publish button; captures a screenshot as evidence.
- **Explicit live gate** — `confirm` writes a 24-hour token bound to the copy, media and platform set; `publish --live --yes` is the only live path.
- **Backend verification** — after publishing, the tool reads the creator backend and matches title similarity + publish time + duration.
- **Scheduled spot checks** — every run checks login state, live status, platform row parsing and obvious anomalies (missing/restricted/zero views).
- **Portable** — macOS, Linux and Windows; launchd, crontab or Task Scheduler; no hard-coded user paths.
- **Tested** — 89 offline tests and 5 real-browser tests, including crash recovery and stale port handling.

## Requirements

| Requirement | Notes |
|---|---|
| Node.js **22+** | Uses the built-in `WebSocket` and `fetch`. |
| Google Chrome | The supported browser. macOS/Windows/Linux paths are auto-detected; set `CN4_CHROME` for custom installs. On macOS, a Chrome for Testing build at `~/.agents/chrome-for-testing/current` is preferred when present (it is not downloaded automatically). |
| ffmpeg / ffprobe | Optional. Needed for `media` aspect variants and duration matching; publishing still works without it. |

**Linux:** use the official Google Chrome `.deb`/`.rpm` package (`/usr/bin/google-chrome`, `google-chrome-stable` or `/opt/google/chrome/chrome`). Snap and Flatpak builds are **not** supported because their sandboxes do not allow a custom `--user-data-dir`.

## Install

This repository is an agent skill. Install it into your agent's skills directory, for example:

```bash
git clone https://github.com/Robin-fang611/cn4-publish.git "$HOME/.agents/skills/cn4-publish"
cd "$HOME/.agents/skills/cn4-publish"
node scripts/cn4.mjs doctor
```

Windows PowerShell:

```powershell
git clone https://github.com/Robin-fang611/cn4-publish.git "$env:USERPROFILE\.agents\skills\cn4-publish"
cd "$env:USERPROFILE\.agents\skills\cn4-publish"
node scripts/cn4.mjs doctor
```

You can also copy the directory into any agent that reads `SKILL.md` files. No npm install is required; the project has no runtime dependencies.

## Quick start

### 1. Check the browser

```bash
cd "$HOME/.agents/skills/cn4-publish/scripts"
node cn4.mjs browser status
```

The path should point to your system Google Chrome, or to Chrome for Testing on macOS if you installed it under `~/.agents/chrome-for-testing/current`. If it does not, install Chrome or set `CN4_CHROME` to the executable.

Why Chrome for Testing on macOS: while a headless system Chrome is running, macOS treats Google Chrome as already open and routes Dock clicks and links to the invisible instance. Chrome for Testing is a separate app bundle, so your everyday Chrome is unaffected.

### 2. Log in once per platform

```bash
node cn4.mjs login --platform douyin
node cn4.mjs login --platform xiaohongshu
node cn4.mjs login --platform bilibili
node cn4.mjs login --platform channels
node cn4.mjs keepalive --once --force   # expect 4/4
```

`login` opens one visible Chrome window, waits for the QR/password login, then closes it automatically. Only re-login the platform that actually expired.

### 3. Install scheduled checks

```bash
node cn4.mjs schedule install
node cn4.mjs schedule status
```

macOS uses launchd (`io.cn4.*`), Linux uses a managed crontab block, Windows uses Task Scheduler (`schtasks`). If the platform cannot schedule, run `node cn4.mjs spotcheck` manually.

### 4. Publish a video

A publish pack is just a directory:

```text
my-pack/
├── final.mp4
├── cover.jpg
├── work/qa.json
└── out/publish.md        # optional, first import only
```

See [`references/pack-example.md`](references/pack-example.md) for a complete `qa.json` and four-platform `cn4.json` example.

```bash
node cn4.mjs manifest --pack /path/to/my-pack --write
# edit cn4.json: per-platform title/body/tags
node cn4.mjs media --pack /path/to/my-pack          # optional 3:4 / 16:9 variants
node cn4.mjs publish --pack /path/to/my-pack        # dry-run
node cn4.mjs confirm --pack /path/to/my-pack        # after explicit human approval
node cn4.mjs publish --pack /path/to/my-pack --live --yes
node cn4.mjs verify --pack /path/to/my-pack
```

Only publish content you own the rights to. The tool does not bypass CAPTCHAs, risk controls or platform reviews.

## Commands

| Command | Purpose |
|---|---|
| `doctor` | Check Node, Chrome, profile, ffmpeg, schedule. |
| `browser status` | Show the detected Google Chrome and expected path. |
| `profile [status\|new\|legacy\|use --path <p>]` | Inspect or switch the login profile. |
| `login --platform <id>` | One visible window for QR/password login. |
| `keepalive [--once] [--force]` | Probe four platforms and snapshot cookies. |
| `manifest --pack <dir> [--write]` | Generate or validate `cn4.json`. |
| `media --pack <dir>` | Create 9:16 / 3:4 / 16:9 variants and covers. |
| `publish --pack <dir> [--platforms a,b]` | Dry-run by default; `--live --yes` to publish. |
| `confirm --pack <dir> [--platforms a,b]` | Write a 24h confirmation token. |
| `verify --pack <dir>` | Read the backend and verify items. |
| `spotcheck [--days 7] [--limit 3]` | Login, live status and anomaly checks. |
| `report` | Latest spot-check summary. |
| `metrics [--platforms a,b] [--days 7]` | Read the metrics time series that every spot-check appends (latest value + delta per item). No browser. |
| `schedule install\|status\|uninstall` | Install or inspect timers. |
| `inspect --platform <id>` | Dump form controls when a platform changes. |
| `version` | Version and resolved paths. |

## Configuration

All paths are configurable; defaults are portable.

| Variable | Default | Meaning |
|---|---|---|
| `CN4_HOME` | `~/.cn4` | Base directory for state and a new profile. |
| `CN4_STATE` | `$CN4_HOME/state` or an existing legacy state dir | Registry, reports, logs, cookie snapshots. |
| `CN4_PROFILE` | `$CN4_HOME/browser-profile` or an existing `~/.agents/browser-profile` | Dedicated Chrome profile. |
| `CN4_CHROME` / `CHROME_PATH` | auto-detected Google Chrome | Browser executable override. |
| `CN4_FFMPEG` / `CN4_FFPROBE` | `CN4_HOME/bin`, PATH, or macOS fallback | Media tools. |
| `CN4_LEGACY_LABELS` | empty | Comma-separated old scheduler labels to clean up on install. |

## How it works

```mermaid
flowchart LR
  Pack[Publish pack] --> Manifest[cn4.json validation]
  Manifest --> Gate[QA + confirmation token]
  Gate --> Engine[Platform engines<br/>CDP + Chrome profile]
  Engine --> Verify[Backend verification]
  Verify --> Registry[Local registry]
  Registry --> Spot[Spot-check<br/>login / live / metrics]
  Profile[(Chrome profile)] --- Engine
  Profile --- Spot
```

- `scripts/cn4.mjs` is the only entry point. It validates the pack, coordinates engines, records results and renders reports.
- `publish-cdp.mjs` handles Douyin, Xiaohongshu and Bilibili; `publish-channels.mjs` handles the WeChat Channels `wujie` shadow-DOM editor.
- A file lock serializes publish/spot-check/keepalive around the single browser profile.
- `registry.json` is an append-oriented state machine: `submitted` → `published`, with `uncertain` for “page finished but backend not matched”. `failed` means the publish button was never clicked.
- Cookie snapshots are rotated, and a shrinking snapshot never overwrites a larger one.

## Safety model

- **Dry-run default.** `publish` without `--live` stops before the publish button.
- **One human decision.** `confirm` writes a token bound to the copy, media hashes and platform set. Editing copy or media invalidates it. `--force` skips the duplicate-publish guard only; it does **not** skip the token or QA.
- **No automatic retries.** A failed step is reported with a screenshot and state file.
- **No credential storage.** Login is done in Chrome; this project never stores platform passwords or cookies outside the local Chrome profile.
- **No CAPTCHA bypass.** If a platform asks for verification, the run stops.

## Testing

```bash
node tests/runs.mjs              # 89 offline tests: contract, gates, registry, matching, locks, cookies, paths, schedulers, fuzzing
node tests/runs.mjs --browser    # 5 real-browser tests: cold start, stale port, force-kill recovery, cookie snapshot
```

The offline suite runs on Ubuntu, macOS and Windows in GitHub Actions.

Real-browser tests require Google Chrome and are opt-in because they start and kill a headless Chrome instance using a temporary profile.

## Project layout

```text
.
├── SKILL.md                     # agent-facing playbook
├── CHANGELOG.md
├── references/
│   ├── platforms.json           # limits, selectors and copy rules
│   ├── pack-example.md          # minimal pack, qa.json, cn4.json
│   └── runbook.md               # troubleshooting
├── scripts/
│   ├── cn4.mjs                  # CLI entry
│   ├── publish-cdp.mjs          # Douyin / Xiaohongshu / Bilibili
│   ├── publish-channels.mjs     # WeChat Channels
│   └── lib/                     # paths, manifest, gate, registry, verify, spotcheck, media, schedule
└── tests/
```

## Privacy

- No telemetry, analytics or remote logging.
- Cookies and login state stay in the local Chrome profile; `reports/`, `logs/` and `registry.json` stay under `CN4_STATE`.
- Confirmation tokens and QA evidence are local files.
- The repository contains no account identifiers, cookies, API keys or personal paths.

## Limitations

- The four platforms’ creator pages change regularly; selectors may need `inspect` + `references/platforms.json` updates.
- WeChat Channels does not accept a separate cover in this implementation; the platform uses a frame from the video.
- Bilibili partition selection depends on the page default.
- `media` aspect variants use a blurred-background pad; they are not native recompositions.
- Windows and Linux are covered by tests and scheduler code, but the primary day-to-day validation so far has been on macOS.

## Contributing

Issues and pull requests are welcome. Please run `node tests/runs.mjs` before opening a PR, and avoid committing real account data, cookies or screenshots containing personal information.

## License

[MIT](LICENSE)

## Disclaimer

This project is not affiliated with Douyin, Xiaohongshu, Bilibili or Tencent. Automating creator backends may violate platform terms of service and can lead to rate limits or account restrictions. Use it only on accounts you own or are authorized to operate, and review each platform’s rules before publishing.
