#!/usr/bin/env node
/**
 * cn4：四平台（抖音 / 小红书 / B站 / 视频号）发布、登录态保鲜、定期抽检的统一入口。
 *
 * 智能体只需要按 SKILL.md 的步骤调这一个命令；所有平台差异在 manifest 与
 * references/platforms.json 里，不要绕开它直接改引擎脚本。
 *
 *   node cn4.mjs doctor                         依赖与登录态自检
 *   node cn4.mjs status [--live] [--json]        一屏状态
 *   node cn4.mjs manifest --pack <包> [--write]  生成/校验发布清单
 *   node cn4.mjs confirm --pack <包>             人点头后写 24h 确认令牌
 *   node cn4.mjs publish --pack <包>             默认 dry-run（填好停在发布键前）
 *   node cn4.mjs publish --pack <包> --live --yes  真发
 *   node cn4.mjs verify --pack <包>             后台核对
 *   node cn4.mjs spotcheck [--days 7] [--limit 3] 定期抽检（同时把后台列表每一行写进指标时间序列）
 *   node cn4.mjs metrics [--days 7]             读指标时间序列
 *   node cn4.mjs keepalive [--once]             登录态保鲜
 *   node cn4.mjs login --platform douyin        扫码（唯一开窗的步骤）
 *   node cn4.mjs schedule install|status|uninstall
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import {
  CN4_HOME,
  COOKIE_FILE,
  LOGIN_STATE,
  LOGS,
  PLATFORMS,
  PLATFORM_IDS,
  PROFILE,
  PROFILE_CHOICE_FILE,
  LEGACY_PROFILE,
  REPORTS,
  SCRIPTS_DIR,
  SKILL_DIR,
  STATE_DIR,
  ensureState,
  findChrome,
  findMediaTool,
  logLine,
  nowIso,
  readJson,
  shortTime,
  writeJson,
} from './lib/paths.mjs';
import {
  loadManifest,
  manifestDigest,
  resolveMedia,
  tagsToEngineString,
  validateManifest,
  buildManifest,
} from './lib/manifest.mjs';
import { assertLiveReady, qaGate, readConfirm, revokeConfirm, writeConfirm } from './lib/gate.mjs';
import {
  entries,
  findBlocking,
  loadRegistry,
  metricsSeries,
  readObservations,
  saveRegistry,
  summary as registrySummary,
  upsertItem,
} from './lib/registry.mjs';
import {
  browserStatus,
  cachedLoginState,
  idleSeconds,
  loginInteractive,
  platformLoggedIn,
  probeAll,
  saveCookieSnapshot,
} from './lib/login.mjs';
import { videoDuration, verifyPlatform } from './lib/verify.mjs';
import { runSpotcheck } from './lib/spotcheck.mjs';
import { ensureAspectMedia } from './lib/media.mjs';
import { browserStatus as browserInstallStatus, installBrowser } from './lib/browser-install.mjs';
import * as schedule from './lib/schedule.mjs';
import { acquireLock } from './lib/cdp.mjs';

ensureState();
const VERSION = '1.1.0';
const argv = process.argv.slice(2);
const cmd = argv[0] || 'help';
const has = (name) => argv.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const index = argv.indexOf(`--${name}`);
  return index > -1 && argv[index + 1] && !argv[index + 1].startsWith('--') ? argv[index + 1] : fallback;
};
const jsonMode = has('json');
const quiet = has('quiet');
const say = (...args) => {
  if (!quiet) console.log(...args);
};
const fail = (message, code = 2) => {
  console.error(`✗ ${message}`);
  process.exitCode = code;
};

function platformList(value) {
  if (!value) return PLATFORM_IDS.slice();
  const ids = String(value)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  for (const id of ids) if (!PLATFORMS[id]) throw new Error(`未知平台：${id}（可选 ${PLATFORM_IDS.join('/')}）`);
  return ids;
}

function requirePack() {
  const value = opt('pack');
  if (!value) throw new Error('缺 --pack <发布包目录>');
  const pack = path.resolve(value);
  if (!fs.existsSync(pack)) throw new Error(`发布包不存在：${pack}`);
  return pack;
}


// ── doctor ────────────────────────────────────────────────────────────────
async function doctor() {
  const checks = [];
  const nodeMajor = parseInt(process.versions.node.split('.')[0], 10);
  checks.push({ id: 'node', ok: nodeMajor >= 22, detail: `Node ${process.versions.node}${nodeMajor >= 22 ? '' : '（需要 22+，内置 WebSocket）'}` });
  const chrome = findChrome();
  checks.push({
    id: 'browser',
    ok: !!chrome,
    detail: chrome ? `${chrome.cmd}${chrome.source === 'env' ? '（CN4_CHROME 指定）' : ''}` : '未安装：先安装 Google Chrome，或用 CN4_CHROME 指定',
  });
  checks.push({ id: 'profile', ok: fs.existsSync(PROFILE), detail: `${PROFILE}${fs.existsSync(PROFILE) ? '' : '（首次登录后生成）'}` });
  try {
    fs.writeFileSync(path.join(STATE_DIR, '.write-test'), 'ok');
    fs.rmSync(path.join(STATE_DIR, '.write-test'), { force: true });
    checks.push({ id: 'state', ok: true, detail: STATE_DIR });
  } catch (error) {
    checks.push({ id: 'state', ok: false, detail: `状态目录不可写：${error.message}` });
  }
  for (const [id, file] of [['publish-cdp.mjs', path.join(SCRIPTS_DIR, 'publish-cdp.mjs')], ['publish-channels.mjs', path.join(SCRIPTS_DIR, 'publish-channels.mjs')], ['platforms.json', path.join(SKILL_DIR, 'references', 'platforms.json')]]) {
    checks.push({ id, ok: fs.existsSync(file), detail: file });
  }
  const ffmpeg = findMediaTool('ffmpeg');
  const ffprobe = findMediaTool('ffprobe');
  checks.push({ id: 'ffmpeg', ok: !!ffmpeg, detail: ffmpeg ? ffmpeg.cmd : '找不到 ffmpeg（画幅变体/时长核对会退化）' });
  checks.push({ id: 'ffprobe', ok: !!ffprobe, detail: ffprobe ? ffprobe.cmd : '找不到 ffprobe' });
  const login = readJson(LOGIN_STATE, null);
  checks.push({ id: 'login-cache', ok: !!login && login.ok === true, detail: login ? `${login.ready}/${login.total} 已登录 · ${shortTime(login.checkedAt)}` : '还没跑过巡检' });
  const cookies = readJson(COOKIE_FILE, []) || [];
  checks.push({ id: 'cookies', ok: cookies.length > 0, detail: `${cookies.length} 条快照` });
  const jobs = schedule.status();
  checks.push({ id: 'schedule', ok: jobs.every((job) => job.loaded), detail: jobs.map((job) => `${job.label}:${job.loaded ? '已加载' : '未加载'}`).join(' · ') });

  const criticalIds = ['node', 'browser', 'state', 'publish-cdp.mjs', 'publish-channels.mjs', 'platforms.json'];
  if (jsonMode) {
    console.log(JSON.stringify({ ok: !checks.some((check) => !check.ok && criticalIds.includes(check.id)), checks }, null, 2));
  } else {
    console.log('cn4 自检\n');
    for (const check of checks) console.log(`  ${check.ok ? '✓' : '·'} ${check.id.padEnd(14)} ${check.detail}`);
    const critical = checks.filter((check) => !check.ok && criticalIds.includes(check.id));
    console.log(`\n${critical.length ? `✗ ${critical.length} 项阻断` : '✓ 可以开跑'}`);
    if (!findChrome()) {
      console.log('  下一步：安装 Google Chrome，再跑 node cn4.mjs browser status');
    } else if (login && !login.ok) {
      const missing = (login.platforms || []).filter((row) => !row.ok).map((row) => row.id);
      console.log(`  下一步：node cn4.mjs login --platform ${missing.join(' --platform ')}`);
    } else if (!login) {
      console.log('  下一步：node cn4.mjs keepalive --once --force');
    }
  }
  process.exitCode = checks.some((check) => !check.ok && ['node', 'chrome', 'state', 'publish-cdp.mjs', 'publish-channels.mjs', 'platforms.json'].includes(check.id)) ? 1 : 0;
}

// ── profile / browser / version ───────────────────────────────────────────
function profileCommand() {
  const action = opt('action') || argv[1] || 'status';
  const choice = readJson(PROFILE_CHOICE_FILE, null);
  if (action === 'new') {
    const target = path.join(CN4_HOME, 'browser-profile');
    fs.mkdirSync(target, { recursive: true });
    writeJson(PROFILE_CHOICE_FILE, { path: target, mode: 'mock-keychain', at: nowIso() });
    say(`已切到新 profile：${target}`);
    say('下一步：四个平台各 login 一次（扫码，只这一次；不会再问 macOS 密码）');
    return;
  }
  if (action === 'legacy') {
    if (!fs.existsSync(LEGACY_PROFILE)) throw new Error(`旧 profile 不存在：${LEGACY_PROFILE}`);
    writeJson(PROFILE_CHOICE_FILE, { path: LEGACY_PROFILE, mode: 'system-keychain', at: nowIso() });
    say(`已切回旧 profile：${LEGACY_PROFILE}`);
    return;
  }
  if (action === 'use') {
    const value = opt('path');
    if (!value || !fs.existsSync(value)) throw new Error('缺 --path <存在的 profile 目录>');
    writeJson(PROFILE_CHOICE_FILE, { path: path.resolve(value), mode: 'custom', at: nowIso() });
    say(`已切到 profile：${path.resolve(value)}`);
    return;
  }
  const rows = {
    current: PROFILE,
    legacy: LEGACY_PROFILE,
    legacyExists: fs.existsSync(LEGACY_PROFILE),
    choiceFile: PROFILE_CHOICE_FILE,
    choice,
    source: process.env.CN4_PROFILE
      ? 'CN4_PROFILE'
      : choice
        ? (choice.path === path.join(CN4_HOME, 'browser-profile') ? 'new' : 'profile.json')
        : fs.existsSync(LEGACY_PROFILE)
          ? 'legacy'
          : 'new-default',
  };
  if (jsonMode) {
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  console.log('profile 选择\n');
  console.log(`  当前     ${rows.current}`);
  console.log(`  来源     ${rows.source}`);
  console.log(`  旧 profile ${rows.legacyExists ? '在' : '缺'}  ${rows.legacy}`);
  console.log(`  选择文件 ${fs.existsSync(PROFILE_CHOICE_FILE) ? '在' : '缺'}  ${PROFILE_CHOICE_FILE}`);
  console.log('\n  仍弹 macOS 密码：node cn4.mjs profile new，然后四个平台各 login 一次');
}

// ── browser / version ─────────────────────────────────────────────────────
async function browserCommand() {
  const action = opt('action') || argv[1] || 'status';
  if (action === 'install') {
    const result = await installBrowser({ force: has('force'), log: (line) => say(line) });
    if (jsonMode) console.log(JSON.stringify(result, null, 2));
    else console.log(`✓ Google Chrome ${result.skipped ? '已安装' : '可用'}\n  ${result.path}`);
    return;
  }
  const status = browserInstallStatus();
  if (jsonMode) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }
  console.log(`浏览器：${status.source === 'chrome-for-testing' ? 'Chrome for Testing' : 'Google Chrome'}\n`);
  console.log(`  已安装   ${status.installed ? '是' : '否'}`);
    console.log(`  路径     ${status.path || '—'}`);
  if (!status.installed) console.log(`  期望路径 ${status.expectedPath || '—'}`);
  console.log(`  来源     ${status.source || '—'}`);
  console.log(`  平台     ${status.platform || `${process.platform}/${process.arch}（无官方包）`}`);
  if (!status.installed) console.log(`\n  下一步：安装 Google Chrome（${status.download}），或设置 CN4_CHROME`);
}

function versionCommand() {
  console.log(`cn4-publish ${VERSION}`);
  console.log(`  CN4_HOME   ${CN4_HOME}`);
  console.log(`  STATE      ${STATE_DIR}`);
  console.log(`  PROFILE    ${PROFILE}`);
  console.log(`  Node       ${process.version}`);
  console.log(`  Platform   ${process.platform}/${process.arch}`);
}

// ── status ────────────────────────────────────────────────────────────────
async function status() {
  let login = cachedLoginState(720);
  if (has('live') || !login) {
    say('探测登录态（无头，约 30 秒）…');
    login = await probeAll(PLATFORM_IDS, { log: quiet ? () => {} : (line) => console.log(line) });
  }
  const browser = await browserStatus();
  const browserInstall = browserInstallStatus();
  const registry = loadRegistry();
  const counts = registrySummary(registry);
  const recent = entries({ days: 14, limit: 8 });
  const latest = readJson(path.join(REPORTS, 'spotcheck-latest.json'), null);
  const jobs = schedule.status();

  if (jsonMode) {
    console.log(JSON.stringify({ at: nowIso(), browser, login, registry: counts, recent, spotcheck: latest, schedule: jobs }, null, 2));
    return;
  }
  console.log('cn4 四平台状态\n');
  console.log(`浏览器  ${browserInstall.installed ? (browserInstall.source === 'chrome-for-testing' ? 'Chrome for Testing' : 'Google Chrome') : '未安装'} · ${browser.running ? `${browser.headless ? '无头' : '有头（异常）'} · 端口 ${browser.port}` : '未运行（按需拉起）'} · profile ${browser.profileExists ? '在' : '缺'} · Cookie 快照 ${browser.cookieSnapshot} 条`);
  console.log(`登录    ${login ? `${login.ready}/${login.total} · ${shortTime(login.checkedAt)} 检查` : '未检查'}`);
  for (const row of login?.platforms || []) console.log(`        ${row.ok ? '✅' : '⬜'} ${row.name} ${row.note}`);
  console.log(`登记    ${counts.total} 条 · ${Object.entries(counts.counts).map(([key, value]) => `${key} ${value}`).join(' · ') || '空'}`);
  if (recent.length) {
    console.log('最近    ');
    for (const item of recent.slice(0, 5)) {
      console.log(`        ${shortTime(item.publishedAt || item.lastAttemptAt)} · ${PLATFORMS[item.platform]?.name || item.platform} · ${item.state} · ${String(item.title || '').slice(0, 18)}`);
    }
  }
  console.log(`抽检    ${latest ? `${shortTime(latest.at)} · P0 ${latest.summary.severity.P0} P1 ${latest.summary.severity.P1} P2 ${latest.summary.severity.P2}` : '还没跑过'}`);
  console.log(`定时    ${jobs.map((job) => `${job.label.replace('io.cn4.', '')}:${job.loaded ? '✓' : '·'}`).join(' · ')}`);
  const failed = login ? login.platforms.filter((row) => !row.ok) : [];
  // ready === false 是页面没渲染出来、判不了登录，不等于掉线，别让人去扫码
  const loggedOut = failed.filter((row) => row.ready !== false);
  const next = loggedOut.length
    ? `下一步：cn4 login --platform ${loggedOut.map((row) => row.id).join(' --platform ')}`
    : failed.length
      ? '下一步：页面没加载出来、判不了登录，过几分钟再跑 cn4 status --live'
      : '状态正常；发布走 cn4 publish --pack <包>';
  console.log(`\n${next}`);
}

// ── keepalive ─────────────────────────────────────────────────────────────
let keepalivePidFile = path.join(STATE_DIR, 'keepalive.pid');
let keepaliveStateFile = path.join(STATE_DIR, 'keepalive.json');

function stopKeepalive() {
  if (!fs.existsSync(keepalivePidFile)) {
    say('keepalive 没在跑');
    return;
  }
  const pid = parseInt(fs.readFileSync(keepalivePidFile, 'utf8').trim(), 10);
  if (Number.isFinite(pid)) {
    try {
      process.kill(pid, 'SIGTERM');
      say(`已停 keepalive pid=${pid}`);
    } catch (error) {
      say(`pid ${pid} 已不在：${error.message}`);
    }
  }
  fs.rmSync(keepalivePidFile, { force: true });
}

async function keepalive() {
  if (has('stop')) {
    stopKeepalive();
    return;
  }
  const minutes = Math.max(5, parseInt(opt('minutes', '20'), 10) || 20);
  const force = has('force') || has('refresh');
  const once = has('once') || has('refresh');
  let cycles = 0;
  const cleanup = () => {
    try {
      fs.rmSync(keepalivePidFile, { force: true });
    } catch {}
  };
  process.on('SIGTERM', () => {
    cleanup();
    process.exit(0);
  });
  process.on('SIGINT', () => {
    cleanup();
    process.exit(0);
  });
  if (!once) {
    fs.writeFileSync(keepalivePidFile, String(process.pid));
    say(`keepalive 常驻：每 ${minutes} 分钟一轮（pid ${process.pid}）`);
  }
  for (;;) {
    cycles += 1;
    let result = null;
    if (!force && idleSeconds() < 60 && !once) {
      result = { skipped: 'user-active', note: '用户在电脑前，本轮不打扰' };
    } else {
      let release = null;
      try {
        release = acquireLock(path.join(STATE_DIR, 'locks', 'browser.lock'), { staleMs: 12 * 60 * 1000, label: 'keepalive' });
      } catch (error) {
        result = { skipped: 'busy', note: String(error.message || error) };
      }
      if (release) {
        try {
          result = await probeAll(PLATFORM_IDS, { log: quiet ? () => {} : (line) => console.log(line) });
        } catch (error) {
          result = { ok: false, error: String(error.message || error) };
          logLine('keepalive', `失败：${result.error}`);
        } finally {
          release();
        }
      }
    }
    writeJson(keepaliveStateFile, {
      running: !once,
      pid: process.pid,
      cycles,
      intervalMin: minutes,
      updatedAt: nowIso(),
      ...result,
    });
    if (result && result.skipped) say(`本轮跳过：${result.note}`);
    else if (result && result.platforms) say(`本轮 ${result.ready}/${result.total} 已登录 · Cookie ${result.cookies?.count ?? '—'} 条`);
    if (once) break;
    await new Promise((resolve) => setTimeout(resolve, minutes * 60 * 1000));
  }
  cleanup();
}

// ── manifest / confirm / media ────────────────────────────────────────────
function manifest() {
  const pack = requirePack();
  const file = path.join(pack, 'cn4.json');
  if (has('write')) {
    if (fs.existsSync(file) && !has('force')) throw new Error('cn4.json 已存在；要重写加 --force');
    const base = buildManifest(pack);
    const doc = {
      version: 1,
      pack: path.basename(pack),
      qa: base.qa,
      _hint: 'platforms 里的字段留空则继承顶层 title/body/tags；四平台的上限与文风见 references/platforms.json。',
      title: base.platforms.douyin.title,
      body: base.platforms.douyin.body,
      tags: base.platforms.douyin.tags,
      platforms: Object.fromEntries(PLATFORM_IDS.map((id) => [id, {}])),
    };
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
    say(`已写 ${file}`);
  }
  const loaded = loadManifest(pack);
  const validation = validateManifest(pack, loaded, { platforms: platformList(opt('platforms')), strictAspect: has('strict-aspect') });
  if (jsonMode) {
    console.log(JSON.stringify({ file, manifest: loaded, validation, digest: manifestDigest(pack, loaded) }, null, 2));
    return;
  }
  console.log(`发布包：${pack}`);
  console.log(`素材：${PLATFORM_IDS.map((id) => `${PLATFORMS[id].name} ${loaded.platforms[id].video || '缺'}`).join(' · ')}`);
  for (const [id, detail] of Object.entries(validation.details)) {
    console.log(`  ${PLATFORMS[id].name.padEnd(4)} 标题 ${detail.chars.title}/${detail.limits.title ?? '∞'} · 正文 ${detail.chars.body}/${detail.limits.body ?? '∞'} · 标签 ${detail.chars.tags}/${detail.limits.tags ?? '∞'}`);
  }
  for (const row of validation.errors) console.log(`  ✗ [${PLATFORMS[row.platform].name}] ${row.message}`);
  for (const row of validation.warnings) console.log(`  · [${PLATFORMS[row.platform].name}] ${row.message}`);
  console.log(`\n${validation.ok ? '✓ 可以 dry-run' : `✗ ${validation.errors.length} 处要改（按 references/platforms.json 的规则重写，别截断）`}`);
  process.exitCode = validation.ok ? 0 : 2;
}

function confirm() {
  const pack = requirePack();
  if (has('revoke')) {
    revokeConfirm(pack);
    say('已撤销确认令牌');
    return;
  }
  const loaded = loadManifest(pack);
  const validation = validateManifest(pack, loaded);
  if (!validation.ok) throw new Error(`清单还有 ${validation.errors.length} 处硬错误，先改完再确认：${validation.errors.map((row) => `[${row.platform}] ${row.message}`).join('；')}`);
  const qa = qaGate(pack, loaded);
  if (!qa.ok) throw new Error(`质量闸门未过：${qa.reason}`);
  const ttl = parseInt(opt('ttl', '24'), 10) || 24;
  const scope = platformList(opt('platforms'));
  const token = writeConfirm(pack, loaded, { ttlHours: ttl, platforms: scope });
  if (jsonMode) console.log(JSON.stringify(token, null, 2));
  else {
    console.log(`✓ 确认令牌已写：${path.join(pack, '.cn4', 'confirm.json')}`);
    console.log(`  覆盖平台 ${token.platforms.map((id) => PLATFORMS[id].name).join('、')} · 摘要 ${token.digest} · 有效到 ${shortTime(token.expiresAt)}`);
    const scopeArg = token.platforms && token.platforms.length < PLATFORM_IDS.length ? ` --platforms ${token.platforms.join(',')}` : '';
    console.log(`  下一步：node cn4.mjs publish --pack "${pack}"${scopeArg} --live --yes`);
  }
}

function media() {
  const pack = requirePack();
  const loaded = loadManifest(pack);
  const result = ensureAspectMedia(pack, loaded, { force: has('force'), log: (line) => say(line) });
  if (!result.ok) throw new Error(result.reason);
  // 生成后把 cn4.json 里的素材路径指向新变体，避免下次校验又退回母版
  const file = path.join(pack, 'cn4.json');
  if (fs.existsSync(file)) {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const id of PLATFORM_IDS) {
      const key = PLATFORMS[id].aspectKey;
      const videoRel = path.relative(pack, path.join(result.dir, `final-${key}.mp4`));
      const coverRel = path.relative(pack, path.join(result.dir, `cover-${key}.jpg`));
      if (doc.platforms?.[id]) {
        if (fs.existsSync(path.join(pack, videoRel))) doc.platforms[id].video = videoRel;
        if (fs.existsSync(path.join(pack, coverRel))) doc.platforms[id].cover = coverRel;
      }
    }
    fs.writeFileSync(file, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  }
  if (jsonMode) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`✓ 画幅就绪：新建 ${result.created.length} 个，跳过 ${result.skipped.length} 个`);
    for (const file of result.created) console.log(`  + ${path.relative(pack, file)}`);
  }
}

// ── publish ───────────────────────────────────────────────────────────────
function engineStateBlock(pack, platform, video) {
  const files = [
    path.join(pack, '.cn4', `publish-${platform}.json`),
    video ? path.join(path.dirname(video), `publish-${platform}.json`) : null,
  ].filter(Boolean);
  for (const file of files) {
    const state = readJson(file, null);
    if (!state || !['submitted', 'published', 'uncertain'].includes(state.status)) continue;
    const age = Date.now() - Date.parse(state.at || state.finishedAt || 0);
    if (!Number.isFinite(age) || age < 7 * 24 * 3600 * 1000) return { file, status: state.status, at: state.at || null };
  }
  return null;
}

function readPublishState(file, video, platform) {
  const candidates = [file, video ? path.join(path.dirname(video), `publish-${platform}.json`) : null].filter(Boolean);
  for (const candidate of candidates) {
    const state = readJson(candidate, null);
    if (state) return { state, source: candidate };
  }
  return { state: null, source: null };
}

function runEngine(platform, copy, video, cover, pack, dry) {
  const stateFile = path.join(pack, '.cn4', `publish-${platform}.json`);
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tags = tagsToEngineString(copy.tags);
  let args;
  if (platform === 'channels') {
    args = [
      path.join(SCRIPTS_DIR, 'publish-channels.mjs'),
      `--video=${video}`,
      `--title=${copy.title}`,
      `--desc=${copy.body}`,
      `--state=${stateFile}`,
    ];
    if (tags) args.push(`--tags=${tags}`);
    args.push(dry ? '--dry-run' : '--live');
    if (has('force')) args.push('--force');
  } else {
    args = [
      path.join(SCRIPTS_DIR, 'publish-cdp.mjs'),
      'post',
      `--platform=${platform}`,
      `--video=${video}`,
      `--title=${copy.title}`,
      `--desc=${copy.body}`,
    ];
    if (tags) args.push(`--tags=${tags}`);
    if (cover && fs.existsSync(cover)) args.push(`--cover=${cover}`);
    if (dry) args.push('--dry-run');
  }
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      cwd: SKILL_DIR,
      env: { ...process.env, CN4_STATE: STATE_DIR },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGTERM');
      } catch {}
      output += '\n[cn4] 超时，已终止（状态以落盘 JSON 为准，不自动重试）\n';
    }, dry ? 10 * 60 * 1000 : 35 * 60 * 1000);
    child.stdout?.on('data', (chunk) => {
      const text = String(chunk);
      output += text;
      if (!quiet) process.stdout.write(text.replace(/^/gm, `    ${PLATFORMS[platform].name} | `));
    });
    child.stderr?.on('data', (chunk) => {
      const text = String(chunk);
      output += text;
      if (!quiet) process.stderr.write(text.replace(/^/gm, `    ${PLATFORMS[platform].name} ! `));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const { state, source } = readPublishState(stateFile, video, platform);
      if (state && source && source !== stateFile) {
        fs.mkdirSync(path.dirname(stateFile), { recursive: true });
        fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
      }
      resolve({ platform, code, state, stateFile, output });
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({ platform, code: 1, state: null, stateFile, output: `${output}\n${error.message}` });
    });
  });
}

async function publish() {
  const pack = requirePack();
  const platforms = platformList(opt('platforms'));
  const dry = !has('live') || has('dry-run');
  const loaded = loadManifest(pack);
  const validation = validateManifest(pack, loaded, { platforms, strictAspect: has('strict-aspect') });
  if (!validation.ok) {
    for (const row of validation.errors) console.error(`✗ [${PLATFORMS[row.platform].name}] ${row.message}`);
    fail('清单有硬错误，一条都不发。先改文案/素材（见 references/platforms.json）', 2);
    return;
  }
  for (const row of validation.warnings) say(`· [${PLATFORMS[row.platform].name}] ${row.message}`);

  if (!dry) {
    if (!has('yes')) {
      fail('真发必须显式加 --yes；先 dry-run 看一眼，再 confirm + --live --yes', 2);
      return;
    }
    try {
      assertLiveReady(pack, loaded, { platforms });
    } catch (error) {
      fail(String(error.message || error), 2);
      return;
    }
  }

  const registry = loadRegistry();
  const targets = [];
  for (const platform of platforms) {
    const blocked = findBlocking(registry, path.basename(pack), platform);
    if (blocked && !has('force')) {
      say(`· ${PLATFORMS[platform].name} 跳过：登记簿已是 ${blocked.state}（${shortTime(blocked.lastAttemptAt)}）；确认没发出去才加 --force`);
      continue;
    }
    // 进程被杀时登记簿可能还没写，但引擎状态文件已经落了：同一道闸再查一次
    const engine = engineStateBlock(pack, platform, resolveMedia(pack, loaded.platforms[platform]?.video));
    if (engine && !has('force')) {
      say(`· ${PLATFORMS[platform].name} 跳过：引擎状态文件是 ${engine.status}（${shortTime(engine.at)}）；先 verify，确认没发出去才加 --force`);
      continue;
    }
    targets.push(platform);
  }
  if (!targets.length) {
    fail('没有可发的平台', 4);
    return;
  }

  if (!findChrome()) {
    fail('唯一浏览器未安装：先安装 Google Chrome，或用 CN4_CHROME 指定', 4);
    return;
  }
  const cached = cachedLoginState(120);
  let login = cached;
  if (!login || targets.some((platform) => !platformLoggedIn(login, platform))) {
    say('发布前检查登录态（无头）…');
    login = await probeAll(targets, { log: quiet ? () => {} : (line) => console.log(line) });
  }
  const logged = targets.filter((platform) => platformLoggedIn(login, platform));
  const blockedByLogin = targets.filter((platform) => !platformLoggedIn(login, platform));
  for (const platform of blockedByLogin) say(`✗ ${PLATFORMS[platform].name} 未登录，跳过：先 cn4 login --platform ${platform}`);
  if (!logged.length) {
    fail('四平台都未登录，一条都没发', 4);
    return;
  }

  let release = null;
  try {
    release = acquireLock(path.join(STATE_DIR, 'locks', 'browser.lock'), { staleMs: 40 * 60 * 1000, label: 'publish' });
  } catch (error) {
    fail(`浏览器忙：${error.message}`, 4);
    return;
  }

  const registryNow = loadRegistry();
  const runFile = path.join(STATE_DIR, 'publish-runs', `${nowIso().replace(/[:.]/g, '-')}.json`);
  const run = { at: nowIso(), pack, mode: dry ? 'dry-run' : 'live', platforms: [], qa: qaGate(pack, loaded), confirm: dry ? null : readConfirm(pack, loaded, { platforms }) };
  try {
    for (const platform of logged) {
      const copy = loaded.platforms[platform];
      const video = resolveMedia(pack, copy.video);
      const cover = resolveMedia(pack, copy.cover);
      say(`\n▶ ${PLATFORMS[platform].name} ${dry ? 'dry-run' : 'live'}`);
      const result = await runEngine(platform, copy, video, cover, pack, dry);
      const state = result.state;
      // live 模式下没有状态文件 = 结果未知；宁可记 uncertain 等人工核对，也不按 failed 自动重跑
      const engineStatus = state?.status || (dry ? 'failed' : 'uncertain');
      const row = {
        platform,
        engineStatus,
        engineExit: result.code,
        title: copy.title,
        video,
        cover,
        stateFile: result.stateFile,
        reason: state?.error || (!state && !dry ? '引擎没有落状态文件，发布结果未知' : null),
      };
      run.platforms.push(row);

      if (dry) {
        row.outcome = engineStatus === 'dry-run' ? 'dry-run-ok' : 'failed';
        say(`  ${row.outcome === 'dry-run-ok' ? '✓ 停在发布键前' : `✗ ${state?.error || '没有走到 dry-run 终点'}`}`);
        continue;
      }

      if (!['submitted', 'published', 'uncertain'].includes(engineStatus)) {
        row.outcome = 'failed';
        upsertItem(registryNow, {
          packName: path.basename(pack),
          pack,
          platform,
          state: 'failed',
          mode: 'live',
          title: copy.title,
          body: copy.body,
          video,
          cover,
          duration: state?.duration || videoDuration(video),
          reason: state?.error || `引擎状态 ${engineStatus}`,
        });
        saveRegistry(registryNow);
        say(`  ✗ 失败：${row.reason || engineStatus}（不重试）`);
        continue;
      }

      // 刚发完就核对：以「现在」为预期发布时刻，避免上传耗时把时间窗撑爆
      const expectedDuration = state?.duration || videoDuration(video);
      const at = Date.now();
      say('  后台核对…');
      const verify = has('no-verify')
        ? { verdict: 'UNKNOWN', reason: '按要求跳过核对' }
        : await verifyPlatform(platform, { title: copy.title, body: copy.body, at, expectedDuration });
      row.verify = verify;
      const found = verify.verdict === 'FOUND';
      row.outcome = found ? 'published' : 'uncertain';
      upsertItem(registryNow, {
        packName: path.basename(pack),
        pack,
        platform,
        state: found ? 'published' : 'uncertain',
        mode: 'live',
        title: copy.title,
        body: copy.body,
        video,
        cover,
        duration: expectedDuration,
        publishedAt: state?.at || new Date().toISOString(),
        verifiedAt: nowIso(),
        verifyReason: verify.reason,
        postUrl: verify.best?.postUrl || null,
        status: verify.best?.status || null,
      });
      saveRegistry(registryNow);
      say(found ? `  ✓ 后台命中：${verify.reason}` : `  ? 已提交但未核到：${verify.reason}（登记为 uncertain，不重试）`);
    }
  } finally {
    release();
    if (!dry) saveRegistry(registryNow);
    writeJson(runFile, run);
  }

  const outcomes = run.platforms.map((row) => row.outcome);
  const failedCount = outcomes.filter((outcome) => outcome === 'failed').length;
  const uncertainCount = outcomes.filter((outcome) => outcome === 'uncertain').length;
  if (jsonMode) console.log(JSON.stringify(run, null, 2));
  else {
    console.log(`\n${dry ? 'dry-run' : '发布'}完成：${outcomes.filter((outcome) => outcome === 'published' || outcome === 'dry-run-ok').length}/${outcomes.length} 正常${failedCount ? ` · ${failedCount} 失败` : ''}${uncertainCount ? ` · ${uncertainCount} 待核` : ''}`);
    console.log(`记录：${runFile}`);
    if (uncertainCount) console.log('待核的先跑 cn4 verify，不准自动重发。');
  }
  process.exitCode = failedCount ? 4 : uncertainCount ? 3 : 0;
}

// ── verify / spotcheck / report ───────────────────────────────────────────
async function verifyCommand() {
  const pack = requirePack();
  const loaded = loadManifest(pack);
  const registry = loadRegistry();
  const packName = path.basename(pack);
  const fromRegistry = registry.items.filter((item) => item.packName === packName).map((item) => item.platform);
  const platforms = opt('platforms') ? platformList(opt('platforms')) : fromRegistry.length ? [...new Set(fromRegistry)] : PLATFORM_IDS.slice();
  const results = [];
  for (const platform of platforms) {
    const entry = registry.items.find((item) => item.packName === path.basename(pack) && item.platform === platform);
    const copy = loaded.platforms[platform];
    const at = Date.parse(entry?.publishedAt || opt('at') || '') || Date.now();
    const duration = entry?.duration || videoDuration(resolveMedia(pack, copy.video));
    say(`核对 ${PLATFORMS[platform].name}…`);
    const result = await verifyPlatform(platform, { title: copy.title, body: copy.body, at, expectedDuration: duration, screenshot: path.join(STATE_DIR, 'verify', `verify-${platform}.png`) });
    results.push({ platform, ...result });
    if (entry && result.verdict === 'FOUND') {
      entry.state = 'published';
      entry.verifiedAt = nowIso();
      entry.verifyReason = result.reason;
      entry.postUrl = result.best?.postUrl || entry.postUrl || null;
    }
  }
  saveRegistry(registry);
  if (jsonMode) console.log(JSON.stringify(results, null, 2));
  else for (const row of results) console.log(`  ${row.verdict === 'FOUND' ? '✓' : row.verdict === 'NOT_FOUND' ? '✗' : '?'} ${PLATFORMS[row.platform].name} ${row.verdict}：${row.reason}`);
  process.exitCode = results.some((row) => row.verdict !== 'FOUND') ? 3 : 0;
}

async function spotcheckCommand() {
  const platforms = platformList(opt('platforms'));
  const days = parseInt(opt('days', '7'), 10) || 7;
  const limit = parseInt(opt('limit', '3'), 10) || 3;
  let release = null;
  try {
    release = acquireLock(path.join(STATE_DIR, 'locks', 'browser.lock'), { staleMs: 20 * 60 * 1000, label: 'spotcheck' });
  } catch (error) {
    fail(`浏览器忙：${error.message}`, 4);
    return;
  }
  let report;
  try {
    report = await runSpotcheck({
      platforms,
      days,
      limit,
      all: has('all'),
      log: quiet ? () => {} : (line) => console.log(line),
      notify: has('notify'),
      screenshot: !has('no-shot'),
    });
  } finally {
    release();
  }
  if (jsonMode) console.log(JSON.stringify(report, null, 2));
  else console.log(`\n${report.markdown}`);
  process.exitCode = report.summary.severity.P0 || report.summary.severity.P1 ? 3 : 0;
}

function reportCommand() {
  const latest = readJson(path.join(REPORTS, 'spotcheck-latest.json'), null);
  const registry = loadRegistry();
  const counts = registrySummary(registry);
  if (jsonMode) {
    console.log(JSON.stringify({ at: nowIso(), registry: counts, latest }, null, 2));
    return;
  }
  console.log('cn4 报告\n');
  console.log(`登记：${counts.total} 条 · ${Object.entries(counts.counts).map(([key, value]) => `${key} ${value}`).join(' · ') || '空'}`);
  if (!latest) {
    console.log('抽检：还没跑过（cn4 spotcheck）');
    return;
  }
  console.log(`抽检：${shortTime(latest.at)} · 检查 ${latest.summary.items} 条 · P0 ${latest.summary.severity.P0} P1 ${latest.summary.severity.P1} P2 ${latest.summary.severity.P2}`);
  for (const row of latest.anomalies.slice(0, 8)) console.log(`  [${row.severity}] ${PLATFORMS[row.platform]?.name || row.platform}：${row.message}`);
  console.log(`\n完整报告：${path.join(REPORTS, 'spotcheck-latest.md')}`);
}

/** 指标时间序列：读 spotcheck 落下的后台列表观测，每条内容一行（最新值 + 窗口增量）。只读，不开浏览器。 */
function metricsCommand() {
  const platforms = platformList(opt('platforms'));
  const days = opt('days') ? parseInt(opt('days'), 10) || null : null;
  const series = metricsSeries(readObservations({ platforms, days, source: 'list' }));
  const limit = parseInt(opt('limit', '20'), 10) || 20;
  if (jsonMode) {
    console.log(JSON.stringify({ at: nowIso(), days, items: series }, null, 2));
    return;
  }
  if (!series.length) {
    console.log('还没有指标观测：跑一次 cn4 spotcheck（定时任务每天 10:05 / 20:05 也会写）');
    return;
  }
  const keys = ['impression', 'view', 'like', 'comment', 'favorite', 'share', 'subscribe_delta'];
  console.log(`cn4 指标 · ${series.length} 条内容${days ? ` · 近 ${days} 天观测` : ''}\n`);
  for (const item of series.slice(0, limit)) {
    const bits = keys
      .filter((key) => item.metrics[key] !== undefined)
      .map((key) => `${key} ${item.metrics[key]}${item.delta[key] ? `(+${item.delta[key]})` : ''}`);
    const published = item.publishedAt ? shortTime(item.publishedAt) : '—';
    const status = item.status && item.status !== '已发布' ? ` [${item.status}]` : '';
    console.log(`  ${(PLATFORMS[item.platform]?.name || item.platform).padEnd(4)} ${published}  ${String(item.title).slice(0, 24)}${status}`);
    console.log(`        ${bits.join(' · ')}  · ${item.observations} 次观测`);
  }
}

// ── login / selftest / inspect / schedule ─────────────────────────────────
async function loginCommand() {
  const platform = opt('platform');
  if (!platform) throw new Error('缺 --platform（douyin/xiaohongshu/bilibili/channels）');
  if (!PLATFORMS[platform]) throw new Error(`未知平台：${platform}`);
  let release = null;
  try {
    release = acquireLock(path.join(STATE_DIR, 'locks', 'browser.lock'), { staleMs: 40 * 60 * 1000, label: 'login' });
  } catch (error) {
    throw new Error(`浏览器忙：${error.message}`);
  }
  try {
    const wait = parseInt(opt('wait', '300'), 10) || 300;
    const result = await loginInteractive(platform, { waitSec: wait, log: (line) => console.log(line) });
    const state = await probeAll([platform], { log: quiet ? () => {} : (line) => console.log(line) });
    if (jsonMode) console.log(JSON.stringify({ result, state }, null, 2));
    else console.log(state.platforms[0].ok ? `\n✓ ${PLATFORMS[platform].name} 登录态已固定到磁盘` : `\n✗ ${PLATFORMS[platform].name} 仍未登录（${state.platforms[0].note}）`);
    process.exitCode = state.platforms[0].ok ? 0 : 3;
  } finally {
    release();
  }
}

async function selftest() {
  const script = path.join(SCRIPTS_DIR, 'publish-cdp.mjs');
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [script, 'selftest'], { stdio: 'inherit', env: { ...process.env, CN4_STATE: STATE_DIR } });
    child.on('exit', (value) => resolve(value ?? 1));
    child.on('error', () => resolve(1));
  });
  const state = await probeAll(PLATFORM_IDS, {});
  if (jsonMode) console.log(JSON.stringify({ selftest: code, login: state }, null, 2));
  else console.log(`\nCookie 快照 ${state.cookies?.count ?? '—'} 条 · 登录 ${state.ready}/${state.total}`);
  process.exitCode = code === 0 && state.ok ? 0 : 3;
}

function inspect() {
  const platform = opt('platform');
  if (!platform || !PLATFORMS[platform]) throw new Error('缺 --platform');
  const script = path.join(SCRIPTS_DIR, 'publish-cdp.mjs');
  execFileSync(process.execPath, [script, 'inspect', '--platform', platform], { stdio: 'inherit', env: { ...process.env, CN4_STATE: STATE_DIR } });
}

function scheduleCommand() {
  const action = opt('action') || argv[1] || 'status';
  if (action === 'install') {
    const result = schedule.install();
    if (jsonMode) console.log(JSON.stringify(result, null, 2));
    else {
      console.log('定时任务：');
      for (const job of result.jobs) console.log(`  ${job.loaded ? '✓' : '✗'} ${job.label} ${job.loaded ? '' : job.detail}`);
      console.log(`日志：${LOGS}`);
    }
    process.exitCode = result.jobs.every((job) => job.loaded) ? 0 : 1;
    return;
  }
  if (action === 'uninstall') {
    const result = schedule.uninstall();
    if (jsonMode) console.log(JSON.stringify(result, null, 2));
    else for (const job of result.jobs) console.log(`  ${job.removed ? '✓ 已卸载' : '✗ 未删除'} ${job.label}`);
    return;
  }
  const jobs = schedule.status();
  if (jsonMode) console.log(JSON.stringify(jobs, null, 2));
  else
    for (const job of jobs) {
      console.log(`${job.loaded ? '✓' : '·'} ${job.label}`);
      console.log(`    ${job.note}`);
      console.log(`    plist ${job.installed ? '在' : '缺'} · 启动 ${job.loaded ? '已加载' : '未加载'} · 日志 ${job.log}`);
    }
}

function help() {
  console.log(`cn4：四平台发布 / 登录态固定 / 定期抽检

用法：node cn4.mjs <命令> [参数]

  profile [status|new|legacy|use --path <p>]
                                      查看/切换登录 profile（默认复用旧 profile）
  browser status                      查看唯一浏览器 Google Chrome 路径
  version                             版本与路径
  doctor                              依赖、浏览器、登录态、定时任务自检
  status [--live] [--json]             一屏状态（默认读缓存登录态）
  login --platform <id>               扫码登录（唯一开窗的步骤）
  keepalive [--once] [--minutes 20] [--force] [--stop]
                                      登录态保鲜（每轮巡检 + Cookie 快照）
  manifest --pack <包> [--write] [--force]
                                      生成/校验 cn4.json 发布清单
  media --pack <包> [--force]         生成 9:16 / 3:4 / 16:9 画幅变体
  confirm --pack <包> [--ttl 24] [--revoke]
                                      人点头后写确认令牌
  publish --pack <包> [--platforms a,b] [--live --yes] [--force] [--no-verify]
                                      默认 dry-run；真发要 confirm + --live --yes
  verify --pack <包> [--platforms a,b] 后台核对（在不在、什么状态）
  spotcheck [--platforms a,b] [--days 7] [--limit 3] [--all] [--notify]
                                      定期抽检（登录/在架/状态/播放异常）
  report                              最近一次抽检摘要
  metrics [--platforms a,b] [--days 7] [--limit 20] [--json]
                                      后台列表指标时间序列（最新值 + 增量，只读）
  schedule install|status|uninstall   launchd 定时任务
  selftest                            Cookie 跨进程持久化自检 + 登录探测
  inspect --platform <id>             打印后台控件（平台改版时校准选择器）

平台 id：${PLATFORM_IDS.join(' / ')}
CN4_HOME：${CN4_HOME}
状态目录：${STATE_DIR}
技能目录：${SKILL_DIR}`);
}

// ── 入口 ──────────────────────────────────────────────────────────────────
try {
  switch (cmd) {
    case 'profile':
      profileCommand();
      break;
    case 'browser':
      await browserCommand();
      break;
    case 'version':
      versionCommand();
      break;
    case 'doctor':
      await doctor();
      break;
    case 'status':
    case 'state':
      await status();
      break;
    case 'keepalive':
      await keepalive();
      break;
    case 'login':
      await loginCommand();
      break;
    case 'manifest':
      manifest();
      break;
    case 'media':
      media();
      break;
    case 'confirm':
      confirm();
      break;
    case 'publish':
      await publish();
      break;
    case 'verify':
      await verifyCommand();
      break;
    case 'spotcheck':
      await spotcheckCommand();
      break;
    case 'report':
      reportCommand();
      break;
    case 'metrics':
      metricsCommand();
      break;
    case 'schedule':
      scheduleCommand();
      break;
    case 'selftest':
      await selftest();
      break;
    case 'inspect':
      inspect();
      break;
    case 'help':
    case '--help':
    case '-h':
      help();
      break;
    default:
      fail(`未知命令：${cmd}（cn4 help 看用法）`, 2);
  }
  process.exit(process.exitCode || 0);
} catch (error) {
  console.error(`✗ ${String(error.message || error)}`);
  logLine('cn4', `error ${cmd}: ${String(error.stack || error)}`);
  process.exit(2);
}
