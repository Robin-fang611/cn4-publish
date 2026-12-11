#!/usr/bin/env node
/**
 * 指标采集：把「已发布内容在各平台的表现」抓回来，落成可回溯的时间序列。
 *
 * 只读原则：只打开平台后台的列表页读 DOM，不点发布、不改任何设置。
 * 一次抓取 → 原件存盘（.workbench/metrics/captures/）→ 解析 → 按「内容包 × 平台」归位。
 * 解析器坏了可以离线重跑 `parse`，不用再碰平台（平台改版是常态）。
 *
 * 用法：
 *   node scripts/metrics.mjs collect                 抓全部平台，落盘
 *   node scripts/metrics.mjs collect --platform douyin,bilibili
 *   node scripts/metrics.mjs collect --json          机器可读
 *   node scripts/metrics.mjs show [--pack 2026-11-13-下潜]
 *   node scripts/metrics.mjs due                     哪些包该抓了
 *   node scripts/metrics.mjs parse --platform douyin --file <capture.txt>
 *   node scripts/metrics.mjs bind --pack <包> --platform douyin --row "<平台上的标题>"
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  HOME,
  acquireLock,
  ensureChrome,
  releaseChrome,
  nowIso,
  openTab,
  readJson,
  readText,
  sleep,
  writeJson,
} from './cdp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.CN4_STATE || path.join(HOME, '.agents', 'state', 'cn4-publish');
const WORK = path.join(ROOT, 'metrics');
const CAPTURES = path.join(WORK, 'captures');
const RUNS = path.join(WORK, 'runs.jsonl');
const LOCK = path.join(ROOT, 'locks', 'cdp.lock');
const CHANNEL_LOCK = path.join(ROOT, 'locks', 'channel.lock');

/** 同一平台两次采集的最小间隔（小时）。定时任务每 6 小时跑一次，不会重复落行。 */
const MIN_GAP_HOURS = 3;

/**
 * 发布后的采集计划（施工单 T5）：T+1h / 6h / 24h / 72h / 7d。
 * 每个窗口过了就算「该抓」，抓过就划掉；不看 MIN_GAP，因为 1h 和 6h 之间只隔 5 小时。
 */
const PLAN_HOURS = [1, 6, 24, 72, 168];
const PLAN_TOLERANCE_H = 0.5;

const PLATFORMS = {
  douyin: {
    name: '抖音',
    url: 'https://creator.douyin.com/creator-micro/content/manage',
    loginHint: '跳到 login/passport',
  },
  xiaohongshu: {
    name: '小红书',
    url: 'https://creator.xiaohongshu.com/statistics/data-analysis',
    loginHint: '/login',
  },
  bilibili: {
    name: 'B站',
    url: 'https://member.bilibili.com/york/data-center-web/dataCenter/video',
    loginHint: 'passport.bilibili.com',
  },
  channels: {
    name: '视频号',
    url: 'https://channels.weixin.qq.com/platform/post/list',
    loginHint: 'login',
  },
};

// ── 值解析 ────────────────────────────────────────────────────────────────
const isDash = (v) => /^[-—–]$/.test(String(v || '').trim());

/** "1.3万"→13000，"12.5%"→0.125，"8s"→8，"-"→null。 */
function num(raw) {
  const text = String(raw == null ? '' : raw).trim();
  if (!text || isDash(text)) return null;
  if (text.endsWith('%')) {
    const value = parseFloat(text.slice(0, -1));
    return Number.isFinite(value) ? value / 100 : null;
  }
  if (text.endsWith('s')) {
    const value = parseFloat(text.slice(0, -1));
    return Number.isFinite(value) ? value : null;
  }
  const wan = /^([\d.]+)\s*万$/.exec(text) || /^([\d.]+)万$/.exec(text);
  if (wan) return Math.round(parseFloat(wan[1]) * 10000);
  const yi = /^([\d.]+)\s*亿$/.exec(text);
  if (yi) return Math.round(parseFloat(yi[1]) * 100000000);
  const plain = /^[\d,]+(\.\d+)?$/.exec(text.replace(/,/g, ''));
  if (!plain) return null;
  return parseFloat(text.replace(/,/g, ''));
}

const CN_MONTHS = [];
function parseCnDate(text) {
  const m =
    /(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日(?:\s*(\d{1,2}):(\d{2})(?::(\d{2}))?)?/.exec(
      String(text || ''),
    );
  if (!m) return null;
  const [, y, mo, d, hh, mm, ss] = m;
  // 平台给的是北京时间（本机时区），统一转 UTC 存储
  const local = new Date(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(hh || 0),
    Number(mm || 0),
    Number(ss || 0),
  );
  return Number.isNaN(local.getTime()) ? null : local.toISOString();
}

const lines = (text) =>
  String(text || '')
    .split('\n')
    .map((line) => line.replace(/\u00a0/g, ' ').trim())
    .filter((line) => line.length > 0);

// ── 解析器：每个平台一个，输入正文，输出行 ─────────────────────────────────
// 行结构统一：{ title, publishedAt, status, metrics: {规范键}, raw: {平台原文键} }

const METRIC_ALIASES = {
  douyin: {
    播放: 'view', 点赞: 'like', 评论: 'comment', 分享: 'share', 收藏: 'favorite',
    完播率: 'completion_rate', 划走率: 'swipe_away_rate', '2秒跳出率': 'bounce_2s_rate',
    吸粉量: 'subscribe_delta', 文案展开率: 'expand_rate', 平均浏览图片数: 'avg_images',
    详情页进入率: 'detail_enter_rate',
  },
  xiaohongshu: {
    曝光: 'impression', 观看: 'view', 封面点击率: 'cover_ctr', 点赞: 'like', 评论: 'comment',
    收藏: 'favorite', 涨粉: 'subscribe_delta', 分享: 'share', 人均观看时长: 'avg_watch_sec',
    弹幕: 'danmaku',
  },
  bilibili: {
    播放量: 'view', 游客播放占比: 'guest_view_ratio', 粉丝观看率: 'fans_view_rate',
    涨粉量: 'subscribe_delta', 点赞量: 'like', 评论量: 'comment', 弹幕量: 'danmaku',
    收藏量: 'favorite', 投币量: 'coin', 转发量: 'share', 平均播放进度: 'avg_progress',
  },
  youtube: { 观看次数: 'view', 评论数: 'comment' },
};

function mapMetrics(platform, pairs) {
  const alias = METRIC_ALIASES[platform] || {};
  const metrics = {};
  const raw = {};
  for (const [key, value] of pairs) {
    raw[key] = value;
    const canonical = alias[key];
    if (!canonical) continue;
    const parsed = typeof value === 'number' ? value : num(value);
    if (parsed === null) continue;
    metrics[canonical] = parsed;
  }
  return { metrics, raw };
}

function parseDouyin(text) {
  const all = lines(text);
  const KEYS = new Set(Object.keys(METRIC_ALIASES.douyin));
  const rows = [];
  let buffer = [];
  for (let i = 0; i < all.length; i += 1) {
    const line = all[i];
    if (line === '编辑作品') {
      const titleLines = buffer.filter(
        (item) => !/^\d{1,2}:\d{2}$/.test(item) && !/^\d+张图$/.test(item),
      );
      // 列表里标题固定是一行；buffer 里越靠前的行越是页面导航，只取最后一行的标题
      const row = { title: (titleLines[titleLines.length - 1] || '').trim(), publishedAt: null, status: '', pairs: [] };
      // 卡片上的时长（00:41 这种），核对时当第二条件用
      row.duration = buffer.find((item) => /^\d{1,2}:\d{2}$/.test(item)) || null;
      let j = i + 1;
      // 跳过 设置权限/作品置顶/分享/删除作品
      while (j < all.length && /^(设置权限|作品置顶|取消置顶|分享|删除作品|编辑作品)$/.test(all[j])) j += 1;
      if (j < all.length && /^\d{4}年/.test(all[j])) {
        row.publishedAt = parseCnDate(all[j]);
        j += 1;
      }
      if (j < all.length && /^(已发布|审核中|未通过|仅自己可见|已删除)/.test(all[j])) {
        row.status = all[j];
        j += 1;
      }
      while (j < all.length && !/^\d{1,2}:\d{2}$/.test(all[j]) && !/^\d+张图$/.test(all[j])) {
        const key = all[j];
        if (KEYS.has(key) && j + 1 < all.length) {
          row.pairs.push([key, all[j + 1]]);
          j += 2;
          continue;
        }
        j += 1;
      }
      rows.push(row);
      buffer = [];
      i = j - 1;
      continue;
    }
    buffer.push(line);
  }
  return rows
    .filter((row) => row.title)
    .map((row) => ({
      title: row.title,
      publishedAt: row.publishedAt,
      duration: row.duration || null,
      status: row.status || '已发布',
      ...mapMetrics('douyin', row.pairs),
    }));
}

function parseXiaohongshu(text) {
  const all = lines(text);
  const header = ['曝光', '观看', '封面点击率', '点赞', '评论', '收藏', '涨粉', '分享', '人均观看时长', '弹幕'];
  const rows = [];
  for (let i = 0; i < all.length; i += 1) {
    const dateMatch = /^发布于\s*(\d{4}-\d{1,2}-\d{1,2}\s+\d{1,2}:\d{2})/.exec(all[i]);
    if (!dateMatch) continue;
    const title = all[i - 1] || '';
    // 未通过/审核中的笔记，状态在标题上一行；正常发布的没有这一行
    const status = /^(未通过|审核中|仅自己可见|已删除|违规|限流)/.test(all[i - 2] || '') ? all[i - 2] : '已发布';
    const local = new Date(dateMatch[1].replace(/-/g, '/'));
    const pairs = [];
    const values = [];
    for (let j = i + 1; j < all.length && values.length < header.length; j += 1) {
      if (all[j] === '分析详情') break;
      if (/^发布于/.test(all[j])) break;
      // 「查看修改建议」这类链接夹在数值前面，不占位，否则后面的列整体错一位
      if (num(all[j]) === null && !isDash(all[j])) continue;
      values.push(all[j]);
    }
    header.forEach((key, index) => {
      if (values[index] !== undefined) pairs.push([key, values[index]]);
    });
    rows.push({
      title,
      publishedAt: Number.isNaN(local.getTime()) ? null : local.toISOString(),
      status,
      ...mapMetrics('xiaohongshu', pairs),
    });
  }
  return rows;
}

function parseBilibili(text) {
  const all = lines(text);
  const header = ['播放量', '游客播放占比', '粉丝观看率', '涨粉量', '点赞量', '评论量', '弹幕量', '收藏量', '投币量', '转发量', '平均播放进度'];
  const BADGE = /(最高|最低)$/;
  const rows = [];
  for (let i = 0; i < all.length; i += 1) {
    if (!/^\d{1,2}:\d{2}(:\d{2})?$/.test(all[i])) continue;
    let j = i + 1;
    while (j < all.length && BADGE.test(all[j])) j += 1;
    const title = all[j] || '';
    j += 1;
    if (!/^\d{4}年/.test(all[j] || '')) continue;
    const publishedAt = parseCnDate(all[j]);
    j += 1;
    const values = [];
    while (j < all.length && values.length < header.length) {
      if (/^\d{1,2}:\d{2}(:\d{2})?$/.test(all[j])) break;
      if (/^(高|低|平均)$/.test(all[j])) {
        j += 1; // 强弱标记，跳过，不占位
        continue;
      }
      values.push(all[j].replace(/(高|低)$/, ''));
      j += 1;
    }
    const pairs = [];
    header.forEach((key, index) => {
      if (values[index] !== undefined) pairs.push([key, values[index]]);
    });
    rows.push({ title, publishedAt, duration: all[i], status: '已发布', ...mapMetrics('bilibili', pairs) });
    i = j - 1;
  }
  return rows;
}

const VIS = new Set(['公开', '不公开列出', '私享', '草稿', '不公开']);

function parseYoutube(text) {
  const all = lines(text);
  const rows = [];
  let start = -1;
  for (let i = 0; i < all.length; i += 1) {
    if (!/^\d{1,2}:\d{2}$/.test(all[i])) continue;
    if (start >= 0) {
      const row = youtubeRow(all.slice(start, i));
      if (row) rows.push(row);
    }
    start = i;
  }
  if (start >= 0) {
    const row = youtubeRow(all.slice(start));
    if (row) rows.push(row);
  }
  return rows;
}

function youtubeRow(block) {
  if (block.length < 3) return null;
  const title = block[1] || '';
  const visIndex = block.findIndex((line, index) => index > 1 && VIS.has(line));
  const visibility = visIndex >= 0 ? block[visIndex] : '';
  const dateLine = block.find((line) => /^\d{4}年\d{1,2}月\d{1,2}日$/.test(line));
  const tail = block
    .slice(visIndex >= 0 ? visIndex : 2)
    .filter((line) => /^[\d,.]+$/.test(line));
  const pairs = [];
  if (tail.length >= 1) pairs.push(['观看次数', tail[0]]);
  if (tail.length >= 2) pairs.push(['评论数', tail[1]]);
  return {
    title,
    publishedAt: dateLine ? parseCnDate(dateLine) : null,
    status: visibility || '未知',
    visibility,
    ...mapMetrics('youtube', pairs),
  };
}

/** X 用 DOM 结构化抽取：aria-label 里有准确次数，比正文数字可靠（2026-11-14 实测）。 */
const X_EXTRACT = `(() => {
  const NL = String.fromCharCode(10);
  const out = [];
  for (const article of document.querySelectorAll('article')) {
    const link = article.querySelector('a[href*="/status/"]');
    if (!link) continue;
    const group = [...article.querySelectorAll('[role="group"]')].pop();
    const labels = group
      ? [...group.querySelectorAll('[aria-label]')].map((el) => el.getAttribute('aria-label') || '')
      : [];
    const text = (article.innerText || '').split(NL + NL).join(NL).trim();
    const time = article.querySelector('time');
    out.push({
      href: link.getAttribute('href'),
      text: text.slice(0, 900),
      datetime: time ? time.getAttribute('datetime') : null,
      labels,
    });
  }
  return JSON.stringify(out);
})()`;

const X_META = /^(@|·$|刚刚$|\d+\s*(秒|分钟|小时|天|周)$|\d{1,2}月\d{1,2}日$|\d{4}年\d{1,2}月\d{1,2}日$)/;

/** 从 X 的 aria-label（如「17 次查看。查看帖子分析」）里取次数，放 Node 侧做，避免页面内转义地狱。 */
function xCount(labels, keyword) {
  for (const label of labels || []) {
    if (!label.includes(keyword)) continue;
    const hit = /([\d,.]+)\s*[万wW]?/.exec(label);
    if (hit) return hit[1];
  }
  return null;
}

function parseX(items, account) {
  const rows = [];
  for (const item of items || []) {
    const labels = item.labels || [];
    const body = lines(item.text).filter((line) => !X_META.test(line) && !/^[\d,.]+$/.test(line));
    const metrics = {};
    const reply = xCount(labels, '回复');
    const repost = xCount(labels, '转帖');
    const like = xCount(labels, '喜欢');
    const view = xCount(labels, '查看');
    if (num(reply) !== null) metrics.comment = num(reply);
    if (num(repost) !== null) metrics.share = num(repost);
    if (num(like) !== null) metrics.like = num(like);
    if (num(view) !== null) metrics.view = num(view);
    const candidate = body
      .slice(1)
      .filter((line) => line.length > 4)
      .join(' ');
    rows.push({
      title: (candidate || body[body.length - 1] || '').slice(0, 220),
      postUrl: `https://x.com${item.href}`,
      publishedAt: item.datetime ? new Date(item.datetime).toISOString() : null,
      status: '已发布',
      metrics,
      raw: { ariaLabels: labels, account },
    });
  }
  return rows;
}

/**
 * 视频号后台列表（wujie shadow root 里读出来的正文）。
 * 卡片形状（2026-11-17 实测）：
 *   描述（可能一行/多行）
 *   2026年11月16日 10:37
 *   193 / 1 / 0 / 0 / 1      ← 五个裸数字，页面不给标签
 *   置顶 分享 评论管理 修改描述和封面 可见权限 删除
 * 前三个按「播放 / 点赞 / 评论」映射（与其它平台列表一致），第 4、5 个含义未核实，
 * 只进 raw 并打标，绝不当成规范指标算进曲线。
 */
const CHANNELS_UI = /^(置顶|取消置顶|分享|评论管理|弹幕管理|修改描述和封面|可见权限|删除|发表视频|视频管理|特效创作工具|合集|数据分析|互动管理|视频 \(\d+\)|合集 \(\d+\))$/;

function parseChannels(text) {
  const all = lines(text);
  const rows = [];
  for (let i = 0; i < all.length; i += 1) {
    const dateLine = /^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})$/.exec(all[i]);
    if (!dateLine) continue;
    // 往前收描述（跳过 UI 文案和纯数字）
    const desc = [];
    for (let j = i - 1; j >= 0 && desc.length < 4; j -= 1) {
      const line = all[j];
      if (CHANNELS_UI.test(line) || /^\d+$/.test(line) || /^[\d,.]+万?$/.test(line)) break;
      if (line.length < 4) break;
      desc.unshift(line);
    }
    const publishedAt = parseCnDate(`${dateLine[1]}年${dateLine[2]}月${dateLine[3]}日 ${dateLine[4]}:${dateLine[5]}`);
    // 往后收五个数字
    const nums = [];
    for (let j = i + 1; j < all.length && nums.length < 5; j += 1) {
      if (/^\d{4}年\d{1,2}月\d{1,2}日/.test(all[j])) break;
      if (CHANNELS_UI.test(all[j])) break;
      if (/^[\d,.]+万?$/.test(all[j])) nums.push(all[j]);
      else break;
    }
    if (!desc.length) continue;
    const metrics = {};
    if (num(nums[0]) !== null) metrics.view = num(nums[0]);
    if (num(nums[1]) !== null) metrics.like = num(nums[1]);
    if (num(nums[2]) !== null) metrics.comment = num(nums[2]);
    rows.push({
      title: desc.join(' ').trim().slice(0, 200),
      publishedAt,
      status: '已发布',
      metrics,
      raw: { m1: nums[0], m2: nums[1], m3: nums[2], m4: nums[3], m5: nums[4] },
      note: '视频号列表只给裸数字：1=播放 2=点赞 3=评论，4/5 含义未核实',
    });
  }
  return rows;
}

const PARSERS = {
  douyin: parseDouyin,
  xiaohongshu: parseXiaohongshu,
  bilibili: parseBilibili,
  youtube: parseYoutube,
  channels: parseChannels,
  x: (text, extra) => parseX(extra && extra.items, extra && extra.account),
};

// ── 抓取 ──────────────────────────────────────────────────────────────────
function loginRequired(platform, url) {
  const hints = PLATFORMS[platform].loginHint;
  if (platform === 'channels') return /login|扫码/.test(url) && !/platform\/post/.test(url);
  return String(url || '').includes(hints.split(',')[0]) && !/data|manage|post|videos|studio/i.test(url || '');
}

async function readCookies(page) {
  try {
    await page.send('Network.enable', {}, 6000).catch(() => {});
    const result = await page.send('Network.getAllCookies', {}, 6000);
    return { ok: true, cookies: result?.cookies || [] };
  } catch {
    return { ok: false, cookies: [] };
  }
}

async function capture(platform, { screenshot = null } = {}) {
  const cfg = PLATFORMS[platform];
  // 2026-11-17 修：以前只读 DevToolsActivePort，浏览器一关就是 `fetch failed`。
  // 现在端口不通自己拉起（无头、独立 profile），拉不起来给出可读原因。
  const { port } = await ensureChrome({ label: `metrics:${platform}` });
  const tab = await openTab(port);
  try {
    await tab.page.setUa();
    await tab.page.navigate(cfg.url);
    // 视频号是 wujie 微前端：正文在 shadow root 里，waitText（读 body.innerText）永远读不到，
    // 只能等它挂载完再连 shadow 一起读。
    const text = platform === 'channels'
      ? await (async () => {
          await sleep(7000);
          return tab.page.deepText();
        })()
      : await tab.page.waitText({ minChars: 150, tries: 18 });
    const finalUrl = await tab.page.eval('location.href');
    if (screenshot) await tab.page.screenshot(screenshot).catch(() => false);
    let extra = {};
    if (platform === 'x') {
      const raw = await tab.page.eval(X_EXTRACT).catch(() => null);
      try {
        extra.items = JSON.parse(raw || '[]');
      } catch {
        extra.items = [];
      }
      await sleep(1200);
    }
    if (platform === 'youtube' && !/videos\/upload/.test(String(finalUrl))) {
      // 频道首页拿不到列表时，再往内容页跳一次
      await tab.page.navigate(cfg.url);
      await tab.page.waitText({ minChars: 150, tries: 14 });
    }
    const cookieState = await readCookies(tab.page);
    const hasCookie = (domainPart, names) =>
      cookieState.cookies.some((cookie) => String(cookie.domain || '').includes(domainPart) && names.includes(cookie.name) && cookie.value);
    // 有些平台登录墙不写“登录”字样（B站数据中心给游客显示全 0），用关键 Cookie 做硬判据
    const cookieMissing =
      cookieState.ok &&
      ((platform === 'bilibili' && !hasCookie('bilibili', ['SESSDATA'])) ||
        (platform === 'channels' && !hasCookie('weixin', ['sessionid'])));
    const readable = text.replace(/\s+/g, '');
    const bad =
      // 页面只有标题、没有列表 → 是登录墙，不是「没有数据」
      readable.length < 120 ||
      (platform === 'youtube' && readable.length < 200) ||
      (platform === 'douyin' && /扫码登录|请登录/.test(text)) ||
      (platform === 'xiaohongshu' && /登录/.test(text) && !/数据看板/.test(text)) ||
      // B站登录墙是「账号登录 / 扫码登录」弹层，URL 不一定跳 passport
      (platform === 'bilibili' && /账号登录|扫码登录|密码登录/.test(text) && !/稿件管理|稿件列表|创作中心首页/.test(text)) ||
      (platform === 'channels' && /登录视频号助手|扫码登录/.test(text));
    return {
      platform,
      at: nowIso(),
      url: cfg.url,
      finalUrl,
      text,
      extra,
      loginRequired: !!bad || cookieMissing || (/login|passport|accounts\.google/i.test(String(finalUrl)) && !/studio|manage|data/i.test(String(finalUrl))),
    };
  } finally {
    await tab.close();
  }
}

function saveCapture(result) {
  fs.mkdirSync(CAPTURES, { recursive: true });
  const stamp = result.at.replace(/[:.]/g, '-');
  const file = path.join(CAPTURES, `${result.platform}-${stamp}.txt`);
  fs.writeFileSync(file, result.text || '', 'utf8');
  const keep = fs
    .readdirSync(CAPTURES)
    .filter((name) => name.startsWith(`${result.platform}-`))
    .sort();
  for (const name of keep.slice(0, Math.max(0, keep.length - 20))) {
    fs.rmSync(path.join(CAPTURES, name), { force: true });
  }
  return file;
}

// ── 归位：平台行 → 内容包 ──────────────────────────────────────────────────
function normalize(value) {
  return String(value || '')
    .replace(/[《》「」【】（）()［］\[\]|｜·、，,。.:：!！?？#＃\s"'“”‘’~—\-_*+…]/g, '')
    .toLowerCase();
}

function bigrams(value) {
  const text = normalize(value);
  const grams = new Set();
  for (let i = 0; i < text.length - 1; i += 1) grams.add(text.slice(i, i + 2));
  if (text.length === 1) grams.add(text);
  return grams;
}

function similarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const gram of left) if (right.has(gram)) hit += 1;
  return hit / Math.min(left.size, right.size);
}

function listPacks() {
  const base = path.join(ROOT, 'content');
  try {
    return fs
      .readdirSync(base, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name)
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function packInfo(dir) {
  const packPath = path.join(ROOT, 'content', dir);
  const meta = readJson(path.join(packPath, 'pack.json')) || {};
  const binding = readJson(path.join(packPath, 'data', 'binding.json')) || {};
  const copies = readCopy(path.join(packPath, 'publish.md'));
  const sourceTitle = readText(path.join(packPath, 'source.md'));
  return {
    dir,
    path: packPath,
    title: meta.title || dir,
    meta,
    binding,
    copies,
    source: sourceTitle,
    publish: meta.publish || {},
  };
}

function readCopy(file) {
  const text = readText(file);
  const copies = {};
  if (!text) return copies;
  const NAME_TO_ID = { 抖音: 'douyin', 小红书: 'xiaohongshu', B站: 'bilibili', 视频号: 'channels', X: 'x', YouTube: 'youtube', 公众号: 'wechatmp' };
  let current = null;
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      current = NAME_TO_ID[heading[1].trim()] || null;
      if (current) copies[current] = { title: '', desc: '', tags: '' };
      continue;
    }
    if (!current) continue;
    const field = /^[-*]?\s*(标题|正文|标签)\s*[：:]\s*(.*)$/.exec(line);
    if (!field) continue;
    copies[current][{ 标题: 'title', 正文: 'desc', 标签: 'tags' }[field[1]]] = field[2].trim();
  }
  return copies;
}

function hintKeywords(platform, pack) {
  const copy = pack.copies[platform] || {};
  return [pack.title, copy.title, copy.desc ? copy.desc.slice(0, 40) : '', copy.tags]
    .filter(Boolean)
    .map(String);
}

function publishedAtLocal(pack, platform) {
  const record = pack.publish[platform];
  if (!record || !record.at) return null;
  const time = Date.parse(record.at);
  return Number.isFinite(time) ? time : null;
}

/** 材质：先按已绑定的行标题精确匹配，再按「发布时间 ±6h + 标题相似度」挑。 */
function matchRow(pack, platform, rows) {
  const bound = pack.binding[platform];
  if (bound && bound.rowTitle) {
    const exact = rows.find((row) => normalize(row.title) === normalize(bound.rowTitle));
    if (exact) return { row: exact, how: 'binding', score: 1 };
  }
  const candidates = [];
  const published = publishedAtLocal(pack, platform);
  const hints = hintKeywords(platform, pack);
  for (const row of rows) {
    const score = Math.max(...hints.map((hint) => similarity(hint, row.title)), 0);
    let timeScore = 0;
    if (published && row.publishedAt) {
      const diffHours = Math.abs(Date.parse(row.publishedAt) - published) / 3600000;
      timeScore = diffHours <= 1 ? 1 : diffHours <= 6 ? 0.7 : diffHours <= 30 ? 0.4 : 0;
    }
    const total = score * 0.55 + timeScore * 0.45;
    // 发布时间两边都知道、且差超过 30h（timeScore=0）→ 不靠标题硬绑，避免把旧内容算到新包头上
    if (published && row.publishedAt && timeScore === 0) continue;
    if (score >= 0.25 || timeScore >= 0.4) candidates.push({ row, score, timeScore, total });
  }
  candidates.sort((a, b) => b.total - a.total);
  if (!candidates.length) return { row: null, how: 'none', score: 0 };
  const best = candidates[0];
  const runnerUp = candidates[1];
  const ambiguous = runnerUp && Math.abs(best.total - runnerUp.total) < 0.08;
  return {
    row: best.row,
    how: 'heuristic',
    score: Number(best.total.toFixed(2)),
    ambiguous: !!ambiguous,
  };
}

function lastSnapshotAt(snapshots, platform) {
  let latest = null;
  for (const row of snapshots) {
    if (row.platform !== platform) continue;
    const at = Date.parse(row.ts);
    if (!Number.isFinite(at)) continue;
    if (latest === null || at > latest) latest = at;
  }
  return latest;
}

function readSnapshots(packPath) {
  const file = path.join(packPath, 'data', 'snapshots.jsonl');
  const text = readText(file);
  if (!text) return [];
  return text
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function appendSnapshot(packPath, row) {
  const dir = path.join(packPath, 'data');
  fs.mkdirSync(dir, { recursive: true });
  fs.appendFileSync(path.join(dir, 'snapshots.jsonl'), JSON.stringify(row) + '\n', 'utf8');
}

function writeLatest(packPath) {
  const snapshots = readSnapshots(packPath);
  const latest = {};
  for (const row of snapshots) {
    const current = latest[row.platform];
    if (!current || Date.parse(row.ts) > Date.parse(current.ts)) latest[row.platform] = row;
  }
  writeJson(path.join(packPath, 'data', 'latest.json'), latest);
  return latest;
}

// ── 命令 ──────────────────────────────────────────────────────────────────
/**
 * 采集计划：发布时刻 + PLAN_HOURS，落 data/collect-plan.json。
 * 发布成功后由 publish-all.mjs 调 `node scripts/metrics.mjs register --pack <包> --platform <平台>` 登记，
 * 也可以在这里按 publish.md 里已有的发布记录补登记。
 */
function planFile(packPath) {
  return path.join(packPath, 'data', 'collect-plan.json');
}

function readPlan(packPath) {
  return readJson(planFile(packPath)) || { entries: [] };
}

function registerPlan(packPath, platform, publishedAtMs) {
  const file = planFile(packPath);
  const plan = readPlan(packPath);
  plan.entries = (plan.entries || []).filter((e) => !(e.platform === platform && Math.abs(Date.parse(e.publishedAt) - publishedAtMs) < 60000));
  plan.entries.push({
    platform,
    publishedAt: new Date(publishedAtMs).toISOString(),
    due: PLAN_HOURS.map((h) => ({ h, at: new Date(publishedAtMs + h * 3600000).toISOString(), doneAt: null })),
  });
  writeJson(file, plan);
  return plan;
}

/** 计划里到期未抓的窗口。没有计划就返回 null，让调用方回落到 MIN_GAP 逻辑。 */
function planDue(packPath, snapshots) {
  const plan = readPlan(packPath);
  if (!plan.entries || !plan.entries.length) return null;
  const due = [];
  for (const entry of plan.entries) {
    for (const slot of entry.due || []) {
      const at = Date.parse(slot.at);
      if (!Number.isFinite(at) || Date.now() < at) continue;
      if (slot.doneAt) continue;
      // 该窗口之后有没有抓到过快照？抓到就算 done
      const after = snapshots.some((row) => row.platform === entry.platform && Date.parse(row.ts) >= at - PLAN_TOLERANCE_H * 3600000);
      if (after) {
        slot.doneAt = new Date().toISOString();
        continue;
      }
      due.push({ platform: entry.platform, stepH: slot.h, dueAt: slot.at, fromPlan: true });
    }
  }
  return due;
}

function shouldCollect(pack) {
  const targets = Object.keys(pack.publish).filter((id) => pack.publish[id] && pack.publish[id].status);
  if (!targets.length) return [];
  const snapshots = readSnapshots(pack.path);
  const planned = planDue(pack.path, snapshots);
  // 没有采集计划的平台按 MIN_GAP 兜底（2026-11-17 补：以前只要「有计划」就只看计划，
  // 计划里没有的平台会被永远跳过——视频号就是这么一直采不到的）。
  const due = [];
  for (const platform of targets) {
    const published = publishedAtLocal(pack, platform);
    if (!published) continue;
    const ageHours = (Date.now() - published) / 3600000;
    const last = lastSnapshotAt(snapshots, platform);
    const gapHours = last === null ? Infinity : (Date.now() - last) / 3600000;
    if (gapHours >= MIN_GAP_HOURS) {
      due.push({ platform, ageHours: Number(ageHours.toFixed(1)), lastAt: last ? new Date(last).toISOString() : null });
    }
  }
  if (planned && planned.length) {
    // 计划模式下，同一平台只报最近一个到期窗口
    const byPlatform = new Map();
    for (const item of planned) {
      const prev = byPlatform.get(item.platform);
      if (!prev || item.stepH < prev.stepH) byPlatform.set(item.platform, item);
    }
    const fromPlan = [...byPlatform.values()].map((item) => ({
      platform: item.platform,
      ageHours: Number(((Date.now() - Date.parse(item.dueAt)) / 3600000 + item.stepH).toFixed(1)),
      lastAt: null,
      stepH: item.stepH,
      dueAt: item.dueAt,
      fromPlan: true,
    }));
    // 计划外的平台补进来（同一个平台不重复）
    const seen = new Set(fromPlan.map((item) => item.platform));
    return [...fromPlan, ...due.filter((item) => !seen.has(item.platform))];
  }
  return due;
}

async function collect(options) {
  const only = options.platforms && options.platforms.length ? options.platforms : null;
  const targetPacks = listPacks()
    .map(packInfo)
    .filter((pack) => (options.pack ? pack.dir === options.pack : true))
    .filter((pack) => Object.keys(pack.publish).length > 0);
  const needed = new Set();
  for (const pack of targetPacks) for (const due of shouldCollect(pack)) needed.add(due.platform);
  const platforms = only || [...needed];
  if (!platforms.length) return { ok: true, message: '没有到采集时点的内容', results: [], platforms: [] };

  const release = acquireLock(LOCK, { label: 'metrics' });
  const results = [];
  try {
    for (const platform of platforms) {
      if (readText(CHANNEL_LOCK).trim()) {
        results.push({ platform, ok: false, status: 'skipped', error: '发布通道正在跑，串行排队' });
        continue;
      }
      try {
        // 单平台硬超时：Google 登录页在无头里偶发卡住，会把整轮 cron 拖到十几分钟。
        // 宁可记一条「超时」，也不让一个平台拖死整轮采集。
        const captureResult = await Promise.race([
          capture(platform),
          new Promise((_, reject) => setTimeout(() => reject(new Error('采集超时（120s）：页面没能在限时内稳定下来')), 120000)),
        ]);
        const file = saveCapture(captureResult);
        const parser = PARSERS[platform];
        let rows = [];
        let parseError = null;
        if (parser) {
          try {
            rows = parser(captureResult.text, captureResult.extra) || [];
          } catch (error) {
            parseError = String(error.message || error);
          }
        } else {
          parseError = '该平台暂无解析器';
        }
        writeJson(path.join(WORK, `${platform}.json`), {
          at: captureResult.at,
          url: captureResult.url,
          finalUrl: captureResult.finalUrl,
          loginRequired: captureResult.loginRequired,
          capture: path.relative(ROOT, file),
          rowCount: rows.length,
          rows,
          parseError,
        });
        results.push({
          platform,
          ok: !captureResult.loginRequired && !parseError,
          status: captureResult.loginRequired ? 'login_required' : parseError ? 'parse_error' : 'ok',
          rows: rows.length,
          finalUrl: captureResult.finalUrl,
          capture: path.relative(ROOT, file),
          // 登录失效时真正的错因是「没登录」，不是「没解析器」——别把两件事混成一句
          error: captureResult.loginRequired ? '登录已失效（页面跳到登录页），需要重新扫码登录' : parseError,
        });
        // 归位
        for (const pack of targetPacks) {
          if (!pack.publish[platform] || !pack.publish[platform].status) continue;
          const matched = matchRow(pack, platform, rows);
          if (!matched.row) {
            const owner = results[results.length - 1];
            owner.warnings = owner.warnings || [];
            owner.warnings.push(`${pack.dir}：后台 ${rows.length} 行里没找到对应内容（未测，不是 0）`);
            continue;
          }
          // 两条候选分数太接近时宁可不落：绑错一次，后面每一轮都会把别人的播放记到这个包头上。
          if (matched.ambiguous) {
            const owner = results[results.length - 1];
            owner.warnings = owner.warnings || [];
            owner.warnings.push(`${pack.dir}：标题/时间有两个分数接近的候选，未落快照（先 metrics bind 人工确认）`);
            continue;
          }
          const snapshots = readSnapshots(pack.path);
          const published = publishedAtLocal(pack, platform);
          const ageHours = published ? (Date.now() - published) / 3600000 : 0;
          const last = lastSnapshotAt(snapshots, platform);
          if (!options.force && last !== null && (Date.now() - last) / 3600000 < MIN_GAP_HOURS) continue;
          const row = {
            ts: nowIso(),
            pack: pack.dir,
            platform,
            kind: options.force ? 'manual' : 'auto',
            ageHours: Number(ageHours.toFixed(1)),
            publishedAt: matched.row.publishedAt || null,
            title: matched.row.title,
            postUrl: matched.row.postUrl || '',
            match: { how: matched.how, score: matched.score, ambiguous: !!matched.ambiguous },
            metrics: matched.row.metrics,
            raw: matched.row.raw,
            status: 'ok',
          };
          appendSnapshot(pack.path, row);
          if (matched.how === 'heuristic') {
            writeJson(path.join(pack.path, 'data', 'binding.json'), {
              ...pack.binding,
              [platform]: {
                rowTitle: matched.row.title,
                postUrl: matched.row.postUrl || '',
                boundAt: nowIso(),
                score: matched.score,
                ambiguous: !!matched.ambiguous,
              },
            });
          }
          writeLatest(pack.path);
        }
      } catch (error) {
        results.push({ platform, ok: false, status: 'error', error: String(error.message || error) });
      }
    }
  } finally {
    release();
    releaseChrome();
  }
  const run = { at: nowIso(), results: results.map(({ platform, status, rows, error, warnings }) => ({ platform, status, rows, error, warnings: warnings || [] })) };
  fs.mkdirSync(WORK, { recursive: true });
  fs.appendFileSync(RUNS, JSON.stringify(run) + '\n', 'utf8');
  const failed = results.filter((row) => !row.ok && row.status !== 'skipped');
  const skipped = results.filter((row) => row.status === 'skipped');
  // 「全平台失败」= 至少跑过一个平台，且没有一个成功（跳过的不算成败）
  const allFailed = results.length > 0 && failed.length === results.length && skipped.length === 0;
  const ok = failed.length === 0;
  await trackHealth(results);
  // 运行回执：audit / sm status 读它，不看 launchctl 也不看 cron.log 的自述
  const lastRunFile = path.join(WORK, 'last-run.json');
  const prevRun = readJson(lastRunFile) || {};
  const history = Array.isArray(prevRun.history) ? prevRun.history : [];
  history.push({ at: run.at, source: process.env.SM_SOURCE || 'manual', ok, allFailed, failed: failed.length, total: results.length });
  writeJson(lastRunFile, {
    at: run.at,
    source: process.env.SM_SOURCE || 'manual',
    ok,
    allFailed,
    failed: failed.length,
    total: results.length,
    skipped: skipped.length,
    results: run.results,
    // 只留最近 20 轮，方便事后看「定时任务到底还活着没」
    history: history.slice(-20),
  });
  return { ok, allFailed, failed: failed.length, at: run.at, results };
}

/**
 * 采集健康度：连续失败计数 + 连续 3 轮同一平台失败就推一次飞书。
 * 2026-11-17 修：以前失败了也写 `collect done exit=0`，cron.log 里看着一切正常。
 */
async function trackHealth(results) {
  const file = path.join(WORK, 'health.json');
  const health = readJson(file) || {};
  const now = nowIso();
  let alert = null;
  for (const row of results) {
    if (row.status === 'skipped') continue;
    const entry = health[row.platform] || { consecutiveFail: 0, lastError: null, lastOkAt: null, lastFailAt: null, alertedAt: null };
    if (row.ok) {
      entry.consecutiveFail = 0;
      entry.lastOkAt = now;
      entry.lastError = null;
      entry.alertedAt = null;
    } else {
      entry.consecutiveFail = (entry.consecutiveFail || 0) + 1;
      entry.lastFailAt = now;
      entry.lastError = String(row.error || row.status || '未知错误').slice(0, 300);
      if (entry.consecutiveFail >= 3) {
        const lastAlert = entry.alertedAt ? Date.parse(entry.alertedAt) : 0;
        if (!lastAlert || Date.now() - lastAlert > 12 * 3600 * 1000) {
          entry.alertedAt = now;
          alert = entry;
        }
      }
    }
    health[row.platform] = entry;
  }
  writeJson(file, health);
  if (alert) {
    const name = PLATFORMS[Object.keys(health).find((key) => health[key] === alert)]?.name || '';
    const loginIssue = /登录/.test(alert.lastError || '');
    const text = [
      `⚠️ 采集连续失败 ${alert.consecutiveFail} 轮：${name}`,
      `错误：${alert.lastError}`,
      loginIssue ? '要你动手：在电脑上重新扫码登录（其他都不用管）。' : '这不是"没数据"，是抓不到。跑 node scripts/audit.mjs 看哪一环断了。',
      `最近成功：${alert.lastOkAt ? String(alert.lastOkAt).slice(0, 16).replace('T', ' ') : '从未'}`,
    ].join('\n');
    fs.appendFileSync(path.join(WORK, 'audit.log'), JSON.stringify({ at: nowIso(), event: 'COLLECT_ALERT', platform: name, consecutiveFail: alert.consecutiveFail, error: alert.lastError, text }) + '\n');
  }
}

function show(options) {
  const packs = listPacks()
    .map(packInfo)
    .filter((pack) => (options.pack ? pack.dir === options.pack : true));
  const out = [];
  for (const pack of packs) {
    const snapshots = readSnapshots(pack.path);
    if (!snapshots.length && !options.all) continue;
    const latest = {};
    for (const row of snapshots) {
      const current = latest[row.platform];
      if (!current || Date.parse(row.ts) > Date.parse(current.ts)) latest[row.platform] = row;
    }
    out.push({ dir: pack.dir, title: pack.title, latest, count: snapshots.length });
  }
  return out;
}

/** 打印某包的采集计划（T+1h/6h/24h/72h/7d）与完成情况。 */
function cmdPlan(options) {
  const dir = String(options.pack || '');
  if (!dir) throw new Error('要 --pack <内容包目录名>');
  const pack = packInfo(dir);
  const plan = readPlan(pack.path);
  const snapshots = readSnapshots(pack.path);
  if (!plan.entries || !plan.entries.length) {
    console.log(`（${dir} 还没有登记采集计划：发布成功后跑 metrics.mjs register）`);
    return;
  }
  for (const entry of plan.entries) {
    const got = snapshots.filter((row) => row.platform === entry.platform).map((row) => Date.parse(row.ts));
    console.log(`${PLATFORMS[entry.platform] ? PLATFORMS[entry.platform].name : entry.platform}  发布 ${entry.publishedAt}`);
    for (const slot of entry.due || []) {
      const at = Date.parse(slot.at);
      const hit = got.some((ts) => ts >= at - PLAN_TOLERANCE_H * 3600000);
      const state = hit ? '✓ 已抓' : Date.now() >= at ? '! 到期未抓' : '· 还没到';
      console.log(`  T+${String(slot.h).padStart(3)}h  ${slot.at.slice(5, 16).replace('T', ' ')}  ${state}`);
    }
  }
}

function due() {
  return listPacks()
    .map(packInfo)
    .filter((pack) => Object.keys(pack.publish).length > 0)
    .map((pack) => ({ pack: pack.dir, title: pack.title, due: shouldCollect(pack) }))
    .filter((item) => item.due.length > 0);
}

function bind(options) {
  const pack = packInfo(String(options.pack || ''));
  if (!pack.meta || !pack.meta.title) throw new Error('内容包不存在');
  const platform = String(options.platform || '');
  if (!PLATFORMS[platform]) throw new Error('未知平台');
  const rowTitle = String(options.row || '');
  if (!rowTitle) throw new Error('要给 --row 平台上的标题');
  const binding = { ...pack.binding, [platform]: { rowTitle, boundAt: nowIso(), manual: true } };
  writeJson(path.join(pack.path, 'data', 'binding.json'), binding);
  return binding;
}

const argv = process.argv.slice(2);
const cmd = argv[0] || 'show';
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, fallback = null) => {
  const index = argv.indexOf(`--${name}`);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};

async function main() {
  if (cmd === 'collect') {
    const platforms = opt('platform') ? String(opt('platform')).split(',').map((s) => s.trim()).filter(Boolean) : null;
    const result = await collect({ platforms, pack: opt('pack'), force: flag('force') });
    if (flag('json')) console.log(JSON.stringify(result, null, 2));
    console.log(`采集 ${result.at || ''}`);
    for (const row of result.results) {
      const icon = row.ok ? '✓' : row.status === 'skipped' ? '·' : '!';
      console.log(`  ${icon} ${PLATFORMS[row.platform] ? PLATFORMS[row.platform].name : row.platform}  ${row.status}${row.rows ? ` ${row.rows} 行` : ''}${row.error ? `  ${row.error}` : ''}`);
    }
    if (!result.results.length) console.log(`  ${result.message || '无事可做'}`);
    // 2026-11-17：采集不再「失败也 exit 0」。全平台失败 → 非零退出，cron 才看得见。
    if (result.allFailed) {
      console.error(`采集失败：${result.failed}/${result.results.length} 个平台全部抓取失败（不是"没数据"）`);
      process.exitCode = 1;
    } else if (result.ok === false) {
      console.error(`采集部分失败：${result.failed}/${result.results.length} 个平台失败`);
      process.exitCode = 1;
    }
    return;
  }
  if (cmd === 'show') {
    const data = show({ pack: opt('pack'), all: flag('all') });
    if (flag('json')) return console.log(JSON.stringify(data, null, 2));
    if (!data.length) return console.log('还没有任何快照。先跑 node scripts/metrics.mjs collect');
    for (const pack of data) {
      console.log(`\n《${pack.title}》 ${pack.dir}  （${pack.count} 条快照）`);
      for (const [platform, row] of Object.entries(pack.latest)) {
        const name = PLATFORMS[platform] ? PLATFORMS[platform].name : platform;
        const m = row.metrics || {};
        const bits = ['view', 'like', 'comment', 'share', 'favorite']
          .filter((key) => m[key] !== undefined)
          .map((key) => `${key}=${m[key]}`);
        console.log(`  ${name.padEnd(4)} ${String(row.kind || '').padEnd(6)} ${String(row.ageHours).padStart(5)}h  ${bits.join(' ') || '（无规范指标）'}`);
      }
    }
    return;
  }
  if (cmd === 'register') {
    const dir = String(opt('pack') || '');
    const platform = String(opt('platform') || '');
    if (!dir || !PLATFORMS[platform]) throw new Error('用法：register --pack <包> --platform <平台> [--at ISO]');
    const pack = packInfo(dir);
    const at = opt('at') ? Date.parse(opt('at')) : Date.now();
    registerPlan(pack.path, platform, at);
    console.log(`已登记采集计划：${dir} × ${platform} 起算 ${new Date(at).toISOString()}`);
    for (const h of PLAN_HOURS) console.log(`  T+${h}h → ${new Date(at + h * 3600000).toISOString()}`);
    return;
  }
  if (cmd === 'plan') {
    cmdPlan({ pack: opt('pack') });
    return;
  }
  if (cmd === 'due') {
    const data = due();
    if (flag('json')) return console.log(JSON.stringify(data, null, 2));
    if (!data.length) return console.log('没有到采集时点的内容');
    for (const item of data) console.log(`${item.pack}  ${item.due.map((d) => `${d.platform}(已发${d.ageHours}h)`).join(' ')}`);
    return;
  }
  if (cmd === 'parse') {
    const platform = String(opt('platform') || '');
    const file = String(opt('file') || '');
    if (!PARSERS[platform]) throw new Error('未知平台或无解析器');
    const text = readText(file);
    if (!text) throw new Error('抓取原件为空');
    const rows = PARSERS[platform](text, {}) || [];
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  if (cmd === 'bind') {
    console.log(JSON.stringify(bind({ pack: opt('pack'), platform: opt('platform'), row: opt('row') }), null, 2));
    return;
  }
  console.log('用法：collect | show | due | parse | bind');
}

// 只在「被当脚本跑」时执行；被 import（verify.mjs 复用解析器）时不跑 main。
const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  main().catch((error) => {
    console.error(`失败：${error.message || error}`);
    process.exit(1);
  });
}

// 供 verify.mjs / publish-all.mjs 复用（后台核对只读同一套解析器，不另写一份）
export { PLATFORMS, PARSERS, capture as capturePlatform, lines as splitLines };
