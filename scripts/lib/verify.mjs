/**
 * 后台核对：只读平台创作后台的列表页，判断「这条内容到底在不在、是什么状态」。
 *
 * 口径（沿用 2026-11-17 定下的三条）：
 *   · 时间窗：后台发布时间与预期发布时刻相差 ≤10 分钟算强命中，≤60 分钟算弱命中；
 *   · 标题相似度：bigram ≥ 0.6；视频号列表没有短标题，所以拿正文前 60 字当别名；
 *   · 有时长就用时长当第三票（差 >3 秒不算同一条）。
 *
 * 只读：只导航、读 DOM、截图，不点任何发布/删除按钮。
 */
import fs from 'node:fs';
import path from 'node:path';
import { capturePlatform, PARSERS } from './metrics.mjs';
import { probeMedia, VERIFY_DIR, nowIso, readText } from './paths.mjs';

const WINDOW_STRONG_MIN = 10;
const WINDOW_WEAK_MIN = 60;
const TITLE_MIN = 0.6;

export function normalize(value) {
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

export function similarity(a, b) {
  const left = bigrams(a);
  const right = bigrams(b);
  if (!left.size || !right.size) return 0;
  let hit = 0;
  for (const gram of left) if (right.has(gram)) hit += 1;
  return hit / Math.min(left.size, right.size);
}

export function durationToSeconds(text) {
  const match = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(String(text || '').trim());
  if (!match) return null;
  return match[3] ? Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]) : Number(match[1]) * 60 + Number(match[2]);
}

function pick(item) {
  return {
    title: String(item.row.title).slice(0, 120),
    publishedAt: item.row.publishedAt || null,
    duration: item.row.duration || null,
    status: item.row.status || null,
    postUrl: item.row.postUrl || '',
    titleScore: item.titleScore,
    minuteDiff: item.minuteDiff,
    durationOk: item.durationOk,
    metrics: item.row.metrics || null,
    raw: item.row.raw || null,
  };
}

/**
 * 在已解析的列表行里找目标。返回 {verdict, reason, best, candidates}。
 * verdict: FOUND | NOT_FOUND | UNKNOWN
 */
export function matchRows(platform, rows, { title, body, at, expectedDuration } = {}) {
  const aliases = [title, body ? String(body).slice(0, 60) : ''].filter((value) => value && String(value).trim());
  const scored = rows
    .map((row) => {
      const titleScore = aliases.length ? Math.max(...aliases.map((alias) => similarity(alias, row.title))) : 0;
      let minuteDiff = null;
      let timeScore = 0;
      if (at && row.publishedAt) {
        minuteDiff = Math.round(Math.abs(Date.parse(row.publishedAt) - at) / 60000);
        timeScore = minuteDiff <= WINDOW_STRONG_MIN ? 1 : minuteDiff <= WINDOW_WEAK_MIN ? 0.6 : 0;
      }
      const rowSeconds = durationToSeconds(row.duration);
      const durationOk = expectedDuration && rowSeconds ? Math.abs(rowSeconds - expectedDuration) <= 3 : null;
      const total = (titleScore >= TITLE_MIN ? titleScore * 0.6 : 0) + timeScore * 0.4 - (durationOk === false ? 0.2 : 0);
      return { row, titleScore: Number(titleScore.toFixed(2)), minuteDiff, timeScore, durationOk, total };
    })
    .filter((item) => item.titleScore >= TITLE_MIN || item.timeScore > 0)
    .sort((a, b) => b.total - a.total);

  const best = scored[0] || null;
  if (!best) {
    return {
      verdict: 'NOT_FOUND',
      reason: `后台 ${rows.length} 条里没有时间窗/标题都对得上的`,
      best: null,
      candidates: rows.length,
    };
  }
  const strongTime = best.minuteDiff !== null && best.minuteDiff <= WINDOW_STRONG_MIN;
  const strongTitle = best.titleScore >= 0.8;
  if (best.durationOk === false) {
    return {
      verdict: 'UNKNOWN',
      reason: `标题/时间像，但时长对不上（后台 ${best.row.duration} vs 成片 ${expectedDuration}s）——可能是同名的另一条`,
      best: pick(best),
      candidates: rows.length,
    };
  }
  if (strongTime && strongTitle) {
    return {
      verdict: 'FOUND',
      reason: `后台命中：${String(best.row.title).slice(0, 40)} · 时间差 ${best.minuteDiff} 分钟 · 标题相似度 ${best.titleScore}`,
      best: pick(best),
      candidates: rows.length,
    };
  }
  if (best.titleScore >= TITLE_MIN && (strongTime || best.minuteDiff === null)) {
    return {
      verdict: 'FOUND',
      reason: `标题强命中（相似度 ${best.titleScore}${best.minuteDiff !== null ? `，时间差 ${best.minuteDiff} 分钟` : ''}）`,
      best: pick(best),
      candidates: rows.length,
    };
  }
  const why = best.minuteDiff !== null && best.minuteDiff > WINDOW_WEAK_MIN
    ? `标题像（相似度 ${best.titleScore}），但发布时间差 ${best.minuteDiff} 分钟——可能是同名的旧内容，判不了`
    : `弱命中：标题相似度 ${best.titleScore}、时间差 ${best.minuteDiff} 分钟，不足以判定`;
  return { verdict: 'UNKNOWN', reason: why, best: pick(best), candidates: rows.length };
}

/** 抓一次后台列表并解析。loginRequired 时 rows 为空但原因明确。 */
export async function fetchList(platform, { screenshot = null } = {}) {
  const parser = PARSERS[platform];
  if (!parser) return { platform, loginRequired: false, rows: [], parseError: `没有 ${platform} 解析器`, finalUrl: null };
  let captured;
  try {
    captured = await capturePlatform(platform, { screenshot });
  } catch (error) {
    return { platform, loginRequired: false, rows: [], error: `抓取失败：${String(error.message || error).slice(0, 160)}` };
  }
  let rows = [];
  let parseError = null;
  if (!captured.loginRequired) {
    try {
      rows = parser(captured.text, captured.extra) || [];
    } catch (error) {
      parseError = String(error.message || error).slice(0, 160);
    }
  }
  // 抓取原文存档：解析器改坏时可以离线重跑，不用再打平台
  try {
    fs.mkdirSync(VERIFY_DIR, { recursive: true });
    const stamp = nowIso().replace(/[:.]/g, '-');
    fs.writeFileSync(path.join(VERIFY_DIR, `${platform}-${stamp}.txt`), String(captured.text || '').slice(0, 2_000_000), 'utf8');
  } catch {}
  return {
    platform,
    at: nowIso(),
    loginRequired: !!captured.loginRequired,
    rows,
    parseError,
    finalUrl: captured.finalUrl,
    screenshot,
  };
}

/** 核对一条内容。expectedDuration 可由成片 ffprobe 得到；没有就只靠标题+时间。 */
export async function verifyPlatform(platform, { title, body, at, expectedDuration = null, screenshot = null } = {}) {
  const list = await fetchList(platform, { screenshot });
  if (list.error) return { platform, verdict: 'UNKNOWN', reason: list.error, rows: 0 };
  if (list.loginRequired) {
    return { platform, verdict: 'UNKNOWN', reason: '登录已失效（跳到登录页），无法做后台核对', finalUrl: list.finalUrl, loginRequired: true };
  }
  if (list.parseError) {
    return { platform, verdict: 'UNKNOWN', reason: `列表解析失败：${list.parseError}`, rows: list.rows.length };
  }
  const result = matchRows(platform, list.rows, { title, body, at, expectedDuration });
  return {
    platform,
    ...result,
    rows: list.rows.length,
    finalUrl: list.finalUrl,
    screenshot,
    expectedAt: at ? new Date(at).toISOString() : null,
  };
}

/** 从成片读时长，给核对当第三票。 */
export function videoDuration(file) {
  const probed = probeMedia(file);
  return probed && probed.duration ? Math.round(probed.duration) : null;
}

export function readCapturedText(file) {
  return readText(file);
}
