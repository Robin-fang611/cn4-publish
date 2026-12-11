/**
 * CDP 底座：连上「常驻 Chrome」复用登录态，开一个临时标签页，读完就关。
 *
 * 设计约束（踩过的坑，别改回去）：
 *  · Chrome 136+ 不能在默认 profile 上开调试端口 → 必须用 CN4_PROFILE（默认 ~/.cn4/browser-profile）；
 *  · 调试 WebSocket 返回 ws://localhost，Node 里连不上 → 换成 127.0.0.1；
 *  · /json/new 只接受 PUT；
 *  · YouTube Studio 拦 HeadlessChrome UA → 必须先 setUserAgentOverride 再 navigate；
 *  · 常驻脚本和发布脚本共用同一个浏览器 → 同一时刻只允许一个抓取进程，用文件锁；
 *  · 只读：本模块只做 navigate + evaluate + screenshot，永远不点击会改变账号状态的按钮。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PROFILE, STATE_DIR } from './paths.mjs';

export const HOME = os.homedir();
const UA_MAJOR = 157;
export const REAL_UA =
  process.platform === 'win32'
    ? `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_MAJOR}.0.0.0 Safari/537.36`
    : process.platform === 'linux'
      ? `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_MAJOR}.0.0.0 Safari/537.36`
      : `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${UA_MAJOR}.0.0.0 Safari/537.36`;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const nowIso = () => new Date().toISOString();

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8');
}

/**
 * profile 里记的调试端口。⚠️ 这只是「上一次用过的端口号」，Chrome 关掉后文件仍留着，
 * 所以它 **不能** 用来判断浏览器是否可用（2026-11-17 的 fetch failed 就是这么来的）。
 * 要判断可用性用 livePort() / ensureChrome()。
 */
export function chromePort() {
  const port = parseInt(readText(path.join(PROFILE, 'DevToolsActivePort')).split('\n')[0], 10);
  return Number.isFinite(port) ? port : null;
}

// ── 按需浏览器 broker（2026-11-17 修：不再依赖「常驻 Chrome」） ──────────────
// 老设计：keepalive 一直养着一枚 Chrome，所有脚本直接读 DevToolsActivePort 去连。
// 问题是 keepalive 每轮收工会把 Chrome 关掉（还给用户），于是两轮之间端口是死的，
// 而端口文件还在 → 脚本读到死端口 → `fetch failed` 直接崩（metrics / audit / 发布全中）。
//
// 新设计：任何脚本要用浏览器都走 ensureChrome()——端口活就复用，死了自己拉起
// （无头 + 独立 profile，不抢用户的 Chrome），拉起来后把会话级 Cookie 写回去。
// keepalive 退化成「定时校验登录态 + 顺手收干净的浏览器」。

const WORK = STATE_DIR;
const USE_FILE = path.join(WORK, 'browser-use.json');
const BROKER_LOG = path.join(WORK, 'browser-broker.log');
const COOKIE_FILE = path.join(STATE_DIR, 'browser-cookies.json');
const VENDOR_LAUNCH = path.resolve(import.meta.dirname, '..', 'publish-cdp.mjs');

function brokerLog(line) {
  try {
    fs.mkdirSync(WORK, { recursive: true });
    fs.appendFileSync(BROKER_LOG, `[${nowIso()}] ${line}\n`);
  } catch {}
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** 这个端口上真的有浏览器在听吗（真问一次 /json/version，不信端口文件）。 */
export async function portAlive(port) {
  if (!port) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2500) });
    if (!response.ok) return false;
    const version = await response.json();
    return !!version.webSocketDebuggerUrl;
  } catch {
    return false;
  }
}

/** 当前真实可用的端口；没起返回 null。 */
export async function livePort() {
  const port = chromePort();
  return (await portAlive(port)) ? port : null;
}

/** 浏览器当前实例的信息（端口 + 是否无头）；没起返回 null。 */
export async function browserInfo() {
  const port = chromePort();
  if (!(await portAlive(port))) return null;
  try {
    const version = await (await fetch(`http://127.0.0.1:${port}/json/version`)).json();
    return { port, headless: /HeadlessChrome/i.test(version['User-Agent'] || ''), userAgent: version['User-Agent'] || '' };
  } catch {
    return null;
  }
}

/** 谁在用浏览器（活着的 pid 才算）。keepalive 靠它决定「能不能关」。 */
export function browserUses() {
  const store = readJson(USE_FILE) || {};
  const uses = Array.isArray(store.uses) ? store.uses : [];
  return uses.filter((use) => use && pidAlive(use.pid));
}

function writeUses(uses) {
  writeJson(USE_FILE, { uses, at: nowIso() });
}

function markUse(label) {
  const uses = browserUses().filter((use) => use.pid !== process.pid);
  uses.push({ pid: process.pid, label, at: nowIso() });
  writeUses(uses);
}

/** 释放占用（进程退出前调用；进程被强杀时靠 pidAlive 自动清理）。 */
export function releaseChrome() {
  try {
    writeUses(browserUses().filter((use) => use.pid !== process.pid));
  } catch {}
}

/** 最后有人用浏览器是什么时候（毫秒时间戳）；没有记录返回 null。 */
export function lastBrowserUseAt() {
  const store = readJson(USE_FILE) || {};
  const uses = Array.isArray(store.uses) ? store.uses : [];
  const times = uses.map((use) => Date.parse(use.at || 0)).filter(Number.isFinite);
  const at = Date.parse(store.at || 0);
  if (Number.isFinite(at)) times.push(at);
  return times.length ? Math.max(...times) : null;
}

async function launchHeadless() {
  brokerLog('冷启动：拉起无头 Chrome');
  try {
    execFileSync(process.execPath, [VENDOR_LAUNCH, 'launch', '--headless'], { stdio: 'ignore', timeout: 90000 });
  } catch (error) {
    brokerLog(`启动命令返回非零：${error.message}`);
  }
  for (let i = 0; i < 45; i += 1) {
    await sleep(500);
    if (await livePort()) return true;
  }
  brokerLog('拉起失败：45 次轮询都没等到调试端口');
  return false;
}

/**
 * 拿一个能用的浏览器端口。端口活就复用；死了就自己拉起（并回写会话级 Cookie）。
 * 返回 { port, started }。拉不起来抛错——调用方据此给「未测」而不是崩。
 */
export async function ensureChrome({ label = 'task', log = null } = {}) {
  let started = false;
  let port = await livePort();
  if (!port) {
    if (log) log('调试端口不通，按需拉起无头 Chrome…');
    started = await launchHeadless();
    port = started ? await livePort() : null;
    if (!port) throw new Error(`Chrome 拉不起来：检查 ${PROFILE} 是否被别的进程占用，或先安装 Google Chrome`);
    try {
      const saved = readJson(COOKIE_FILE);
      if (Array.isArray(saved) && saved.length) {
        const { restoreCookies } = await import('./browser-mode.mjs');
        const written = await restoreCookies(port, saved);
        brokerLog(`已回写 Cookie ${written}/${saved.length} 条`);
        if (log) log(`已回写 Cookie ${written}/${saved.length} 条`);
      }
    } catch (error) {
      brokerLog(`Cookie 回写失败（继续）：${error.message}`);
    }
  }
  markUse(label);
  return { port, started };
}

/** 关掉自动化 Chrome 前先存 Cookie（跨进程保登录态）。 */
export async function snapshotAndClose(port) {
  try {
    const { snapshotCookies, shutdownBrowser } = await import('./browser-mode.mjs');
    const cookies = await snapshotCookies(port);
    if (cookies.length) fs.writeFileSync(COOKIE_FILE, JSON.stringify(cookies), { mode: 0o600 });
    brokerLog(`关闭前存了 ${cookies.length} 条 Cookie`);
    await shutdownBrowser(port);
    return cookies.length;
  } catch (error) {
    brokerLog(`收工失败：${error.message}`);
    return 0;
  }
}

async function api(port, sub, options = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${sub}`, options);
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** 开一个临时标签页（about:blank，随后 navigate），返回 { id, close, page }。 */
export async function openTab(port) {
  let tab = null;
  try {
    tab = await api(port, '/json/new?about:blank', { method: 'PUT' });
  } catch {
    tab = await api(port, '/json/new?about:blank');
  }
  if (!tab || !tab.webSocketDebuggerUrl) throw new Error('打不开调试标签页（Chrome 未常驻？）');
  const ws = new WebSocket(String(tab.webSocketDebuggerUrl).replace('ws://localhost:', 'ws://127.0.0.1:'));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP 连接超时')), 10000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error('CDP 连接失败'));
    };
  });
  let seq = 0;
  const pending = new Map();
  const listeners = new Map();
  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    if (msg.id && pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
      return;
    }
    if (msg.method) {
      for (const fn of listeners.get(msg.method) || []) {
        try {
          fn(msg.params);
        } catch {}
      }
    }
  };
  const send = (method, params = {}, timeoutMs = 25000) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP ${method} 超时`));
      }, timeoutMs);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) reject(new Error(`CDP ${method}: ${msg.error.message}`));
        else resolve(msg.result);
      });
      ws.send(JSON.stringify({ id, method, params }));
    });

  const page = {
    send,
    /** 订阅 CDP 事件（例如 Page.fileChooserOpened）。 */
    on(method, handler) {
      const list = listeners.get(method) || [];
      list.push(handler);
      listeners.set(method, list);
      return () => listeners.set(method, (listeners.get(method) || []).filter((f) => f !== handler));
    },
    async eval(expression) {
      const result = await send('Runtime.evaluate', { expression, returnByValue: true }).catch(() => null);
      return result && result.result ? result.result.value : undefined;
    },
    async setUa() {
      // 2026-12-11 修：以前写死 Chrome 157，扫码登录的可见窗口却是真实版本（CfT 159），
      // 同一会话出现两套 UA。现在用浏览器自己的版本号，只去掉无头标记，和扫码时一致。
      const version = await send('Browser.getVersion').catch(() => null);
      const own = String(version?.userAgent || '').replace('HeadlessChrome', 'Chrome');
      await send('Emulation.setUserAgentOverride', {
        userAgent: /Chrome\/\d+/.test(own) ? own : REAL_UA,
        acceptLanguage: 'zh-CN,zh;q=0.9,en;q=0.8',
      }).catch(() => {});
    },
    async navigate(url, timeoutMs = 25000) {
      await send('Page.enable').catch(() => {});
      await send('Page.navigate', { url }, timeoutMs);
    },
    /** 等正文稳定：连续两次 innerText 长度不变且超过 minChars。 */
    async waitText({ minChars = 200, tries = 14, gapMs = 1800 } = {}) {
      let text = '';
      let last = -1;
      let stable = 0;
      for (let i = 0; i < tries; i += 1) {
        await sleep(i === 0 ? 2600 : gapMs);
        const value = await page.eval(
          "document.body ? document.body.innerText.replace(/\\u00a0/g,' ') : ''",
        );
        text = String(value == null ? '' : value);
        if (text.length === last && text.length >= minChars) stable += 1;
        else stable = 0;
        last = text.length;
        if (stable >= 1 && text.length >= minChars) break;
      }
      return text;
    },
    async html() {
      return page.eval('document.documentElement.outerHTML.length');
    },
    /**
     * 连 shadow DOM 一起读正文。视频号后台是 wujie 微前端，真内容在 <wujie-app> 的
     * shadow root 里，document.body.innerText 只有「视频号 · 助手」几个字（2026-11-17 实测）。
     */
    async deepText() {
      const value = await page.eval(`(() => {
        const out = [];
        const scan = (root) => {
          for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); }
          const t = root.body ? root.body.innerText : (root.textContent || '');
          if (t && t.trim()) out.push(t);
        };
        scan(document);
        return out.join('\\n');
      })()`);
      return String(value == null ? '' : value);
    },
    /** 轮询表达式，直到为真；超时抛「等待超时：<label>」。发布流程全靠它定步。 */
    async waitFor(expression, timeoutMs = 30000, label = expression) {
      const started = Date.now();
      while (Date.now() - started < timeoutMs) {
        try {
          if (await page.eval(expression)) return true;
        } catch {
          /* 页面正在跳转时 evaluate 会抛，忽略重试 */
        }
        await sleep(500);
      }
      throw new Error(`等待超时：${label}`);
    },
    /**
     * 往 input[type=file] 里塞文件。
     * 视频号的上传框是「隐藏的」input，骗不过 click，只能用 DOM.setFileInputFiles 直接注入；
     * 找不到 selector 时退回到「最后一个 file input」。
     */
    async setFiles(selector, files) {
      const doc = await send('DOM.getDocument', { depth: -1 });
      let nodeId = null;
      try {
        const found = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
        nodeId = found && found.nodeId ? found.nodeId : null;
      } catch {
        nodeId = null;
      }
      if (!nodeId) {
        const all = await send('DOM.querySelectorAll', { nodeId: doc.root.nodeId, selector: 'input[type=file]' }).catch(() => null);
        const ids = (all && all.nodeIds) || [];
        if (!ids.length) throw new Error(`没找到文件输入框：${selector}`);
        nodeId = ids[ids.length - 1];
      }
      await send('DOM.setFileInputFiles', { nodeId, files });
      return nodeId;
    },
    /** 按可见文字点击（深度遍历，含 shadow DOM）。 */
    async clickText(labels) {
      const list = Array.isArray(labels) ? labels : [labels];
      return page.eval(
        `(() => {
          const labels = ${JSON.stringify(list)};
          const deep = [];
          const scan = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); deep.push(el); } };
          scan(document.body);
          const hit = deep
            .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0 && labels.includes((e.innerText || '').trim()); })
            .sort((a, b) => (a.innerText || '').length - (b.innerText || '').length)[0];
          if (!hit) return false;
          hit.click();
          return true;
        })()`,
      ).catch(() => false);
    },
    async screenshot(file, opts = {}) {
      const format = String(file).toLowerCase().endsWith('.png') ? 'png' : 'jpeg';
      const base = format === 'png' ? { format } : { format, quality: 72 };
      const shot = await send('Page.captureScreenshot', { ...base, ...opts }).catch(() => null);
      if (!shot || !shot.data) return false;
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
      return true;
    },
  };

  return {
    id: tab.id,
    page,
    async close() {
      try {
        ws.close();
      } catch {}
      await api(port, `/json/close/${tab.id}`).catch(() => {});
    },
  };
}

/** 一次性打开某 URL 读正文并截图。 */
export async function readPage(url, { wait, minChars, screenshot, ua = true } = {}) {
  const { port } = await ensureChrome({ label: 'readPage' });
  const tab = await openTab(port);
  try {
    if (ua) await tab.page.setUa();
    await tab.page.navigate(url);
    const text = await tab.page.waitText({ minChars: minChars || 200, tries: wait || 14 });
    let shot = false;
    if (screenshot) shot = await tab.page.screenshot(screenshot);
    return { url, text, screenshot: shot ? screenshot : null, finalUrl: await tab.page.eval('location.href') };
  } finally {
    await tab.close();
    releaseChrome();
  }
}

/**
 * 文件锁：和常驻巡检 / 发布通道串行，避免两个进程抢同一个浏览器。
 * 返回 release()；拿不到锁时抛错。
 */
export function acquireLock(file, { staleMs = 10 * 60 * 1000, label = 'task' } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const payload = () => JSON.stringify({ pid: process.pid, at: nowIso(), label });
  for (let attempt = 0; attempt < 3; attempt += 1) {
    // O_EXCL 是唯一原子操作：谁先创建谁拿锁，别的进程只会拿到 EEXIST
    let fd = null;
    try {
      fd = fs.openSync(file, 'wx');
      fs.writeSync(fd, payload());
      fs.closeSync(fd);
      fd = null;
      return () => {
        // 只删自己的锁：被 stale 接管后，旧持有者退出不能删新持有者的锁
        const current = readJson(file);
        if (current && Number(current.pid) === process.pid) fs.rmSync(file, { force: true });
      };
    } catch (error) {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
      if (error.code !== 'EEXIST') throw error;
      const raw = readText(file).trim();
      let meta = null;
      try { meta = raw ? JSON.parse(raw) : null; } catch {}
      if (!raw) {
        // 文件刚被创建、内容还没写进来：2 秒内算忙，避免误删别人正在写的锁
        let age = 0;
        try { age = Date.now() - fs.statSync(file).mtimeMs; } catch {}
        if (age < 2000) throw new Error(`已有进程正在拿锁（${label}）`);
        fs.rmSync(file, { force: true });
        continue;
      }
      if (!meta || !meta.pid) {
        // 有内容但不是合法锁：崩溃留下的残骸，清掉重试
        fs.rmSync(file, { force: true });
        continue;
      }
      const age = Date.now() - Date.parse(meta.at || 0);
      let alive = false;
      try { process.kill(meta.pid, 0); alive = true; } catch {}
      if (alive && age < staleMs) throw new Error(`已有 ${meta.label || '进程'} 在跑（pid ${meta.pid}，${Math.round(age / 1000)}s 前）`);
      fs.rmSync(file, { force: true });
    }
  }
  throw new Error(`抢锁失败（${label}）：${file}`);

}
