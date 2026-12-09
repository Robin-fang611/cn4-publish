#!/usr/bin/env node
/**
 * 视频号发布（wujie shadow DOM 通路）
 *
 * ★ 关键事实（别改回去，这是花了一轮探索换来的）
 *   发布页 https://channels.weixin.qq.com/platform/post/create 是 **wujie（无界）微前端**：
 *     · 有一个 `src=empty.html` 的 iframe，`style="display: none"` —— 那是 JS 沙箱，正常；
 *     · 真实表单 DOM 被渲染进 `<wujie-app>` 的 **shadow root**（约 2500 个节点）；
 *     · 所以 `document.body.innerText` 只有「视频号 · 助手」，
 *       `document.querySelector('input')` 一个都查不到 —— 不是页面空白，是选择器没穿透 shadow。
 *
 *   由此带来两个必须的写法：
 *     1. 所有查询走 `document.querySelector('wujie-app').shadowRoot`；
 *     2. 上传框是 shadow 里 `input[type=file]`（accept=video/*，隐藏），
 *        只能用 `Runtime.evaluate` 取到它的 **objectId**，再 `DOM.setFileInputFiles`。
 *
 *   其次是视口：headless 默认 560×553，表单会挤成一列且 发表 按钮在视口外，
 *   必须先 `Emulation.setDeviceMetricsOverride` 到 1440×900。
 *
 * 用法（cn4 统一入口会传显式文案；单独跑也兼容 publish.md）：
 *   node publish-channels.mjs --video <f> --title "…" --desc "…" --tags "#a #b" --dry-run
 *   node publish-channels.mjs --video <f> --title "…" --desc "…" --live
 *   node publish-channels.mjs --pack <包> --dry-run
 *   node publish-channels.mjs --pack <包> --probe
 */
import fs from 'node:fs';
import path from 'node:path';
import { ensureChrome, openTab, sleep, writeJson } from './lib/cdp.mjs';

const argv = process.argv.slice(2);
const opt = (name, def = null) => {
  // 支持 --name=value：正文带换行/引号/以 -- 开头都安全
  const prefix = `--${name}=`;
  const inline = argv.find((item) => item.startsWith(prefix));
  if (inline) return inline.slice(prefix.length);
  const i = argv.indexOf(`--${name}`);
  if (i > -1 && argv[i + 1] && !argv[i + 1].startsWith('--')) return argv[i + 1];
  return def;
};
const flag = (name) => argv.includes(`--${name}`);
const resolveFromPack = (file) => (file && !path.isAbsolute(file) ? path.resolve(PACK, file) : file);

const packArg = opt('pack');
const PACK = packArg ? path.resolve(packArg) : null;
const live = flag('live') && !flag('dry-run');
const probeOnly = flag('probe');
const VIDEO = (() => {
  const explicit = opt('video');
  if (explicit) return resolveFromPack(explicit);
  if (!PACK) return null;
  for (const candidate of ['cut/final-916.mp4', 'cut/final.mp4', 'out/final-916.mp4', 'out/final.mp4']) {
    const file = path.join(PACK, candidate);
    if (fs.existsSync(file)) return file;
  }
  return path.join(PACK, 'cut', 'final.mp4');
})();
const STATE = (() => {
  const explicit = opt('state');
  if (explicit) return path.resolve(explicit);
  if (PACK) return path.join(PACK, 'cut', 'publish-channels.json');
  return path.join(path.dirname(VIDEO || '.'), '.cn4', 'publish-channels.json');
})();
const SHOT_DIR = path.dirname(STATE);
const CREATE_URL = 'https://channels.weixin.qq.com/platform/post/create';
/** headless 默认 560×553，表单挤成一列且按钮在视口外。 */
const VIEW = { width: 1440, height: 900 };
/** 视频标注里我们固定选这一项。 */
const AI_MARK = '含AI生成内容';

/** 读 publish.md：优先视频号分节，其次 studio 单份文案。 */
function readCopyFromMd() {
  const file = PACK ? path.join(PACK, 'publish.md') : null;
  if (!file || !fs.existsSync(file)) return {};
  const md = fs.readFileSync(file, 'utf8');
  const section = (`\n${md}`).split(/\n## /).find((s) => s.startsWith('视频号'));
  const grab = (label, text) => {
    const m = (text || '').match(new RegExp(`[-*]?\\s*${label}\\s*[：:]\\s*([\\s\\S]*?)(?=\\n[-*]\\s*\\S+[：:]|$)`));
    return m ? m[1].trim() : '';
  };
  if (section) {
    return { title: grab('标题', section), body: grab('正文', section), tags: grab('标签', section) };
  }
  return { title: grab('标题', md), body: grab('正文', md), tags: grab('标签', md) };
}

const mdCopy = readCopyFromMd();
const copy = {
  title: opt('title') || mdCopy.title || '',
  body: opt('desc') || mdCopy.body || '',
  tags: opt('tags') || mdCopy.tags || '',
};

const rec = {
  platform: 'channels',
  pack: PACK ? path.basename(PACK) : null,
  video: VIDEO,
  mode: probeOnly ? 'probe' : live ? 'live' : 'dry-run',
  at: new Date().toISOString(),
  surface: 'wujie-shadow-root',
  steps: [],
  copy,
};
const save = () => writeJson(STATE, rec);
const step = (name, ok, extra = {}) => {
  rec.steps.push({ name, ok, ...extra });
  save();
  console.log(`${ok ? '✓' : '✗'} ${name}${extra.note ? ' · ' + extra.note : ''}${extra.err ? ' · ' + extra.err : ''}`);
  if (!ok && extra.fatal !== false) throw new Error(`步骤失败：${name} ${extra.err || ''}`);
};
const soft = (name, ok, extra = {}) => step(name, ok, { ...extra, fatal: false });

// ── shadow DOM 求值 ────────────────────────────────────────────────────────────
const inShadow = (body) =>
  `(() => { const sr = (document.querySelector('wujie-app') || {}).shadowRoot; if (!sr) return { __noShadow: true }; ${body} })()`;
const shEval = (page, body) => page.eval(inShadow(body)).catch(() => undefined);

const JS_UTIL = `
  const flat = (x) => String(x || '').replace(/\\s+/g, ' ').trim();
  const tight = (x) => String(x || '').replace(/\\s+/g, '');
  const isVis = (e) => { try { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; } catch { return false; } };
`;

/** 「视频标注」那一行的下拉框（选择后文案会变成已选项，所以按所在行文本定位）。 */
const JS_MARK_SELECT = `
  const markSelect = (() => {
    const ds = [...sr.querySelectorAll('.select-display')];
    return ds.find((d) => {
      let p = d;
      for (let i = 0; i < 6 && p; i += 1) { if (tight(p.textContent).includes('视频标注')) return true; p = p.parentElement; }
      return false;
    }) || null;
  })();
`;

async function waitFormReady(page, timeoutMs = 90000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await shEval(page, `
      const nodes = sr.querySelectorAll('*').length;
      const hasFile = !!sr.querySelector('input[type=file]');
      const hasUpload = /支持上传/.test(sr.textContent || '');
      return { nodes, hasFile, hasUpload, ready: hasFile && hasUpload && nodes > 1000 };
    `);
    if (last && last.ready) return last;
    await sleep(1000);
  }
  return last;
}

/** 往 shadow 里的隐藏 file input 塞文件（只能走 objectId）。 */
async function injectVideo(page, video) {
  const obj = await page.send('Runtime.evaluate', {
    expression: inShadow(`return sr.querySelector('input[type=file]');`),
    returnByValue: false,
  });
  const objectId = obj?.result?.objectId;
  if (!objectId) throw new Error('shadow root 里找不到 input[type=file]');
  await page.send('DOM.enable').catch(() => {});
  await page.send('DOM.setFileInputFiles', { objectId, files: [video] });
}

/** 等上传+转码完成：判据是「发表」按钮去掉 disabled 类。 */
async function waitUploadDone(page, timeoutMs = 180000) {
  const started = Date.now();
  let last = null;
  while (Date.now() - started < timeoutMs) {
    last = await shEval(page, `
      ${JS_UTIL}
      const btn = [...sr.querySelectorAll('button')].find((b) => flat(b.textContent) === '发表');
      const txt = flat(sr.textContent || '');
      return {
        enabled: !!btn && !/_disabled/.test(String(btn.className)),
        stage: (txt.match(/上传中|正在上传|转码|处理中|上传完成|封面/) || [])[0] || null,
        pct: (txt.match(/\\d{1,3}%/g) || []).slice(0, 4),
        waitedMs: Date.now() - ${started},
      };
    `);
    if (last && last.enabled) return last;
    await sleep(2000);
  }
  return last && { ...last, enabled: false };
}

async function dismissDialogs(page) {
  const hit = await shEval(page, `
    ${JS_UTIL}
    const out = [];
    for (const b of [...sr.querySelectorAll('button,[role=button]')]) {
      const t = flat(b.textContent);
      if (['我知道了', '知道了', '暂时不需要'].includes(t) && isVis(b)) { b.click(); out.push(t); }
    }
    return out;
  `);
  return Array.isArray(hit) ? hit : [];
}

async function scrollForm(page, where) {
  return shEval(page, `
    const el = sr.querySelector('.app-body') || sr.querySelector('[class*=app-body]');
    if (!el) return null;
    el.scrollTop = ${where === 'bottom' ? 'el.scrollHeight' : '0'};
    return { top: el.scrollTop, scrollHeight: el.scrollHeight, clientHeight: el.clientHeight };
  `);
}

/** 同一份状态 24h 内已 submitted 过就不许再发（同一条内容只发一次）。 */
function alreadyPublishedRecently(file, minutes = 24 * 60) {
  try {
    const prev = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!['submitted', 'published'].includes(prev.status)) return null;
    const age = (Date.now() - Date.parse(prev.at)) / 60000;
    return age < minutes ? { at: prev.at, age: Math.round(age) } : null;
  } catch {
    return null;
  }
}

async function main() {
  if (!copy.title) throw new Error('缺短标题（--title 或 publish.md 的「标题」）');
  if (live && !flag('force')) {
    const dup = alreadyPublishedRecently(STATE);
    if (dup) {
      console.error(`拒绝发布：这条在 ${dup.age} 分钟前已经提交过（${dup.at}）。先 verify，确认没发出去才加 --force。`);
      process.exitCode = 4;
      return rec;
    }
  }
  if (!probeOnly && (!VIDEO || !fs.existsSync(VIDEO))) throw new Error(`成片不存在：${VIDEO}`);
  const { port } = await ensureChrome({ label: 'publish-channels' });
  const tab = await openTab(port);
  const p = tab.page;
  try {
    await p.setUa();
    await p.send('Emulation.setDeviceMetricsOverride', { ...VIEW, deviceScaleFactor: 1, mobile: false }).catch(() => {});
    await p.navigate(CREATE_URL);
    await sleep(2500);

    const url = await p.eval('location.href');
    rec.url = url;
    if (/login/.test(String(url))) {
      rec.status = 'blocked';
      rec.error = '视频号未登录（跳 login.html）。跑 cn4 login --platform channels 人工扫码。';
      save();
      step('检查登录态', false, { err: rec.error, fatal: false });
      await p.screenshot(path.join(SHOT_DIR, 'channels-login-needed.png'));
      process.exitCode = 3;
      return rec;
    }
    step('检查登录态', true, { note: url });

    // 1. 等 wujie shadow root 里的发布器挂起来
    const ready = await waitFormReady(p);
    if (!ready || !ready.ready) {
      rec.status = 'failed';
      rec.error = `发布器没挂载：${JSON.stringify(ready)}`;
      save();
      await p.screenshot(path.join(SHOT_DIR, 'channels-form-missing.png'));
      step('发布器挂载', false, { err: rec.error, fatal: false });
      process.exitCode = 4;
      return rec;
    }
    step('发布器挂载（wujie shadow root）', true, { note: `${ready.nodes} 个节点，含隐藏 file input` });

    if (probeOnly) {
      rec.probe = await shEval(p, `
        ${JS_UTIL}
        return {
          fileInputs: [...sr.querySelectorAll('input[type=file]')].map((e) => ({ accept: e.accept, multiple: e.multiple, visible: isVis(e) })),
          inputs: [...sr.querySelectorAll('input')].filter(isVis).map((e) => ({ type: e.type, ph: e.placeholder, cls: String(e.className).slice(0, 60), value: e.value })),
          editables: [...sr.querySelectorAll('[contenteditable]')].map((e) => ({ tag: e.tagName, cls: String(e.className).slice(0, 60) })),
          buttons: [...sr.querySelectorAll('button')].filter(isVis).map((e) => ({ text: flat(e.textContent).slice(0, 12), cls: String(e.className).replace('weui-desktop-btn ', '').slice(0, 50), disabled: /_disabled/.test(String(e.className)) })),
          selects: [...sr.querySelectorAll('.select-display')].map((e) => flat(e.textContent).slice(0, 24)),
        };
      `);
      save();
      console.log(JSON.stringify(rec.probe, null, 2).slice(0, 4000));
      return rec;
    }

    // 2. 注入视频
    await injectVideo(p, VIDEO);
    step('注入视频文件', true, { note: path.basename(VIDEO) });

    // 3. 等上传完成
    const up = await waitUploadDone(p);
    if (!up || !up.enabled) {
      rec.status = 'failed';
      rec.error = `上传未完成：${JSON.stringify(up)}`;
      save();
      await p.screenshot(path.join(SHOT_DIR, 'channels-upload-stuck.png'));
      step('上传完成', false, { err: rec.error, fatal: false });
      process.exitCode = 4;
      return rec;
    }
    step('上传完成', true, { note: `${Math.round((up.waitedMs || 0) / 1000)}s · ${up.stage || ''} ${(up.pct || []).join('/')}` });

    const dismissed = await dismissDialogs(p);
    if (dismissed.length) {
      soft('关闭引导弹窗', true, { note: dismissed.join('、') });
      await sleep(600);
    }

    // 4. 短标题（视频号的「标题」= 短标题，16 字上限在页面侧校验）
    const titleRes = await shEval(p, `
      ${JS_UTIL}
      const el = sr.querySelector('input[placeholder*="短标题"]') || sr.querySelector('input.weui-desktop-form__input');
      if (!el) return { ok: false, why: 'no-title-input' };
      el.focus();
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
      setter.call(el, ${JSON.stringify(copy.title)});
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.blur();
      return { ok: el.value === ${JSON.stringify(copy.title)}, value: el.value };
    `);
    step('填写短标题', !!(titleRes && titleRes.ok), {
      note: `${copy.title}（${[...copy.title].length} 字）${titleRes && titleRes.value !== copy.title ? ' · 实际=' + JSON.stringify(titleRes.value) : ''}`,
    });

    // 5. 视频描述（富文本 contenteditable，必须走 execCommand 才进得了框架的模型）
    const descText = [copy.body, copy.tags].filter(Boolean).join('\n');
    const descRes = await shEval(p, `
      ${JS_UTIL}
      const ed = sr.querySelector('.input-editor') || sr.querySelector('[contenteditable]');
      if (!ed) return { ok: false, why: 'no-editor' };
      ed.focus();
      const range = document.createRange();
      range.selectNodeContents(ed);
      const sel = document.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      let execOk = false;
      try { execOk = document.execCommand('insertText', false, ${JSON.stringify(descText)}); } catch {}
      let text = (ed.innerText || ed.textContent || '').trim();
      if (!text) {
        ed.textContent = ${JSON.stringify(descText)};
        ed.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${JSON.stringify(descText)}, inputType: 'insertText' }));
        text = (ed.innerText || ed.textContent || '').trim();
      }
      return { ok: text.length > 0, len: text.length, execOk, head: text.slice(0, 24) };
    `);
    step('填写视频描述', !!(descRes && descRes.ok), { note: `${descRes ? descRes.len : 0} 字 · execCommand=${descRes && descRes.execOk}` });

    // 6. 视频标注 = 含AI生成内容
    const markStep = await shEval(p, `
      ${JS_UTIL}
      ${JS_MARK_SELECT}
      if (!markSelect) return { ok: false, why: 'no-mark-select' };
      const cur = tight(markSelect.textContent);
      if (cur === ${JSON.stringify(AI_MARK)}) return { ok: true, already: true, current: flat(markSelect.textContent) };
      markSelect.scrollIntoView({ block: 'center' });
      markSelect.click();
      return { ok: true, opened: true, current: flat(markSelect.textContent) };
    `);
    if (!markStep || !markStep.ok) {
      soft('视频标注（内容由 AI 生成）', false, { err: JSON.stringify(markStep), note: '发布前必须人工确认' });
    } else if (markStep.already) {
      step('视频标注（内容由 AI 生成）', true, { note: '已是「含AI生成内容」' });
    } else {
      let chosen = null;
      for (let i = 0; i < 14 && !chosen; i += 1) {
        await sleep(500);
        chosen = await shEval(p, `
          ${JS_UTIL}
          const opt = [...sr.querySelectorAll('.mark-tag-option')].filter((e) => isVis(e) && tight(e.textContent) === ${JSON.stringify(AI_MARK)})[0];
          if (!opt) return null;
          opt.click();
          return { clicked: true };
        `);
      }
      await sleep(1200);
      const after = await shEval(p, `
        ${JS_UTIL}
        ${JS_MARK_SELECT}
        return { current: markSelect ? flat(markSelect.textContent) : null };
      `);
      step('视频标注（内容由 AI 生成）', !!(after && after.current === AI_MARK), {
        note: after ? String(after.current) : '',
        err: after && after.current === AI_MARK ? undefined : '没选上',
      });
    }

    // 7. 校验 + 截图（停在发表键前）
    await scrollForm(p, 'top');
    await sleep(700);
    await p.screenshot(path.join(SHOT_DIR, 'channels-post-top.png'));
    await scrollForm(p, 'bottom');
    await sleep(700);
    const beforeShot = path.join(SHOT_DIR, 'publish-channels-before.png');
    await p.screenshot(beforeShot);
    rec.beforeShot = beforeShot;

    const finalState = await shEval(p, `
      ${JS_UTIL}
      ${JS_MARK_SELECT}
      const title = sr.querySelector('input[placeholder*="短标题"]');
      const ed = sr.querySelector('.input-editor');
      const btn = [...sr.querySelectorAll('button')].find((b) => flat(b.textContent) === '发表');
      const cover = [...sr.querySelectorAll('img')].filter(isVis).length;
      return {
        title: title ? title.value : null,
        descLen: ed ? flat(ed.innerText || ed.textContent).length : -1,
        mark: markSelect ? flat(markSelect.textContent) : null,
        publishReady: !!btn && !/_disabled/.test(String(btn.className)) && isVis(btn),
        coverImages: cover,
        hasDraftButton: [...sr.querySelectorAll('button')].some((b) => flat(b.textContent) === '保存草稿'),
      };
    `);
    rec.before = finalState;
    save();

    soft('短标题就位', finalState && finalState.title === copy.title, { note: finalState ? String(finalState.title) : '' });
    soft('描述就位', !!(finalState && finalState.descLen > 0), { note: finalState ? `${finalState.descLen} 字` : '' });
    soft('视频标注就位', !!(finalState && finalState.mark === AI_MARK), { note: finalState ? String(finalState.mark) : '' });
    step('发表按钮可用', !!(finalState && finalState.publishReady), { note: '上传完成、表单校验通过' });

    if (!live) {
      rec.status = 'dry-run';
      rec.stoppedBefore = '点发表';
      save();
      step('停在发表按钮前（dry-run）', true, { note: '没点发表，没保存草稿' });
      return rec;
    }

    // 8. 真发：点「发表」
    const target = await shEval(p, `
      ${JS_UTIL}
      const btn = [...sr.querySelectorAll('button')].find((b) => flat(b.textContent) === '发表' && !/_disabled/.test(String(b.className)));
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      const r = btn.getBoundingClientRect();
      return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
    `);
    if (!target) throw new Error('找不到可用的发表按钮');
    rec.publishAttempted = true;
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await p.send('Input.dispatchMouseEvent', { type, x: target.x, y: target.y, button: 'left', clickCount: 1 });
    }
    step('点击发表', true);
    await sleep(6000);
    const after = await p.eval('({ url: location.href, text: (document.body.innerText || "").slice(0, 500) })').catch(() => null);
    rec.urlAfter = after?.url;
    // 成功提示在 shadow root 里，body.innerText 看不到 → 两层判定：页面提示 / 后台列表出现。
    let submittedBy = null;
    if (/发表成功|发布成功|已发表/.test(after?.text || '')) {
      submittedBy = '页面成功提示';
    } else {
      try {
        await p.navigate('https://channels.weixin.qq.com/platform/post/list');
        await sleep(7000);
        const listText = await p.deepText();
        const needle = String((rec.copy && rec.copy.body) || '').slice(0, 24);
        const shortTitle = String((rec.copy && rec.copy.title) || '');
        if (listText && ((needle && listText.includes(needle)) || (shortTitle && listText.includes(shortTitle)))) {
          submittedBy = '后台列表已出现';
        }
      } catch (error) {
        rec.listCheckError = String(error.message || error).slice(0, 120);
      }
    }
    rec.status = submittedBy ? 'submitted' : 'uncertain';
    rec.submittedBy = submittedBy;
    save();
    step('发表结果', !!submittedBy, {
      note: submittedBy ? `核对通过：${submittedBy}` : undefined,
      err: submittedBy ? undefined : '页面没给明确成功提示、后台列表也没核到，按 uncertain 记，不重试',
      fatal: false,
    });
    return rec;
  } catch (error) {
    rec.status = rec.status === 'dry-run' ? 'dry-run' : rec.publishAttempted ? 'uncertain' : 'failed';
    rec.error = String(error.message || error);
    save();
    await p.screenshot(path.join(SHOT_DIR, 'publish-channels-error.png')).catch(() => {});
    console.error(`${rec.status === 'uncertain' ? '结果不确定（已点过发表键，不重试）' : '失败'}：${rec.error}`);
    process.exitCode = 1;
    return rec;
  } finally {
    save();
    await tab.close();
  }
}

main()
  .then((r) => {
    console.log(`\nstatus=${r.status}${r.error ? ' · ' + r.error : ''}`);
  })
  .catch((error) => {
    rec.status = rec.status === 'dry-run' ? 'dry-run' : rec.publishAttempted ? 'uncertain' : 'failed';
    rec.error = String(error.message || error);
    save();
    console.error(`${rec.status === 'uncertain' ? '结果不确定（已点过发表键）' : '致命'}：${error.message}`);
    process.exitCode = 1;
  })
  // 强制收尾：CDP 的 WebSocket 等句柄不一定释放，事件循环不空就不会退出。
  // cn4.mjs 的 runEngine 等子进程的 close 事件，子进程不退 => 父进程挂死 =>
  // 连跑时后续平台全部停摆（publish-cdp.mjs 末尾同样靠 process.exit 收尾）。
  .finally(() => {
    process.exit(process.exitCode || 0);
  });
