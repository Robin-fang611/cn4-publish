/**
 * 浏览器「可视性」守卫：保证自动化用的这枚 Chrome 永远是无头的。
 *
 * 背景（2026-11-16）：有头 Chrome 只要还活着，后台每轮巡检开标签页就会在屏幕上
 * 挨个弹窗（一次七个平台 = 七个窗口），人没法用电脑。而 keepalive 原先只判断
 * 「Chrome 端口活着」，有头实例会被一直复用，于是弹窗每 20 分钟复现一次。
 *
 * 做法：
 *  · 用 CDP 的 UA（HeadlessChrome）判断当前实例是无头还是有头；
 *  · 发现是有头实例 → 先把全部 Cookie（含会话级）快照下来 → 关掉 → 以 --headless 重开
 *    → 把 Cookie 原样写回，登录态不丢，屏幕上不留任何窗口。
 *
 * 只动 CN4_PROFILE（默认 ~/.cn4/browser-profile）这一枚专用 Chrome，不碰用户日常 Chrome。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { chromePort, sleep } from './cdp.mjs';
import { PROFILE } from './paths.mjs';
import { killProcess, listProcesses } from './os.mjs';

const SKILL = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(SKILL, 'publish-cdp.mjs');

const quiet = () => {};

async function version(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** 连一个 CDP WebSocket，给出 send(method, params)。 */
async function withSocket(wsUrl, fn) {
  const ws = new WebSocket(String(wsUrl).replace('ws://localhost:', 'ws://127.0.0.1:'));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 10000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('CDP 连接失败')); };
  });
  let seq = 0;
  const pending = new Map();
  ws.onmessage = (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    const cb = pending.get(msg.id);
    if (cb) { pending.delete(msg.id); cb(msg); }
  };
  const send = (method, params = {}, timeoutMs = 20000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP ${method} 超时`)); }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`CDP ${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  try {
    return await fn(send);
  } finally {
    try { ws.close(); } catch {}
  }
}

/** 连浏览器级 CDP（Storage 域要用这个）。 */
async function withBrowser(port, fn) {
  const v = await version(port);
  if (!v?.webSocketDebuggerUrl) throw new Error('CDP 连不上');
  return withSocket(v.webSocketDebuggerUrl, fn);
}

/**
 * 连一个页面 target 的 CDP。
 * 2026-11-25 加：有头实例跑久后浏览器级 Storage.getCookies 会报
 * 「Browser context management is not supported」，整批快照失败会丢登录态，
 * 所以留一条页面级兜底（Network.getAllCookies 同样能拿到含会话级的 Cookie）。
 */
async function withPage(port, fn) {
  let list = [];
  try { list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json(); } catch {}
  let page = (list || []).find((t) => t?.type === 'page' && t.webSocketDebuggerUrl && !String(t.url || '').startsWith('chrome://'));
  if (!page) {
    try { page = await (await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, { method: 'PUT' })).json(); } catch {}
  }
  if (!page?.webSocketDebuggerUrl) throw new Error('没有可用的页面 target');
  return withSocket(page.webSocketDebuggerUrl, fn);
}

/** 当前实例状态：null = 没起；否则 { port, headless }。 */
export async function browserMode() {
  const port = chromePort();
  if (!port) return null;
  const v = await version(port);
  if (!v?.webSocketDebuggerUrl) return null;
  return { port, headless: /HeadlessChrome/i.test(v['User-Agent'] || '') };
}

/** 快照全部 Cookie（含会话级，重启后靠它恢复登录态）。 */
export async function snapshotCookies(port) {
  let result;
  try {
    result = await withBrowser(port, (send) => send('Storage.getCookies', {}));
  } catch (error) {
    // 浏览器级被拒（Chrome 158 的 "Browser context management is not supported"）→ 页面级兜底
    result = await withPage(port, async (send) => {
      await send('Network.enable', {}, 10000).catch(quiet);
      return send('Network.getAllCookies', {});
    });
  }
  return (result?.cookies || []).filter((c) => c?.name && c?.domain);
}

const COOKIE_FIELDS = ['name', 'value', 'domain', 'path', 'secure', 'httpOnly', 'sameSite', 'priority', 'sameParty', 'sourceScheme', 'sourcePort', 'partitionKey'];

/** 把快照写回（没有 expires 的按会话 Cookie 处理）。 */
export async function restoreCookies(port, cookies) {
  const params = cookies.map((c) => {
    const out = {};
    for (const key of COOKIE_FIELDS) if (c[key] !== undefined && c[key] !== null) out[key] = c[key];
    if (!c.session && typeof c.expires === 'number' && c.expires > 0) out.expires = c.expires;
    return out;
  });
  let written = 0;
  // 一次写太多会被 CDP 断掉，分批
  for (let i = 0; i < params.length; i += 100) {
    const chunk = params.slice(i, i + 100);
    let r;
    try {
      r = await withBrowser(port, (send) => send('Storage.setCookies', { cookies: chunk }));
    } catch {
      // 与 snapshotCookies 同样的兜底：浏览器级被拒时走页面级
      r = await withPage(port, (send) => send('Storage.setCookies', { cookies: chunk }));
    }
    written += chunk.length - (r?.errors?.length || 0);
    await sleep(150);
  }
  return written;
}

async function closeBrowser(port) {
  try {
    await withBrowser(port, async (send) => {
      await send('Browser.close', {}, 8000).catch(quiet);
    });
  } catch {}
  for (let i = 0; i < 25; i += 1) {
    await sleep(400);
    if (!(await version(port))) return true;
  }
  // 兜底：真的没退就按进程杀（只杀本 profile 的 Chrome 主进程）
  try {
    for (const row of listProcesses()) {
      if (!row.command.includes(`--user-data-dir=${PROFILE}`)) continue;
      if (!/(Google Chrome|chrome\.exe)/i.test(row.command)) continue;
      killProcess(row.pid);
    }
  } catch {}
  await sleep(3000);
  return !(await version(port));
}

function launchHeadless() {
  execFileSync(process.execPath, [SCRIPT, 'launch', '--headless'], { stdio: 'ignore', timeout: 90000 });
}

async function waitPort(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const port = chromePort();
    if (port) {
      const v = await version(port);
      if (v?.webSocketDebuggerUrl) return port;
    }
    await sleep(500);
  }
  return null;
}

/**
 * 确保自动化 Chrome 处于无头状态。返回 { mode, switched, cookies, port }。
 * mode: 'headless'（本来就是/已起） | 'migrated'（有头→无头） | 'down'（起不来）
 */
export async function ensureHeadless({ log = quiet } = {}) {
  const current = await browserMode();
  if (!current) {
    log('无头浏览器没在跑，启动…');
    launchHeadless();
    const port = await waitPort();
    return { mode: port ? 'headless' : 'down', switched: false, cookies: 0, port, started: true };
  }
  if (current.headless) return { mode: 'headless', switched: false, cookies: 0, port: current.port, started: false };

  log('检测到有头 Chrome（会弹窗的那个），切换为无头并保留登录态…');
  let cookies = [];
  try {
    cookies = await snapshotCookies(current.port);
    log(`已快照 ${cookies.length} 条 Cookie（其中会话级 ${cookies.filter((c) => c.session).length} 条）`);
  } catch (error) {
    log(`Cookie 快照失败（继续，但可能要重新登录）：${error.message}`);
  }
  await closeBrowser(current.port);
  try { fs.rmSync(path.join(PROFILE, 'DevToolsActivePort'), { force: true }); } catch {}
  launchHeadless();
  const port = await waitPort();
  if (!port) return { mode: 'down', switched: true, cookies: 0, port: null };
  let written = 0;
  if (cookies.length) {
    try {
      written = await restoreCookies(port, cookies);
      log(`Cookie 已写回 ${written}/${cookies.length} 条`);
    } catch (error) {
      log(`Cookie 写回失败：${error.message}`);
    }
  }
  return { mode: 'migrated', switched: true, cookies: written, port, started: true };
}

/** 关掉自动化 Chrome（存完 Cookie 后调用，把浏览器还给用户）。 */
export async function shutdownBrowser(port) {
  if (!port) return false;
  try {
    await closeBrowser(port);
    return true;
  } catch {
    return false;
  }
}

if (process.argv[1] && process.argv[1].endsWith('browser-mode.mjs')) {
  const result = await ensureHeadless({ log: (...a) => console.log(...a) });
  console.log(JSON.stringify(result));
}
