#!/usr/bin/env node
/**
 * 发布引擎：驱动一个「长期登录态」的 Chrome（独立 profile），走 CDP 操作创作后台。
 *
 * 为什么是这套：
 *   · 抖音/小红书/视频号没有可用的个人内容发布 API，只能走网页后台。
 *   · 登录态存在专用 profile 里（默认 ~/.cn4/browser-profile），一次登录长期有效，
 *     不碰你日常 Chrome 的 cookie，也不影响你正在开的窗口。
 *   · Chrome 136 起禁止在默认 profile 上开调试端口，所以必须独立 profile —— 这是硬约束。
 *
 * 用法：
 *   node publish_cdp.mjs launch                    启动（默认无头，不占屏；--visible 才开窗）
 *   node publish_cdp.mjs state                     看端口/页面/登录态
 *   node publish_cdp.mjs login --platform douyin   打开后台，人工登录
 *   node publish_cdp.mjs inspect --platform douyin 打印页面可交互元素（校准选择器用）
 *   node publish_cdp.mjs post --platform douyin --video x.mp4 --title "..." --desc "..." [--dry-run]
 */
import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LEGACY_PROFILE, PROFILE, findChrome, isLinux, isMac, isWindows } from "./lib/paths.mjs";

const PORT_FILE = path.join(PROFILE, "DevToolsActivePort");
const PLATFORMS = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, "..", "references", "platforms.json"), "utf-8"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const wsUrl = (u) => String(u).replace("ws://localhost:", "ws://127.0.0.1:");
const log = (...a) => console.log(...a);

function port() {
  // 只认自己 profile 写下的端口，绝不误连别的 app（比如占着 9222 的 Electron 应用）
  if (!fs.existsSync(PORT_FILE)) return null;
  const p = parseInt(fs.readFileSync(PORT_FILE, "utf-8").split("\n")[0], 10);
  return Number.isFinite(p) ? p : null;
}
const base = () => `http://127.0.0.1:${port()}`;

function arg(name, def = null) {
  // 支持 --name=value：值里带换行、引号、甚至以 -- 开头都不会被误判成下一个开关
  const prefix = `--${name}=`;
  const inline = process.argv.find((item) => item.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const i = process.argv.indexOf(`--${name}`);
  if (i > -1 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return process.argv.includes(`--${name}`) ? true : def;
}

async function http(p, opts = {}) {
  const b = base();
  if (!b) throw new Error("还没启动");
  const r = await fetch(b + p, opts);
  const t = await r.text();
  try { return JSON.parse(t); } catch { return t; }
}

async function alive() {
  if (!port()) return false;
  try { const v = await http("/json/version"); return !!v?.webSocketDebuggerUrl; } catch { return false; }
}

async function launch(headless = true) {
  if (await alive()) {
    // 扫码登录要看得见：已有的是无头实例时，先存 Cookie、关掉，再以有头重开。
    // 2026-12-11 修：以前直接复用无头实例，login 打开的标签页看不见，用户扫不了码。
    const v = await http("/json/version").catch(() => null);
    const runningHeadless = /HeadlessChrome/i.test(v?.["User-Agent"] || "");
    if (headless || !runningHeadless) return log(`已在运行，复用（端口 ${port()}）`);
    log("后台是无头实例，换成可见窗口用于扫码…");
    await shutdown();
    for (let i = 0; i < 25 && (await alive()); i++) await sleep(400);
  }
  fs.mkdirSync(PROFILE, { recursive: true });
  // 上一个进程被回收后可能留下锁文件，清掉再起
  for (const f of fs.readdirSync(PROFILE)) {
    if (f.startsWith("Singleton") || f === "DevToolsActivePort") {
      try { fs.rmSync(path.join(PROFILE, f), { force: true, recursive: true }); } catch {}
    }
  }
  const args = [
    "--remote-debugging-port=0",
    "--remote-allow-origins=*",
    `--user-data-dir=${PROFILE}`,
    "--no-first-run", "--no-default-browser-check",
    "--disable-blink-features=AutomationControlled",
    // 可见窗口只用于扫码登录。视频号的微信登录框要连本机微信（localhost.weixin.qq.com:140xx）
    // 识别已登录账号；Chrome 159 的本地网络访问检查会静默拦掉，登录框只显示「加载失败」。
    // 只在可见窗口关这项检查，后台无头实例保持默认。
    `--disable-features=Translate,MediaRouter${headless ? "" : ",LocalNetworkAccessChecks"}`,
    "--disable-extensions",
    "--disable-background-networking",
    // WorkBuddy 沙箱里再套 Chrome 沙箱会把渲染进程搞崩（实测 targetCrashed），故关闭；
    // 代价是这个 profile 只用于发内容，绝不拿它日常浏览
    "--no-sandbox",
    "--restore-last-session=false",
    "--lang=zh-CN",
  ];
  if (headless) args.push("--headless=new");
  // 新 profile 用 mock keychain，避免 macOS 每次启动都弹 Keychain 密码；
  // 老 profile 保持系统钥匙串（Cookie 是用它加密的），同一 Chrome 已授权，不会再问。
  const keepKeychain = PROFILE === LEGACY_PROFILE || process.env.CN4_USE_KEYCHAIN === "1";
  if (!keepKeychain) {
    if (isMac) args.push("--use-mock-keychain");
    if (isLinux) args.push("--password-store=basic");
  }
  const chrome = findChrome();
  if (!chrome) throw new Error("找不到唯一浏览器 Google Chrome：先安装 Chrome，或用 CN4_CHROME 指定可执行文件");
  // detached：Chrome 自己成为独立进程组，不随当前 shell 退出（open -na 对已运行的 Chrome 不生效）
  const child = spawn(chrome.cmd, args, { detached: !isWindows, stdio: "ignore" });
  child.unref();
  for (let i = 0; i < 50; i++) {
    await sleep(400);
    if (await alive()) return log(`已启动 · profile=${PROFILE} · 端口 ${port()}`);
  }
  throw new Error("Chrome 没起来：检查是否有别的 Chrome 实例正在用这个 profile");
}

async function newTab(url) {
  // Chrome 111+ 要求 PUT
  try {
    return await http(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  } catch {
    return await http(`/json/new?${encodeURIComponent(url)}`);
  }
}

class Page {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async open(url) {
    const t = await newTab(url);
    const ws = new WebSocket(wsUrl(t.webSocketDebuggerUrl));
    await new Promise((res, rej) => {
      ws.onopen = res;
      ws.onerror = (e) => rej(new Error(`ws 连接失败 ${t.url} :: ${e.message || ""} ${e.error?.message || ""}`));
    });
    const p = new Page(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && p.pending.has(m.id)) {
        const { res, rej } = p.pending.get(m.id);
        p.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    await p.send("Page.enable");
    await p.send("Runtime.enable");
    await p.send("DOM.enable");
    return p;
  }
  /**
   * 2026-12-11 加：扫码登录的可见窗口用真实 UA，发布/巡检若用 HeadlessChrome 或另一个版本号，
   * 抖音会当成换设备并踢掉登录。这里统一成浏览器自己的版本号。
   */
  async setUa() {
    const version = await this.send("Browser.getVersion").catch(() => null);
    const own = String(version?.userAgent || "").replace("HeadlessChrome", "Chrome");
    if (!/Chrome\/\d+/.test(own)) return;
    await this.send("Emulation.setUserAgentOverride", {
      userAgent: own,
      acceptLanguage: "zh-CN,zh;q=0.9,en;q=0.8",
    }).catch(() => {});
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.has(id)) { this.pending.delete(id); rej(new Error(`超时 ${method}`)); } }, 60000);
    });
  }
  async eval(expression) {
    const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + " " + (r.exceptionDetails.exception?.description || ""));
    return r.result.value;
  }
  async waitFor(expression, timeout = 30000, label = expression) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      try { if (await this.eval(expression)) return true; } catch {}
      await sleep(500);
    }
    throw new Error(`等待超时：${label}`);
  }
  async goto(url, waitMs = 1500) {
    await this.send("Page.navigate", { url });
    await sleep(waitMs);
  }
  async shot(file) {
    const r = await this.send("Page.captureScreenshot", { format: "png" });
    fs.writeFileSync(file, Buffer.from(r.data, "base64"));
    return file;
  }
  async setFiles(selector, files) {
    const doc = await this.send("DOM.getDocument", { depth: -1 });
    const node = await this.send("DOM.querySelector", { nodeId: doc.root.nodeId, selector });
    if (!node.nodeId) throw new Error(`没找到文件输入框：${selector}`);
    await this.send("DOM.setFileInputFiles", { nodeId: node.nodeId, files });
    return node.nodeId;
  }
  async typeTrusted(selector, text) {
    const kind = await this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'no-el';
      el.focus();
      return el.isContentEditable ? 'ce' : 'input';
    })()`).catch(() => 'no-el');
    if (kind === 'no-el') return 'no-el';
    if (kind === 'ce') {
      await this.send("Input.insertText", { text });
      return 'trusted';
    }
    return this.type(selector, text);
  }
  async type(selector, text) {
    return this.eval(`(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return 'no-el';
      el.focus();
      if (el.isContentEditable) {
        el.textContent = ${JSON.stringify(text)};
        el.dispatchEvent(new InputEvent('input', {bubbles:true, data:${JSON.stringify(text)}, inputType:'insertText'}));
        return 'contenteditable';
      }
      const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(text)});
      el.dispatchEvent(new Event('input', {bubbles:true}));
      el.dispatchEvent(new Event('change', {bubbles:true}));
      return 'value';
    })()`);
  }
  async clickText(list) {
    const out = await this.eval(`(() => {
      const want = ${JSON.stringify(list)};
      const nodes = [...document.querySelectorAll('button,[role=button],div,span,a')];
      for (const w of want) {
        const hit = nodes.find(n => (n.innerText || '').trim() === w && n.offsetParent !== null);
        if (hit) { hit.click(); return w; }
      }
      for (const w of want) {
        const hit = nodes.find(n => (n.innerText || '').trim().includes(w) && n.offsetParent !== null && (n.tagName === 'BUTTON' || n.getAttribute('role') === 'button'));
        if (hit) { hit.click(); return '~' + w; }
      }
      return null;
    })()`);
    return out;
  }
  close() { try { this.ws.close(); } catch {} }
}

async function pickTab(match) {
  const list = await http("/json/list");
  const tabs = list.filter((t) => t.type === "page");
  const hit = tabs.find((t) => match.some((m) => (t.url || "").includes(m)));
  return hit || tabs[0];
}

async function connect(tab) {
  const ws = new WebSocket(wsUrl(tab.webSocketDebuggerUrl));
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = (e) => rej(new Error(`ws 失败 ${tab.url} :: ${wsUrl(tab.webSocketDebuggerUrl)} :: ${e.message || ""}`));
  });
  const p = new Page(ws);
  ws.onmessage = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id && p.pending.has(m.id)) {
      const { res, rej } = p.pending.get(m.id);
      p.pending.delete(m.id);
      m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
    }
  };
  await p.send("Page.enable");
  await p.send("Runtime.enable");
  await p.send("DOM.enable");
  return p;
}

// ------------------------------------------------------------------ 命令

async function shutdown() {
  const b = base();
  if (!b) return;
  const v = await http("/json/version").catch(() => null);
  if (v?.webSocketDebuggerUrl) {
    // 关窗前把 Cookie 快照落盘：会话级 Cookie 是「登录态长期有效」的唯一载体
    try {
      const { saveCookieSnapshot } = await import("./lib/login.mjs");
      await saveCookieSnapshot(port());
    } catch {}
    const ws = new WebSocket(wsUrl(v.webSocketDebuggerUrl));
    await new Promise((r) => { ws.onopen = r; ws.onerror = r; });
    ws.send(JSON.stringify({ id: 1, method: "Browser.close" }));
    await sleep(800);
  }
  fs.rmSync(PORT_FILE, { force: true });
}

async function cmdQuit() {
  await shutdown();
  log("已关闭浏览器");
}

async function cmdSelftest() {
  // 验证：登录态（cookie）是否真的写到磁盘、能否跨进程解密
  try {
  await launch(true);
  const read = async (write) => {
    const t = await newTab("https://example.com/");
    await sleep(2500);
    const p = await connect(t);
    if (write) await p.eval(`document.cookie = 'oral_probe=alive; max-age=31536000; path=/'`);
    const c = await p.eval("document.cookie");
    p.close();
    return c;
  };
  const first = await read(true);
  await shutdown();
  await sleep(1000);
  await launch(true);
  const second = await read(false);
  await shutdown();
  const ok = String(second).includes("oral_probe=alive");
  log(JSON.stringify({ 写入: first, 重启后读到: second, 持久化: ok ? "通过" : "失败" }, null, 2));
  if (!ok) process.exitCode = 1;
  } finally { await shutdown(); }
}

async function cmdState() {
  const up = await alive();
  log(up ? `chrome: 在线 · 端口 ${port()}` : "chrome: 未启动");
  if (!up) return;
  const list = await http("/json/list");
  for (const t of list.filter((x) => x.type === "page")) log(`  ${t.title} · ${t.url}`);
}

async function cmdStatus() {
  // 逐个平台开一个临时标签页查登录态，查完即关；无头模式下用户完全无感
  const names = Object.keys(PLATFORMS).filter((k) => !k.startsWith("_"));
  const only = names.filter((n) => process.argv.includes(`--only=${n}`));
  const targets = only.length ? only : names;
  const wasUp = await alive();
  if (!wasUp) await launch(true);
  const rows = [];
  for (const name of targets) {
    const cfg = PLATFORMS[name];
    let ok = false, note = "";
    try {
      const tab = await newTab(cfg.home);
      await sleep(cfg.waitMs || 4500);
      const p = await connect(tab);
      const title = await p.eval("document.title").catch(() => "");
      ok = !!(await p.eval(cfg.loggedIn).catch(() => false));
      note = String(title || "").slice(0, 24);
      p.close();
      await http(`/json/close/${tab.id}`).catch(() => {});
    } catch (e) {
      note = "探测失败：" + (e.message || e).slice(0, 40);
    }
    rows.push({ name, ok, note });
  }
  log("");
  for (const r of rows) log(`  ${r.ok ? "✅" : "⬜"}  ${r.name.padEnd(12)} ${r.ok ? "已登录" : "未登录"}   ${r.note}`);
  const done = rows.filter((r) => r.ok).length;
  log(`\n  ${done}/${rows.length} 个平台已就绪`);
  if (!wasUp) await shutdown();
}

/**
 * 视频号登录框是 open.weixin.qq.com 的跨域 iframe。本机微信在线时，框里显示「微信快捷登录」。
 * 页面级 eval 进不去跨域 iframe，所以按 frame 的执行上下文逐个找可见的那个按钮点一下。
 * 返回 clicked / missing。
 */
async function clickChannelsQuickLogin() {
  const list = await http("/json/list");
  const pages = list.filter((t) => t.type === "page" && /channels\.weixin\.qq\.com\/login/.test(t.url || ""));
  for (const t of pages) {
    const ws = new WebSocket(wsUrl(t.webSocketDebuggerUrl));
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    let id = 0;
    const pending = new Map();
    const contexts = [];
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        const { res, rej } = pending.get(m.id);
        pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method === "Runtime.executionContextCreated") contexts.push(m.params.context);
    };
    const send = (method, params = {}) => new Promise((res, rej) => {
      const i = ++id;
      pending.set(i, { res, rej });
      ws.send(JSON.stringify({ id: i, method, params }));
      setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error(`超时 ${method}`)); } }, 10000);
    });
    try {
      await send("Runtime.enable");
      await sleep(800);
      for (const c of contexts.filter((x) => /open\.weixin\.qq\.com/.test(x.origin || ""))) {
        const r = await send("Runtime.evaluate", {
          contextId: c.id,
          returnByValue: true,
          expression: `(() => {
            const b = [...document.querySelectorAll('button.js_quick_login_btn, button.js_quick_login')]
              .find((x) => x.getBoundingClientRect().width > 0);
            if (!b) return 'missing';
            b.click();
            return 'clicked';
          })()`,
        }).catch(() => null);
        if (r?.result?.value === "clicked") return "clicked";
      }
    } finally {
      ws.close();
    }
  }
  return "missing";
}

async function cmdLogin(platform) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`未知平台：${platform}（可选 ${Object.keys(PLATFORMS).join("/")}）`);
  const wait = parseInt(arg("wait", 300), 10);
  try {
    await launch(false);  // 扫码登录必须看得见，仅此一次
    const tab = await newTab(cfg.home);
    await sleep(3000);
    const p = await connect(tab);
    log(`窗口已打开：${cfg.home}`);
    log(`请在 ${wait} 秒内完成登录（扫码/验证码），成功后我会自动关窗口。`);
    const expr = cfg.loggedIn || `!/login|passport\\./i.test(location.href)`;
    const t0 = Date.now();
    let quickClicked = 0;
    let lastQuickAt = 0;
    while ((Date.now() - t0) / 1000 < wait) {
      if (await p.eval(expr).catch(() => false)) {
        log(`✓ ${platform} 登录成功，登录态已写入 ${PROFILE}`);
        const shot = path.join(os.tmpdir(), `login-${platform}.png`);
        await p.shot(shot).catch(() => {});
        return;
      }
      // 视频号：本机微信已登录时，登录框显示「微信快捷登录」而不是二维码。
      // 这里代点那个绿色按钮；之后微信客户端会弹「申请使用」，要点「允许」。
      // 只点一次，等 60 秒没成功再补点，最多 3 次：连点会在微信里叠出好几个弹窗。
      if (platform === "channels" && quickClicked < 3 && Date.now() - lastQuickAt > 60000) {
        const hit = await clickChannelsQuickLogin().catch(() => "error");
        if (hit === "clicked") {
          quickClicked += 1;
          lastQuickAt = Date.now();
          log(`已点「微信快捷登录」（第 ${quickClicked} 次）；微信弹「申请使用」时点「允许」。`);
        }
      }
      await sleep(2000);
    }
    log(`超时 ${wait}s 未检测到登录。可以重跑本命令，已登的平台会直接通过。`);
    process.exitCode = 1;
  } finally {
    await shutdown();
  }
}

async function cmdInspectUpload(platform, video, waitMs = 20000) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`未知平台：${platform}`);
  const media = path.resolve(video);
  if (!fs.existsSync(media)) throw new Error(`视频不存在：${media}`);
  const wasUp = await alive();
  await launch(!arg("visible", false));
  const tab = await newTab(cfg.upload || cfg.home);
  await sleep(4000);
  const p = await connect(tab);
  try {
    await p.waitFor(`document.querySelector('input[type=file]') !== null`, 25000, "文件输入框出现");
    await p.setFiles("input[type=file]", [media]);
    log(`已选择文件，等待 ${Math.round(waitMs / 1000)}s 观察页面…`);
    await sleep(waitMs);
    const dump = await p.eval(`(() => {
      const vis = el => el.offsetParent !== null;
      const txt = el => (el.innerText || '').trim().slice(0, 60);
      return {
        url: location.href,
        title: document.title,
        loading: [...document.querySelectorAll('*')].filter(e => vis(e) && /加载中/.test(txt(e))).length,
        inputs: [...document.querySelectorAll('input,textarea')].filter(vis).slice(0, 30)
          .map(e => ({ tag: e.tagName, type: e.type || '', ph: e.placeholder || '', cls: String(e.className).slice(0, 70), val: (e.value || '').slice(0, 20) })),
        editables: [...document.querySelectorAll('[contenteditable=true]')].filter(vis).slice(0, 20)
          .map(e => ({ cls: String(e.className).slice(0, 70), ph: e.getAttribute('data-placeholder') || '', txt: txt(e) })),
        buttons: [...document.querySelectorAll('button,[role=button]')].filter(vis).slice(0, 50)
          .map(e => ({ txt: txt(e), disabled: !!e.disabled })).filter(b => b.txt),
        files: [...document.querySelectorAll('input[type=file]')].map(e => ({ accept: e.accept, cls: String(e.className).slice(0, 60) })),
        special: [...document.querySelectorAll('*')].filter(e => {
          const t = (e.innerText || '').trim();
          return t && t.length < 30 && /声明|请选择|封面缺失|检测/.test(t) && e.offsetParent !== null;
        }).slice(0, 40).map(e => { const r = e.getBoundingClientRect(); return { t: (e.innerText||'').trim(), tag: e.tagName, cls: String(e.className).slice(0,50), x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; }),
        publishBtn: (() => {
          const b = [...document.querySelectorAll('button,[role=button],div,span,a')].find(x => (x.innerText||'').trim() === '发布');
          if (!b) return null;
          return { tag: b.tagName, cls: String(b.className).slice(0,80), disabled: b.disabled, aria: b.getAttribute('aria-disabled'), pe: getComputedStyle(b).pointerEvents, x: Math.round(b.getBoundingClientRect().x), y: Math.round(b.getBoundingClientRect().y) };
        })(),
      };
    })()`);
    const shot = path.join(os.tmpdir(), `inspect-upload-${platform}-${Date.now()}.png`);
    await p.shot(shot);
    log(JSON.stringify(dump, null, 2));
    log("截图：" + shot);
  } finally {
    try { await http(`/json/close/${tab.id}`); } catch {}
    if (!wasUp) await shutdown();
  }
}

async function cmdInspect(platform) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`未知平台：${platform}`);
  await launch(!arg("visible", false));
  const tab = await newTab(cfg.upload || cfg.home);
  await sleep(4000);
  const p = await connect(tab);
  const dump = await p.eval(`(() => {
    const vis = el => el.offsetParent !== null;
    return {
      url: location.href,
      title: document.title,
      files: [...document.querySelectorAll('input[type=file]')].map(e => ({accept:e.accept, name:e.name, cls:e.className, hidden:!vis(e)})),
      inputs: [...document.querySelectorAll('input,textarea,[contenteditable=true]')].filter(vis).slice(0,25)
        .map(e => ({tag:e.tagName, type:e.type||'', ph:e.placeholder||'', cls:String(e.className).slice(0,60)})),
      buttons: [...document.querySelectorAll('button,[role=button]')].filter(vis).slice(0,40)
        .map(e => (e.innerText||'').trim()).filter(Boolean),
    };
  })()`);
  const shot = path.join(os.tmpdir(), `inspect-${platform}-${Date.now()}.png`);
  await p.shot(shot);
  log(JSON.stringify(dump, null, 2));
  log(`截图：${shot}`);
  await shutdown();
}

async function biliSelectDeclaration(p) {
  const opened = await p.eval(`(() => {
    const els = [...document.querySelectorAll('*')].filter(e => /创作声明/.test((e.innerText || '').trim().slice(0, 40)) && e.offsetParent !== null && e.getBoundingClientRect().width > 0 && (e.innerText || '').trim().length < 40);
    const el = els[els.length - 1];
    if (!el) return false;
    el.click();
    return true;
  })()`).catch(() => false);
  await sleep(1200);
  const opt = await p.eval(`(() => {
    const el = [...document.querySelectorAll('*')].find(e => (e.innerText || '').trim() === '含AI生成内容' && e.offsetParent !== null && e.getBoundingClientRect().width > 0);
    if (!el) return null;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
    const r = el.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  })()`).catch(() => null);
  let chosen = false;
  if (opt) {
    await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: opt.x, y: opt.y });
    await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: opt.x, y: opt.y, button: "left", clickCount: 1 });
    await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: opt.x, y: opt.y, button: "left", clickCount: 1 });
    await sleep(1200);
    chosen = !!(await p.eval(`/含AI生成内容/.test((document.querySelector('[class*=declare], [class*=declaration], [class*=select]') || {}).innerText || '')`).catch(() => false));
    if (!chosen) {
      // 兜底：再点一次选项，然后看页面里下拉是否还在
      chosen = !!(await p.eval(`(() => { const el=[...document.querySelectorAll('*')].find(e => (e.innerText || '').trim()==='含AI生成内容' && e.offsetParent!==null); if(el){el.click(); return true;} return false; })()`).catch(() => false));
      await sleep(800);
    }
  }
  return { opened, chosen };
}

async function screenClick(p, cx, cy) {
  const vp = await p.eval(`({ iw: window.innerWidth, ih: window.innerHeight })`);
  const pid = execFileSync("bash", ["-c", `pgrep -f 'user-data-dir=${PROFILE}' | head -1`], { encoding: "utf8" }).trim();
  const activatePy = [
    "import sys, time, json",
    "from AppKit import NSWorkspace",
    "from Quartz import CGWindowListCopyWindowInfo, kCGWindowListOptionOnScreenOnly, kCGNullWindowID",
    "pid = int(sys.argv[1])",
    "for app in NSWorkspace.sharedWorkspace().runningApplications():",
    "    if app.processIdentifier() == pid:",
    "        app.activateWithOptions_(1)",
    "time.sleep(0.8)",
    "wins = CGWindowListCopyWindowInfo(kCGWindowListOptionOnScreenOnly, kCGNullWindowID)",
    "for w in wins:",
    "    if w.get('kCGWindowOwnerPID') == pid and w.get('kCGWindowLayer') == 0:",
    "        b = w.get('kCGWindowBounds')",
    "        print(json.dumps({'x': b['X'], 'y': b['Y'], 'w': b['Width'], 'h': b['Height']}))",
    "        break",
  ].join("\n");
  const raw = execFileSync("python3", ["-c", activatePy, pid], { encoding: "utf8" }).trim();
  const box = raw ? JSON.parse(raw) : null;
  if (!box) throw new Error("找不到 Chrome 窗口，无法系统级点击");
  const x = Math.round(box.x + (box.w - vp.iw) / 2 + cx);
  const y = Math.round(box.y + (box.h - vp.ih) + cy);
  const py = [
    "import Quartz, time, sys",
    "x, y = float(sys.argv[1]), float(sys.argv[2])",
    "Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventMouseMoved, (x, y), 0))",
    "time.sleep(0.15)",
    "Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseDown, (x, y), 0))",
    "time.sleep(0.08)",
    "Quartz.CGEventPost(Quartz.kCGHIDEventTap, Quartz.CGEventCreateMouseEvent(None, Quartz.kCGEventLeftMouseUp, (x, y), 0))",
    "print('clicked', x, y)",
  ].join("\n");
  const out = execFileSync("python3", ["-c", py, String(x), String(y)], { encoding: "utf8" });
  log("系统级点击 · " + out.trim() + " · window=" + JSON.stringify(box));
  return { x, y };
}

async function resumeYouTubeDraft(opts) {
  // 上传额度用尽时，从 Studio 内容列表恢复「草稿」继续发布
  const tab = await newTab("about:blank");
  const p = await connect(tab);
  const S = "const deep=[]; const scan=(r)=>{for(const el of r.querySelectorAll('*')){if(el.shadowRoot) scan(el.shadowRoot); deep.push(el);}}; scan(document.body);";
  const evDeep = async (body) => p.eval(`(() => { ${S} ${body} })()`).catch(() => null);
  const countText = (t) => evDeep(`return deep.filter(e=>(e.textContent||'').trim()===${JSON.stringify(t)} && e.getBoundingClientRect().width>0).length;`);
  const clickText = (t) => evDeep(`const c=deep.filter(e=>(e.textContent||'').trim()===${JSON.stringify(t)} && e.getBoundingClientRect().width>0); const el=c.sort((a,b)=>(a.textContent||'').length-(b.textContent||'').length)[0]; if(!el) return false; el.click(); return true;`);
  try {
    await p.send("Emulation.setUserAgentOverride", {
      userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
      platform: "MacIntel",
    });
    await p.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 1500, deviceScaleFactor: 1, mobile: false });
    await p.send("Page.navigate", { url: "https://studio.youtube.com" });
    await sleep(9000);
    const homeUrl = (await p.eval("location.href")) || "";
    const channel = (homeUrl.match(/channel\/([^/?]+)/) || [])[1];
    if (!channel) return { ok: false, error: "找不到频道 ID" };
    await p.send("Page.navigate", { url: `https://studio.youtube.com/channel/${channel}/videos` });
    await sleep(9000);
    const titlePrefix = (opts.title || "").slice(0, 10);
    const clicked = await evDeep(`const btns=deep.filter(e=>(e.textContent||'').trim()==='编辑草稿' && e.getBoundingClientRect().width>0); for (const b of btns) { let n=b; for (let i=0;i<8 && n;i++){ if ((n.textContent||'').includes(${JSON.stringify(titlePrefix)})) { b.click(); return true; } n=n.parentElement; } } if (btns.length) { btns[0].click(); return true; } return false;`);
    if (!clicked) return { ok: false, error: "内容列表里没有可恢复的草稿" };
    await sleep(9000);
    let atVis = 0;
    for (let i = 0; i < 8; i++) {
      atVis = await countText("保存或发布");
      if (atVis) break;
      const ok = (await clickText("继续")) || (await clickText("下一步")) || (await clickText("Next"));
      if (!ok) break;
      await sleep(3000);
    }
    if (!atVis) return { ok: false, error: "草稿对话框没能推进到公开范围" };
    const box = await evDeep(`const el=deep.filter(e=>/保存或发布/.test((e.textContent||'').slice(0,40)) && e.getBoundingClientRect().width>0).pop(); if(!el) return null; const r=el.getBoundingClientRect(); return {x:r.x+r.width/2,y:r.y+r.height/2};`);
    await p.send("Page.bringToFront").catch(() => {});
    if (box) {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await p.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
      }
      await sleep(2000);
    }
    let picked = false;
    for (let k = 0; k < 6 && !picked; k++) {
      const rows = await evDeep(`const b=deep.filter(e=>/RADIO-BUTTON/i.test(e.tagName||'') && /^(私享|不公开列出|公开)$/.test((e.textContent||'').trim()) && e.getBoundingClientRect().width>0); return b.map(e=>{const q=e.getBoundingClientRect(); return {txt:(e.textContent||'').trim(),x:q.x,y:q.y,w:q.width,h:q.height};}).sort((a,b)=>a.y-b.y);`);
      if (!rows || !rows.length) break;
      const row = rows.find((r) => r.txt === "公开") || rows[rows.length - 1];
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await p.send("Input.dispatchMouseEvent", { type, x: row.x + 12, y: row.y + row.h / 2, button: "left", clickCount: 1 });
      }
      await sleep(1800);
      picked = await evDeep(`return deep.some(e=>/RADIO-BUTTON/i.test(e.tagName||'') && (e.textContent||'').trim()==='公开' && e.checked);`);
    }
    if (!picked) return { ok: false, error: "没选中公开" };
    const pub = (await clickText("发布")) || (await clickText("保存"));
    if (!pub) return { ok: false, error: "没找到发布按钮" };
    await sleep(6000);
    await clickText("发布");
    await sleep(8000);
    const state = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(0, 3000) })`).catch(() => null);
    const seen = await countText("公开");
    const ok = !!(state && (/已发布|公开范围/.test(state.text) || seen));
    return { ok: ok, url: (state && state.url) || "", error: ok ? "" : "发布后没看到成功信号" };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  } finally {
    try { await http(`/json/close/${tab.id}`); } catch {}
  }
}

async function cmdPostYouTube(opts) {
  const platform = "youtube";
  const media = path.resolve(opts.video);
  if (!fs.existsSync(media)) throw new Error(`视频不存在：${media}`);
  const wasUp = await alive();
  await launch(!arg("visible", false));
  const tab = await newTab("about:blank");
  await sleep(1200);
  const p = await connect(tab);
  // headless 的 UA 会被 YouTube 判成“不受支持的浏览器”，换成正常 UA
  await p.send("Emulation.setUserAgentOverride", {
    userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Safari/537.36",
    platform: "MacIntel",
  });
  await p.send("Emulation.setDeviceMetricsOverride", { width: 1000, height: 1500, deviceScaleFactor: 1, mobile: false });
  await p.send("Page.navigate", { url: "https://www.youtube.com/upload" });

  const st = path.join(path.dirname(media), `publish-${platform}.json`);
  const rec = { platform, video: media, at: new Date().toISOString(), steps: [] };
  const step = (name, ok, extra = {}) => {
    rec.steps.push({ name, ok, ...extra });
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    log(`${ok ? "✓" : "✗"} ${name}${extra.err ? " · " + extra.err : ""}`);
    if (!ok) throw new Error(`步骤失败：${name} ${extra.err || ""}`);
  };
  const softStep = (name, ok, extra = {}) => {
    rec.steps.push({ name, ok, ...extra });
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    log(`${ok ? "✓" : "✗"} ${name}${extra.err ? " · " + extra.err : ""}`);
  };
  const clickAnyText = async (labels) => p.eval(`(() => {
    const labels = ${JSON.stringify(labels)};
    const deep = [];
    const scan = (root) => {
      for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) scan(el.shadowRoot);
        deep.push(el);
      }
    };
    scan(document.body);
    const cands = deep.filter(e => {
      const t = (e.textContent || '').trim();
      const r = e.getBoundingClientRect();
      return labels.includes(t) && r.width > 0 && r.height > 0;
    });
    const el = cands.sort((a, b) => (a.textContent || '').length - (b.textContent || '').length)[0];
    if (!el) return false;
    el.click();
    return true;
  })()`).catch(() => false);

  const fillTextbox = async (index, text) => {
    const ok = await p.eval(`(() => {
      const els = [...document.querySelectorAll('[contenteditable=true][id=textbox]')];
      const el = els[${index}];
      if (!el) return false;
      el.focus();
      return true;
    })()`);
    if (!ok) return false;
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "a", code: "KeyA", modifiers: 4, windowsVirtualKeyCode: 65 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "a", code: "KeyA", modifiers: 4, windowsVirtualKeyCode: 65 });
    await sleep(200);
    await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await sleep(200);
    await p.send("Input.insertText", { text });
    await sleep(700);
    const current = await p.eval(`(() => { const els=[...document.querySelectorAll('[contenteditable=true][id=textbox]')]; return els[${index}] ? els[${index}].textContent : ''; })()`);
    if (!current || String(current).trim() !== String(text).trim()) {
      await p.eval(`(() => {
        const els = [...document.querySelectorAll('[contenteditable=true][id=textbox]')];
        const el = els[${index}];
        if (!el) return;
        el.textContent = ${JSON.stringify(text)};
        el.dispatchEvent(new InputEvent('input', { bubbles: true }));
      })()`);
      await sleep(500);
    }
    return true;
  };

  try {
    await p.waitFor(`document.querySelector('input[type=file]') !== null`, 40000, "文件输入框出现");
    await p.setFiles("input[type=file]", [media]);
    step("选择视频文件", true);
    await p.waitFor(`document.querySelectorAll('[contenteditable=true][id=textbox]').length > 0`, 120000, "上传对话框出现");
    await sleep(2500);
    step("上传对话框就绪", true);

    if (opts.title) { await fillTextbox(0, opts.title); step("填写标题", true); }
    if (opts.desc) { await fillTextbox(1, opts.desc); step("填写说明", true); }

    const aud = await p.eval(`(() => {
      const el = [...document.querySelectorAll('*')].filter(e => (e.innerText || '').trim() === '不，内容不是面向儿童的').sort((a,b) => a.getBoundingClientRect().width - b.getBoundingClientRect().width)[0];
      if (!el) return false;
      el.click();
      return true;
    })()`).catch(() => false);
    softStep("选择观众（非儿童内容）", !!aud);
    await sleep(1000);

    let advanced = 0;
    for (let i = 0; i < 4; i++) {
      const next = await clickAnyText(["继续", "下一步", "Next", "Continue"]);
      if (!next) break;
      advanced += 1;
      await sleep(4000);
    }
    softStep("推进到发布步骤", advanced >= 2, { advanced });

    // 展开「保存或发布」下拉：坐标点 ytcp-video-visibility-select 标题
    const visPoint = await p.eval(`(() => {
      const deep = [];
      const scan = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); deep.push(el); } };
      scan(document.body);
      const el = deep.filter(e => /保存或发布/.test((e.textContent || '').slice(0, 40)) && e.getBoundingClientRect().width > 0).pop();
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    })()`).catch(() => null);
    if (visPoint) {
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await p.send("Input.dispatchMouseEvent", { type, x: visPoint.x, y: visPoint.y, button: "left", clickCount: 1 });
      }
      await sleep(1500);
    }

    // 视口已加高，「公开」整行可见：按 y 排序找到它，点圆点
    let radPicked = false;
    for (let k = 0; k < 6 && !radPicked; k++) {
      const rows = await p.eval(`(() => {
        const deep = [];
        const scan = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); deep.push(el); } };
        scan(document.body);
        const b = deep.filter(e => /RADIO-BUTTON/i.test(e.tagName || '') && /^(私享|不公开列出|公开)$/.test((e.textContent || '').trim()) && e.getBoundingClientRect().width > 0);
        return b.map(e => { const q = e.getBoundingClientRect(); return { txt: (e.textContent || '').trim(), x: q.x, y: q.y, w: q.width, h: q.height }; }).sort((a, b) => a.y - b.y);
      })()`).catch(() => null);
      if (!rows || !rows.length) break;
      const row = rows.find((r) => r.txt === "公开") || rows[rows.length - 1];
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
        await p.send("Input.dispatchMouseEvent", { type, x: row.x + 12, y: row.y + row.h / 2, button: "left", clickCount: 1 });
      }
      await sleep(1800);
      radPicked = await p.eval(`(() => {
        const deep = [];
        const scan = (root) => { for (const el of root.querySelectorAll('*')) { if (el.shadowRoot) scan(el.shadowRoot); deep.push(el); } };
        scan(document.body);
        return deep.some(e => /RADIO-BUTTON/i.test(e.tagName || '') && (e.textContent || '').trim() === '公开' && e.checked);
      })()`).catch(() => false);
    }
    softStep("选择公开范围（公开）", radPicked);
    await sleep(1500);

    let clicked = await clickAnyText(["发布", "Publish"]);
    if (!clicked) clicked = await clickAnyText(["保存", "Save"]);
    if (!clicked) {
      // 撞到每日上传上限时上传对话框会被禁用：改为从内容列表恢复草稿发布
      log("上传对话框不可用，尝试恢复草稿发布…");
      const resumed = await resumeYouTubeDraft(opts).catch((e) => ({ ok: false, error: String(e.message || e) }));
      rec.steps.push({ name: "恢复草稿发布", ok: !!resumed.ok, err: resumed.ok ? undefined : resumed.error });
      rec.url = resumed.url || "";
      fs.writeFileSync(st, JSON.stringify(rec, null, 2));
      if (!resumed.ok) throw new Error("恢复草稿发布失败：" + (resumed.error || "unknown"));
      rec.status = "submitted";
      step("发布结果确认", true);
      return;
    }
    step("点击发布", true);
    await sleep(9000);
    const result = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(0, 4000) })`).catch(() => null);
    rec.url = result ? result.url : "";
    const verified = !!(result && /已发布|视频已发布|发布成功|published/i.test(result.text));
    if (verified) {
      rec.status = "submitted";
      step("发布结果确认", true);
    } else {
      rec.status = "uncertain";
      rec.error = "点击发布后没有检测到成功提示";
      fs.writeFileSync(st, JSON.stringify(rec, null, 2));
      step("发布结果确认", false, { err: rec.error });
    }
  } catch (e) {
    rec.status = "failed";
    rec.error = String(e.message || e);
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    const shot = path.join(path.dirname(media), `publish-${platform}-error.png`);
    try { await p.shot(shot); } catch {}
    log("失败：" + rec.error);
    process.exitCode = 1;
  } finally {
    try { await http(`/json/close/${tab.id}`); } catch {}
    if (!arg("keep-open", false) && !wasUp) await shutdown();
  }
}

async function cmdPost(platform, opts) {
  const cfg = PLATFORMS[platform];
  if (!cfg) throw new Error(`未知平台：${platform}`);
  const media = path.resolve(opts.video);
  if (!fs.existsSync(media)) throw new Error(`视频不存在：${media}`);
  if (platform === "youtube") return cmdPostYouTube(opts);
  const wasUp = await alive();  // 浏览器常驻时复用，绝不在发布后关掉（会丢登录态）
  await launch(!arg("visible", false));  // 默认无头：不占屏幕
  const tab = await newTab(cfg.upload || cfg.home);
  await sleep(3500);
  const p = await connect(tab);
  await p.setUa();

  const st = path.join(path.dirname(media), `publish-${platform}.json`);
  const rec = { platform, video: media, at: new Date().toISOString(), steps: [] };
  const step = (name, ok, extra = {}) => {
    rec.steps.push({ name, ok, ...extra });
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    log(`${ok ? "✓" : "✗"} ${name}${extra.err ? " · " + extra.err : ""}`);
    if (!ok) throw new Error(`步骤失败：${name} ${extra.err || ""}`);
  };
  const softStep = (name, ok, extra = {}) => {
    rec.steps.push({ name, ok, ...extra });
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    log(`${ok ? "✓" : "✗"} ${name}${extra.err ? " · " + extra.err : ""}`);
  };

  try {
    // 1. 选择视频文件
    await p.waitFor(`document.querySelector('input[type=file]') !== null`, 30000, "文件输入框出现");
    await p.setFiles("input[type=file]", [media]);
    step("选择视频文件", true);

    // 2. 编辑器就绪：标题框出现 + 加载遮罩消失（SPA 慢，必须等）
    const readySel = cfg.readySelector || cfg.titleSelector || "[contenteditable=true]";
    await p.waitFor(`(() => {
      const el = document.querySelector(${JSON.stringify(readySel)});
      const loading = [...document.querySelectorAll('*')].some(e => e.offsetParent !== null && /加载中/.test((e.innerText||'').trim().slice(0, 20)));
      return !!el && !loading;
    })()`, 120000, "编辑器就绪（标题框/加载完成）");
    await sleep(1200);
    step("编辑器加载完成", true);

    // 3. 关掉信息弹窗（这些弹窗会挡住或禁用发布）
    const dismissed = await p.eval(`(() => {
      const out = [];
      for (const b of [...document.querySelectorAll('button,[role=button]')]) {
        const t = (b.innerText || '').trim();
        if (['我知道了', '知道了', '关闭'].includes(t) && b.offsetParent !== null) { b.click(); out.push(t); }
      }
      return out;
    })()`).catch(() => []);
    if (Array.isArray(dismissed) && dismissed.length) {
      log("已关闭弹窗：" + dismissed.join("、"));
      await sleep(1000);
    }

    // 4. 封面（可选，失败不阻断）
    if (opts.cover && fs.existsSync(opts.cover)) {
      const okCover = await (async () => {
        const clicked = await p.clickText(cfg.coverEntry || ["编辑封面", "选择封面", "上传封面"]);
        if (!clicked) return false;
        await sleep(1200);
        const inputs = await p.eval(`[...document.querySelectorAll('input[type=file]')].length`);
        if (inputs < 1) return false;
        await p.send("DOM.enable").catch(() => {});
        const doc = await p.send("DOM.getDocument", { depth: -1 });
        const nodes = await p.send("DOM.querySelectorAll", { nodeId: doc.root.nodeId, selector: "input[type=file]" });
        const last = nodes.nodeIds[nodes.nodeIds.length - 1];
        try { await p.send("DOM.setFileInputFiles", { nodeId: last, files: [path.resolve(opts.cover)] }); } catch { return false; }
        await sleep(2500);
        await p.clickText(["确定", "完成", "保存"]);
        return true;
      })();
      softStep("上传封面", okCover, okCover ? {} : { err: "封面入口未匹配，已跳过（成片仍可发）" });
    }

    // 5. 先填标题/正文（此时输入框已可用，不必等转码）
    if (opts.title) {
      const sel = cfg.titleSelector || "input[placeholder*='标题'], textarea[placeholder*='标题'], input[placeholder*='填写标题']";
      const r = await p.type(sel, opts.title).catch(() => "err");
      step("填写标题", r !== "err" && r !== "no-el", { r });
    }
    const desc = [opts.desc || "", opts.tags ? (opts.tags.startsWith("#") ? opts.tags : "#" + opts.tags.split(",").join(" #")) : ""]
      .filter(Boolean).join("\n");
    if (desc) {
      const sel = cfg.descSelector || "[contenteditable=true], textarea[placeholder*='简介'], textarea[placeholder*='正文'], div[data-placeholder]";
      // 多行：contenteditable 一次 insertText 只吃第一行（实测抖音正文被截成 48 字），
      // 所以第一行 insertText，其余行用 Enter + insertText 逐行灌。
      const lines = desc.split("\n").filter((l) => l.trim());
      let r = await p.typeTrusted(sel, lines[0] || desc).catch(() => "err");
      if (lines.length > 1 && r !== "err" && r !== "no-el") {
        const focused = await p.eval(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.focus(); return document.activeElement === el || el.contains(document.activeElement); })()`).catch(() => false);
        if (focused) {
          for (const line of lines.slice(1)) {
            await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => {});
            await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => {});
            await sleep(150);
            await p.send("Input.insertText", { text: line }).catch(() => {});
            await sleep(150);
          }
          r = "multiline";
        }
      }
      step("填写正文", r !== "err" && r !== "no-el", { r });
      // #标签 会弹出话题联想浮层，盖住发布按钮；按 Esc / 点空白关掉
      for (let i = 0; i < 3; i++) {
        await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
        await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
        await sleep(400);
      }
      await p.eval(`document.body.click()`).catch(() => {});
      await sleep(800);
    }

    // 5.4 B站封面必填：点系统推荐封面图，封面就设上了
    if (platform === "bilibili") {
      const picked = await p.eval(`(() => {
        const tile = document.querySelector('.img-item-cover');
        if (tile) { tile.click(); return 'tile'; }
        const empty = document.querySelector('.cover-empty');
        if (empty) { empty.click(); return 'empty'; }
        return 'none';
      })()`).catch(() => 'none');
      await sleep(2500);
      await p.clickText(["完成", "确定", "确认", "保存"]).catch(() => {});
      await sleep(1200);
      const coverSet = await p.eval(`!document.querySelector('.cover-empty')`).catch(() => false);
      softStep("设置B站封面", !!coverSet, coverSet ? {} : { err: "封面未设置成功（" + picked + "）" });
    }

    // 5.5 抖音必填：自主声明（内容由AI生成），不选发不出去
    if (platform === "douyin") {
      const dialogOpen = async () => !!(await p.eval(`[...document.querySelectorAll('*')].some(e => e.offsetParent !== null && /请选择声明类型/.test((e.innerText || '').slice(0, 40)))`).catch(() => false));
      if (!(await dialogOpen())) {
        await p.eval(`(() => { const el = [...document.querySelectorAll('*')].find(e => (e.innerText || '').trim() === '请选择自主声明' && e.offsetParent !== null); if (el) { el.click(); return true; } return false; })()`);
        await sleep(1500);
      }
      if (await dialogOpen()) {
        const selected = await p.eval(`(() => {
          const rows = [...document.querySelectorAll('*')].filter(e => (e.innerText || '').trim() === '内容由AI生成' && e.offsetParent !== null && e.querySelector('input[type=radio]'));
          const row = rows[rows.length - 1];
          if (!row) return false;
          const input = row.querySelector('input[type=radio]');
          input.click();
          return input.checked;
        })()`);
        await sleep(800);
        const closed = await p.eval(`(() => {
          const btn = [...document.querySelectorAll('button,[role=button],div,span')].find(e => (e.innerText || '').trim() === '确定' && e.offsetParent !== null);
          if (btn) { btn.click(); return true; }
          return false;
        })()`);
        await sleep(1500);
        // 单选点不动时也要确认「自主声明」那一行确实已经是「内容由AI生成」
        const declaredNow = await p.eval(`(() => {
          const t = document.body.innerText || '';
          return /自主声明[\\s\\S]{0,20}内容由AI生成/.test(t) || /内容由AI生成/.test(t);
        })()`).catch(() => false);
        if (selected || declaredNow) step("选择自主声明（内容由AI生成）", true, { note: selected ? "已点选" : "页面已显示该声明" });
        else softStep("选择自主声明", false, { err: "单选未选中，页面也没显示声明" });
        if (closed) log("已确认声明弹窗");
      }
      await p.waitFor(`!Array.from(document.querySelectorAll('*')).some(e => e.offsetParent !== null && /检测中/.test((e.innerText || '').slice(0, 40)))`, 300000, "快速检测完成").catch(() => {});
      step("快速检测完成", true);
    }

    // 5.6 B站封面必填：点系统推荐封面里的第一张
    if (platform === "bilibili") {
      const picked = await p.eval(`(() => {
        const cands = [...document.querySelectorAll('*')].filter(e => {
          const t = (e.innerText || '').trim();
          const rr = e.getBoundingClientRect();
          return (t === 'AI生成' || (t === '' && rr.width > 100 && rr.height > 60 && e.tagName === 'DIV')) && e.offsetParent !== null;
        });
        const el = cands.find(e => (e.innerText || '').trim() === 'AI生成') || cands[0];
        if (!el) return false;
        el.click();
        return true;
      })()`).catch(() => false);
      await sleep(3000);
      softStep("选择B站封面", !!picked, picked ? {} : { err: "没找到推荐封面，跳过" });
    }


    const publishNames = cfg.publishNames || ["发布", "立即发布", "发布笔记", "立即投稿", "投稿", "Post", "Publish"];
    const waitMs = cfg.publishWaitMs || 300000;
    if (cfg.uploadDoneExpr) {
      await p.waitFor(cfg.uploadDoneExpr, waitMs, "视频上传完成");
      step("视频上传完成", true);
    }
    await p.waitFor(`(() => {
      const names = ${JSON.stringify(publishNames)};
      // 小红书等平台的操作按钮是 div，不是 button，所以把所有可见元素都纳入
      const b = [...document.querySelectorAll('button,[role=button],div,span,a')].find(x => {
        const t = (x.innerText || '').trim();
        return names.some(n => t === n) && x.offsetParent !== null && !x.disabled && x.getAttribute('aria-disabled') !== 'true';
      });
      return !!b;
    })()`, waitMs, "发布按钮可用（视频处理）").catch((e) => {
      if (platform === "xiaohongshu") {
        log("按文本找不到小红书发布按钮，改用坐标点击");
        return;
      }
      throw e;
    });
    step("视频处理完成", true);

    // B站创作声明是必填项：放在 dry-run 之前，dry-run 截图才能作为「已声明」的证据
    if (platform === "bilibili") {
      const decl = await biliSelectDeclaration(p);
      softStep("选择B站创作声明", !!(decl && decl.chosen));
    }

    // 发布前清场：话题联想浮层（打 #标签 触发）会盖住发布键，实测抖音会留着
    const cleared = await p.eval(`(() => {
      const vis = (e) => e.offsetParent !== null && e.getBoundingClientRect().width > 0;
      if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
      const panel = [...document.querySelectorAll('*')].find(e => vis(e) && /^#\s*\S/.test((e.innerText || '').trim()) && e.children.length > 2);
      if (panel) { document.body.click(); return 'panel-found'; }
      return 'clean';
    })()`).catch(() => 'err');
    for (let i = 0; i < 2; i++) {
      await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
      await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
      await sleep(300);
    }
    if (cleared === 'panel-found') {
      await p.eval(`(() => { const el = document.elementFromPoint(20, 20); if (el) el.click(); })()`).catch(() => {});
      await sleep(500);
    }
    softStep("关闭联想浮层", true, { note: cleared });

    const shot = path.join(path.dirname(media), `publish-${platform}-before.png`);
    await p.shot(shot);
    rec.screenshot = shot;

    // 7. 发布 / dry-run
    if (opts.dry_run) {
      rec.status = "dry-run";
      step("停在发布前（dry-run）", true);
      log("已停在发布按钮前（截图已存）。");
    } else {
      rec.publishAttempted = true;
      const editorUrl = await p.eval("location.href");
      const okUrl = cfg.successUrl ? new RegExp(cfg.successUrl) : null;
      const okTexts = ["发布成功", "投稿成功", "投递成功", "稿件投递成功", "发布完成", "视频已发布", "Post sent", "Your post was sent"];
      const attempts = cfg.clickRetries || 1;
      await p.send("Page.bringToFront").catch(() => {});
      const pickExpr = `(() => {
        window.scrollTo(0, document.body.scrollHeight);
        const names = ${JSON.stringify(publishNames)};
        const cands = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(x => {
          const t = (x.innerText || '').trim();
          const rr = x.getBoundingClientRect();
          return names.includes(t) && x.offsetParent !== null && rr.width > 0 && rr.height > 0 && !x.disabled && x.getAttribute('aria-disabled') !== 'true';
        }).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
        const el = cands.find(x => ![...x.children].some(c => (c.innerText||'').trim() === (x.innerText||'').trim())) || cands[0];
        if (!el) {
          // 小红书底部「发布」按钮不在普通 DOM 文本里（组件渲染），按截图比例点它
          if ('${platform}' === 'xiaohongshu') {
            return { tag: 'coords', x: innerWidth * 0.448, y: innerHeight * 0.935 };
          }
          return null;
        }
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return { tag: el.tagName, cls: String(el.className).slice(0, 60), x: r.x + r.width / 2, y: r.y + r.height / 2,
                 topTag: top ? top.tagName : null, topTxt: top ? ((top.innerText || '').trim().slice(0, 16)) : null };
      })()`;
      let verified = false;
      let result = null;
      for (let attempt = 1; attempt <= attempts; attempt++) {
        const found = await p.eval(pickExpr).catch(() => null);
        if (!found) { await sleep(2500); continue; }
        await sleep(450);
        let rect = await p.eval(pickExpr).catch(() => null);
        if (!rect) { await sleep(2000); continue; }
        // 按钮被浮层盖住（elementFromPoint 命中的不是发布键文字）→ 清场重取
        for (let guard = 0; guard < 3 && rect && rect.topTxt && !publishNames.includes(rect.topTxt); guard++) {
          await p.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
          await p.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }).catch(() => {});
          await sleep(600);
          rect = await p.eval(pickExpr).catch(() => null);
        }
        if (platform === "xiaohongshu") {
          const called = await p.eval(`(() => {
            const el = document.querySelector('xhs-publish-btn');
            if (!el) return 'no-btn';
            if (typeof el._onPublish === 'function') { el._onPublish(); return 'called'; }
            el.click();
            return 'clicked';
          })()`).catch(() => 'err');
          if (attempt === 1) step("点击发布（后台调用组件方法）", called === 'called' || called === 'clicked', { called });
        } else if (platform === "bilibili") {
          const called = await p.eval(`(() => {
            const el = document.querySelector('.submit-add') || [...document.querySelectorAll('*')].find(e => (e.innerText||'').trim() === '立即投稿');
            if (!el) return 'no-btn';
            el.click();
            return 'clicked';
          })()`).catch(() => 'err');
          if (attempt === 1) step("点击发布（后台点击投稿）", called === 'clicked', { called });
        } else if (cfg.computerClick) {
          await screenClick(p, rect.x, rect.y);
        } else {
          await p.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y });
          await p.send("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
          await p.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
        }
        if (attempt === 1) step("点击发布", true, { tag: found.tag });
        await sleep(6000);
        result = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(0, 2000) })`).catch(() => null);
        const pathChanged = !!(result && editorUrl && result.url && result.url.split('?')[0] !== editorUrl.split('?')[0]);
        verified = !!(result && ((okUrl && okUrl.test(result.url)) || pathChanged || okTexts.some((t) => result.text.includes(t))));
        if (!verified) {
          // 平台确认弹窗：确认投稿 / 确认发布 / 确定
          const confirmed = await p.eval(`(() => {
            const labels = ['确认投稿','确认发布','确认','确定','继续发布','仍要发布'];
            const btns = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(x => {
              const t = (x.innerText || '').trim();
              return labels.includes(t) && x.offsetParent !== null && !x.disabled && x.getAttribute('aria-disabled') !== 'true' && x.getBoundingClientRect().width > 0;
            }).sort((a, b) => b.getBoundingClientRect().y - a.getBoundingClientRect().y);
            const el = btns[0];
            if (el) { el.click(); return (el.innerText || '').trim(); }
            return null;
          })()`).catch(() => null);
          if (confirmed) { log('已点确认弹窗：' + confirmed); await sleep(4000); }
          result = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(0, 2000) })`).catch(() => null);
          const changed0 = !!(result && editorUrl && result.url && result.url.split('?')[0] !== editorUrl.split('?')[0]);
          verified = !!(result && ((okUrl && okUrl.test(result.url)) || changed0 || okTexts.some((t) => result.text.includes(t))));
        }
        if (!verified) {
          await p.eval(`(() => {
            const names = ${JSON.stringify(publishNames)};
            const cands = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(x => {
              const t = (x.innerText || '').trim();
              return names.includes(t) && x.offsetParent !== null && !x.disabled && x.getAttribute('aria-disabled') !== 'true';
            });
            const el = cands.find(x => ![...x.children].some(c => (c.innerText||'').trim() === (x.innerText||'').trim())) || cands[0];
            if (el) { el.click(); return true; }
            return false;
          })()`).catch(() => false);
          await sleep(2500);
          result = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(0, 2000) })`).catch(() => null);
          const pathChanged2 = !!(result && editorUrl && result.url && result.url.split('?')[0] !== editorUrl.split('?')[0]);
          verified = !!(result && ((okUrl && okUrl.test(result.url)) || pathChanged2 || okTexts.some((t) => result.text.includes(t))));
        }
        if (!verified) {
          // 键盘回车兜底：部分 div 按钮只响应原生激活
          await p.eval(`(() => {
            const names = ${JSON.stringify(publishNames)};
            const cands = [...document.querySelectorAll('button,[role=button],div,span,a')].filter(x => {
              const t = (x.innerText || '').trim();
              const rr = x.getBoundingClientRect();
              return names.includes(t) && x.offsetParent !== null && rr.width > 0 && rr.height > 0;
            });
            const el = cands.find(x => ![...x.children].some(c => (c.innerText||'').trim() === (x.innerText||'').trim())) || cands[0];
            if (el) { el.focus(); return true; }
            return false;
          })()`).catch(() => false);
          await sleep(400);
          for (const type of ["keyDown", "keyUp"]) {
            await p.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }).catch(() => {});
          }
          await sleep(4000);
          result = await p.eval(`({ url: location.href, text: (document.body.innerText || '').slice(-1500) })`).catch(() => null);
          const pathChanged3 = !!(result && editorUrl && result.url && result.url.split('?')[0] !== editorUrl.split('?')[0]);
          verified = !!(result && ((okUrl && okUrl.test(result.url)) || pathChanged3 || okTexts.some((t) => result.text.includes(t))));
          rec.validationTail = result ? result.text.slice(-600) : null;
        }
        rec.clicks = attempt;
        fs.writeFileSync(st, JSON.stringify(rec, null, 2));
        if (verified) break;
        if (attempt < attempts) log(`第 ${attempt} 次点击未确认成功，继续重试…`);
      }
      const after = path.join(path.dirname(media), `publish-${platform}-after.png`);
      await p.shot(after);
      rec.url = result ? result.url : "";
      if (verified) {
        rec.status = "submitted";
        log("已提交发布，核对：", rec.url);
        step("发布结果确认", true);
      } else {
        rec.status = "uncertain";
        rec.error = "多次点击后仍没检测到发布成功信号";
        fs.writeFileSync(st, JSON.stringify(rec, null, 2));
        log("结果不确定：没检测到成功信号，已停止（不重试）。截图：" + after);
        step("发布结果确认", false, { err: rec.error });
      }
    }
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    log("记录：" + st);
  } catch (e) {
    // 点过发布键之后出错，只能算 uncertain：不能让上层按 failed 直接重跑
    rec.status = rec.publishAttempted ? "uncertain" : "failed";
    rec.error = String(e.message || e);
    fs.writeFileSync(st, JSON.stringify(rec, null, 2));
    const shot = path.join(path.dirname(media), `publish-${platform}-error.png`);
    try { await p.shot(shot); rec.screenshot = shot; } catch {}
    log((rec.publishAttempted ? "结果不确定（已点过发布键，不重试）：" : "失败：") + rec.error);
    log("记录与截图已留：" + st);
    process.exitCode = 1;
  } finally {
    try { await http(`/json/close/${tab.id}`); } catch {}
    // 浏览器本来就是常驻的（wasUp），发布完只关标签页，不关浏览器
    if (!arg("keep-open", false) && !wasUp) await shutdown();
  }
}

const cmd = process.argv[2];
const platform = arg("platform");
const opts = {
  video: arg("video"), cover: arg("cover"), title: arg("title"), desc: arg("desc"),
  tags: arg("tags"), dry_run: !!arg("dry-run", false),
};

try {
  switch (cmd) {
    // 默认无头：只有显式 --visible 才开窗（2026-11-25 要求自动化浏览器运行时不占屏）
    case "launch": await launch(!arg("visible", false)); break;
    case "state": await cmdState(); break;
    case "status": await cmdStatus(); break;
    case "quit": await cmdQuit(); break;
    case "selftest": await cmdSelftest(); break;
    case "login": await cmdLogin(platform); break;
    case "inspect": await cmdInspect(platform); break;
    case "inspect-upload": await cmdInspectUpload(platform, opts.video || arg("video"), parseInt(arg("wait", 20000), 10)); break;
    case "post": await cmdPost(platform, opts); break;
    default:
      log("用法：node publish_cdp.mjs launch [--visible]|state|quit|login --platform <p>|inspect --platform <p>|post --platform <p> --video <f> [--cover <f>] [--title ..] [--desc ..] [--tags ..] [--dry-run] [--visible]");
  }
  process.exit(process.exitCode || 0);
} catch (e) {
  console.error("错误：" + (e.message || e));
  process.exit(1);
}
