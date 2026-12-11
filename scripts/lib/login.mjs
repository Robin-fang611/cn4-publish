/**
 * 登录态固定：专用 profile + 无头守卫 + Cookie 快照 + 保鲜巡检。
 *
 * 这套 Chrome 只干一件事：保持四个平台的创作后台登录态。
 *   · profile 固定 CN4_PROFILE（默认 ~/.cn4/browser-profile），不碰日常 Chrome；
 *   · 永远无头（有头实例会被自动迁移回无头并写回 Cookie）；
 *   · Cookie 快照落盘、轮转 3 份、防「异常收缩」覆盖；
 *   · 每轮巡检打开四个后台各判一次登录，判定要「页面有内容 + 连判两次一致」。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ensureChrome, openTab, sleep, releaseChrome, browserInfo, browserUses } from './cdp.mjs';
import { browserMode, snapshotCookies, ensureHeadless, shutdownBrowser } from './browser-mode.mjs';
import { findChrome } from './paths.mjs';
import { idleSeconds } from './os.mjs';
import {
  COOKIE_FILE,
  LOGIN_STATE,
  PLATFORM_IDS,
  PLATFORMS,
  PROFILE,
  STATE_DIR,
  ensureState,
  logLine,
  nowIso,
  readJson,
  writeJson,
} from './paths.mjs';

/**
 * 登录判定：等页面「真的长出内容」，再要求同一个判定连出两次。
 * 视频号是微前端、抖音/小红书会前端跳域，一次判定会骗人（2026-11-18 的教训）。
 *
 * 2026-12-11 修：抖音创作者中心先渲染营销页（正文里就带「作品管理」「发布作品」），
 * 第 6 秒才盖出扫码登录弹窗。3 秒时判「已登录」会连判两次为真，于是假阳性。
 * 现在先等页面稳定（正文长度连续两次不变），且判真后再隔 2 秒复核一次，
 * 复核翻假就从头再等。minMs 给单个平台额外的静置时间。
 */
export async function loginProbe(page, expression, waitMs = 25000, { sleepImpl = sleep, now = Date.now, minMs = 2500, reconfirmMs = 2000 } = {}) {
  const started = now();
  const deadline = started + waitMs;
  let previous = null;
  let verdict = null;
  let streak = 0;
  let lastHref = '';
  let lastLen = 0;
  let ready = false;
  let stableLen = -1;
  let lenStreak = 0;
  while (now() < deadline) {
    const raw = await page
      .eval("JSON.stringify({h:location.href,r:document.readyState,len:(document.body?document.body.innerText:'').length,kids:(document.body?document.body.children.length:0)})")
      .catch(() => '');
    let snap = null;
    try {
      snap = JSON.parse(raw);
    } catch {}
    if (snap) {
      lastHref = String(snap.h || lastHref);
      lastLen = Number(snap.len) || 0;
      ready = snap.r === 'complete' && lastHref !== 'about:blank' && lastLen >= 60 && (snap.kids || 0) >= 2;
      if (lastLen === stableLen) lenStreak += 1;
      else lenStreak = 0;
      stableLen = lastLen;
    }
    const settled = ready && lenStreak >= 1 && now() - started >= minMs;
    if (!settled) {
      previous = null;
      verdict = null;
      streak = 0;
      await sleepImpl(700);
      continue;
    }
    const ok = !!(await page.eval(expression).catch(() => false));
    if (ok && streak >= 1) {
      // 判真后隔一会儿再看一次：登录墙往往晚于营销页出现
      await sleepImpl(reconfirmMs);
      const again = !!(await page.eval(expression).catch(() => false));
      if (!again) {
        previous = null;
        verdict = false;
        streak = 0;
        await sleepImpl(700);
        continue;
      }
      return { ok: true, href: lastHref, len: lastLen, ready: true, stable: true };
    }
    if (previous !== null && ok === previous) streak += 1;
    else streak = 1;
    previous = ok;
    verdict = ok;
    if (streak >= 2) return { ok, href: lastHref, len: lastLen, ready: true, stable: true };
    await sleepImpl(800);
  }
  return { ok: verdict === true, href: lastHref, len: lastLen, ready, stable: false };
}

export async function probeLogin(platform, { log = () => {} } = {}) {
  const cfg = PLATFORMS[platform];
  if (!cfg) return { platform, ok: false, note: `未知平台 ${platform}` };
  const { port } = await ensureChrome({ label: `login:${platform}`, log });
  const tab = await openTab(port);
  try {
    await tab.page.setUa();
    await tab.page.send('Page.bringToFront').catch(() => {});
    // 首次冷启动/弱网时 Page.navigate 可能超过 25s；超时也继续判，页面往往已经在了
    await tab.page.navigate(cfg.home, 45000).catch(() => {});
    const probe = await loginProbe(tab.page, cfg.loggedIn, cfg.waitMs || 25000, { minMs: cfg.probeMinMs ?? 2500 });
    const title = await tab.page.eval('document.title').catch(() => '');
    // 页面没渲染出来（正文 0 字）时判不了登录，不能报「未登录」：
    // 12-11 实测长时间运行的浏览器里抖音 JS 会卡在下载中，重启浏览器后 1.8 秒就正常。
    const note = probe.ok
      ? `已登录 · ${String(title || '').slice(0, 20)}`
      : probe.ready
        ? `未登录 · ${String(title || '').slice(0, 20)}`
        : `页面没加载出来（正文 ${probe.len} 字），判不了登录 · ${String(title || '').slice(0, 20)}`;
    return { platform, ok: probe.ok, ready: probe.ready, href: probe.href, note, stable: probe.stable };
  } catch (error) {
    return { platform, ok: false, note: `探测失败：${String(error.message || error).slice(0, 60)}` };
  } finally {
    await tab.close();
    releaseChrome();
  }
}

/** Cookie 快照：收缩防呆 + 3 份轮转 + 原子写。 */
export async function saveCookieSnapshot(port, { snapshot = snapshotCookies } = {}) {
  const cookies = await snapshot(port);
  fs.mkdirSync(path.dirname(COOKIE_FILE), { recursive: true });
  if (!cookies.length) return { ok: false, count: 0, reason: '没读到 Cookie' };
  const old = readJson(COOKIE_FILE, []) || [];
  if (Array.isArray(old) && old.length >= 50 && cookies.length < old.length * 0.6) {
    fs.writeFileSync(`${COOKIE_FILE}.new`, JSON.stringify(cookies), { mode: 0o600 });
    return { ok: false, count: cookies.length, previous: old.length, reason: '快照异常收缩，已保留旧快照' };
  }
  if (Array.isArray(old) && old.length) {
    for (let index = 3; index >= 1; index -= 1) {
      const from = index === 1 ? COOKIE_FILE : `${COOKIE_FILE}.bak.${index - 1}`;
      const to = `${COOKIE_FILE}.bak.${index}`;
      if (fs.existsSync(from)) fs.copyFileSync(from, to);
    }
  }
  const tmp = `${COOKIE_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(cookies), { mode: 0o600 });
  fs.renameSync(tmp, COOKIE_FILE);
  return { ok: true, count: cookies.length, previous: Array.isArray(old) ? old.length : 0 };
}

export async function probeAll(platforms = PLATFORM_IDS, { log = () => {}, snapshot = true, restartOnStall = true } = {}) {
  ensureState();
  let mode;
  try {
    mode = await ensureHeadless({ log });
  } catch (error) {
    const state = {
      checkedAt: nowIso(),
      ok: false,
      ready: 0,
      total: platforms.length,
      platforms: platforms.map((id) => ({ id, name: PLATFORMS[id]?.name || id, ok: false, note: '浏览器未就绪' })),
      error: String(error.message || error).slice(0, 240),
      source: 'cn4',
    };
    writeJson(LOGIN_STATE, state);
    logLine('login', `浏览器未就绪：${state.error}`);
    return state;
  }
  const results = [];
  for (const platform of platforms) {
    let row = await probeLogin(platform, { log });
    // 页面没渲染出来时判不了登录。12-11 实测：浏览器跑久了抖音的 JS 会一直卡在下载中，
    // 重启浏览器后 1.8 秒就正常。没有别的进程在用浏览器时，存好 Cookie、重启、再测一次。
    if (!row.ok && row.ready === false && restartOnStall) {
      const others = browserUses().filter((use) => use.pid !== process.pid);
      // 结果写进 note：keepalive 跑在 --quiet 下，log 看不到，巡检状态里要能看出重没重测。
      if (others.length) {
        const who = others.map((use) => use.label).join('、');
        log(`${PLATFORMS[platform]?.name || platform} 页面没加载出来；浏览器正被 ${who} 使用，不重启`);
        row = { ...row, note: `${row.note}（浏览器正被 ${who} 使用，没重启重测）` };
      } else {
        log(`${PLATFORMS[platform]?.name || platform} 页面没加载出来，重启浏览器再测一次…`);
        const info = await browserInfo();
        if (info?.port) {
          await saveCookieSnapshot(info.port).catch(() => {});
          await shutdownBrowser(info.port);
        }
        row = await probeLogin(platform, { log });
        row = { ...row, note: `${row.note}（页面卡住过，已重启浏览器重测）` };
      }
    }
    results.push(row);
    log(`${row.ok ? '✅' : '⬜'} ${PLATFORMS[platform]?.name || platform} ${row.note}`);
  }
  let cookies = null;
  const live = await browserInfo();
  if (snapshot && live?.port) {
    try {
      cookies = await saveCookieSnapshot(live.port);
    } catch (error) {
      cookies = { ok: false, reason: String(error.message || error).slice(0, 120) };
    }
  }
  const state = {
    checkedAt: nowIso(),
    ok: results.every((row) => row.ok),
    ready: results.filter((row) => row.ok).length,
    total: results.length,
    platforms: results.map((row) => ({
      id: row.platform,
      name: PLATFORMS[row.platform]?.name || row.platform,
      ok: row.ok,
      ready: row.ready ?? null,
      note: row.note,
      stable: row.stable ?? null,
    })),
    cookies,
    browser: mode,
    source: 'cn4',
  };
  writeJson(LOGIN_STATE, state);
  // 登录失效也要留审计，不然「巡检说没问题」没法追责
  const misses = state.platforms.filter((row) => !row.ok).map((row) => `${row.id}：${row.note}`);
  logLine('login', `${state.ready}/${state.total} 已登录 · cookies=${cookies?.count ?? '—'}${misses.length ? ` · ${misses.join('；')}` : ''}`);
  return state;
}

export function cachedLoginState(maxAgeMinutes = 60) {
  const state = readJson(LOGIN_STATE, null);
  if (!state) return null;
  const age = (Date.now() - Date.parse(state.checkedAt || 0)) / 60000;
  if (!Number.isFinite(age) || age > maxAgeMinutes) return null;
  return state;
}

export function platformLoggedIn(state, platform) {
  return !!(state && state.platforms && state.platforms.find((row) => row.id === platform && row.ok));
}

/** 扫码登录：唯一允许开窗的路径。跑完（成功/超时）自动关窗。 */
export async function loginInteractive(platform, { waitSec = 300, log = () => {} } = {}) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`未知平台：${platform}`);
  if (!findChrome()) throw new Error('找不到唯一浏览器 Google Chrome：先安装 Chrome，或用 CN4_CHROME 指定');
  const script = path.join(path.resolve(import.meta.dirname, '..'), 'publish-cdp.mjs');
  log(`打开 ${cfg.name} 登录页，请在 ${waitSec} 秒内完成扫码/验证；成功后窗口自动关闭。`);
  const code = await new Promise((resolve) => {
    const child = spawn(process.execPath, [script, 'login', '--platform', platform, '--wait', String(waitSec)], {
      stdio: 'inherit',
      env: { ...process.env, CN4_STATE: STATE_DIR },
    });
    child.on('exit', (value) => resolve(value ?? 1));
    child.on('error', () => resolve(1));
  });
  return { platform, code, ok: code === 0 };
}

export { idleSeconds };

export async function browserStatus() {
  const info = await browserInfo();
  const mode = await browserMode();
  return {
    profile: PROFILE,
    profileExists: fs.existsSync(PROFILE),
    running: !!info,
    port: info?.port || null,
    headless: info ? /HeadlessChrome/i.test(info.userAgent || '') : null,
    mode,
    cookieSnapshot: (readJson(COOKIE_FILE, []) || []).length,
    host: os.hostname(),
  };
}
