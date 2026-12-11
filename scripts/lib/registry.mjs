/**
 * 发布登记簿：一条内容 × 一个平台 = 一条记录，状态机只向前走。
 *
 * 状态：
 *   submitted  页面走完（发布键点了/列表出现了），还没做后台时间窗核对
 *   published  后台核对命中（verify FOUND）
 *   uncertain  页面走完但后台没核到——不是「没发」，禁止自动重发
 *   failed     明确失败（没点发布/上传失败/登录失效），可以修完再发
 *
 * 同包同平台只留一条主记录；每次动作追加 events.jsonl 留证。
 */
import fs from 'node:fs';
import path from 'node:path';
import { REGISTRY, EVENTS, OBSERVATIONS, PLATFORM_IDS, readJson, writeJson, appendJsonl, nowIso } from './paths.mjs';

export const LIVE_STATES = ['submitted', 'published', 'uncertain'];

export function loadRegistry() {
  const data = readJson(REGISTRY, null);
  if (data && Array.isArray(data.items)) return data;
  return { version: 1, items: [] };
}

export function saveRegistry(registry) {
  writeJson(REGISTRY, { version: 1, updatedAt: nowIso(), items: registry.items });
}

export function itemId(packName, platform) {
  return `${packName}::${platform}`;
}

export function getItem(registry, packName, platform) {
  return registry.items.find((item) => item.id === itemId(packName, platform)) || null;
}

/**
 * 写入一条动作结果。已 published 的记录不会被降级；uncertain 可被后续 FOUND 提升。
 * patch.state 是本次动作的结果。
 */
export function upsertItem(registry, patch) {
  const id = itemId(patch.packName, patch.platform);
  const index = registry.items.findIndex((item) => item.id === id);
  const prev = index >= 0 ? registry.items[index] : null;
  const at = patch.at || nowIso();
  const keepPublished = prev && prev.state === 'published' && patch.state !== 'published';
  const next = {
    ...(prev || { id, packName: patch.packName, pack: patch.pack, platform: patch.platform, firstAttemptAt: at }),
    ...patch,
    id,
    state: keepPublished ? 'published' : patch.state || prev?.state || 'uncertain',
    lastAttemptAt: at,
  };
  if (patch.state === 'published' && !next.publishedAt) next.publishedAt = at;
  if (patch.state === 'submitted' && !next.publishedAt) next.publishedAt = at;
  if (index >= 0) registry.items[index] = next;
  else registry.items.push(next);
  appendJsonl(EVENTS, {
    at,
    pack: patch.packName,
    platform: patch.platform,
    event: 'publish',
    state: next.state,
    reason: patch.reason || null,
    mode: patch.mode || 'live',
  });
  return next;
}

/** 重发闸：同包同平台已有「已发/待核/不确定」就拒绝，除非 force。 */
export function findBlocking(registry, packName, platform) {
  const item = getItem(registry, packName, platform);
  if (!item) return null;
  if (LIVE_STATES.includes(item.state)) return item;
  return null;
}

export function entries({ platforms = PLATFORM_IDS, days = 7, limit = null, reverse = true } = {}) {
  const registry = loadRegistry();
  const since = Date.now() - days * 24 * 3600 * 1000;
  const list = registry.items
    .filter((item) => platforms.includes(item.platform))
    .filter((item) => {
      const at = Date.parse(item.publishedAt || item.lastAttemptAt || item.firstAttemptAt || 0);
      return Number.isFinite(at) && at >= since;
    })
    .sort((a, b) => (reverse ? 1 : -1) * (Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0)));
  if (!limit) return list;
  const counts = {};
  const out = [];
  for (const item of list) {
    counts[item.platform] = counts[item.platform] || 0;
    if (counts[item.platform] >= limit) continue;
    counts[item.platform] += 1;
    out.push(item);
  }
  return out;
}

export function appendObservation(row) {
  appendJsonl(OBSERVATIONS, row);
}

/** 读 observations.jsonl；坏行跳过不抛。 */
export function readObservations({ platforms = PLATFORM_IDS, days = null, source = null } = {}) {
  let text = '';
  try {
    text = fs.readFileSync(OBSERVATIONS, 'utf8');
  } catch {
    return [];
  }
  const since = days ? Date.now() - days * 24 * 3600 * 1000 : null;
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let row;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    if (!row || !platforms.includes(row.platform)) continue;
    if (source && row.source !== source) continue;
    if (since !== null && !(Date.parse(row.at) >= since)) continue;
    rows.push(row);
  }
  return rows;
}

/**
 * 同一条内容（平台 × 标题 × 发布时间）的多次观测归成一条：最新值 + 窗口内增量。
 * 后台给的是累计值，增量 = 最新 − 窗口内最早一次。
 */
export function metricsSeries(observations) {
  const groups = new Map();
  for (const row of observations) {
    if (!row.metrics) continue;
    const key = `${row.platform}::${row.title}::${row.publishedAt || ''}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const items = [];
  for (const rows of groups.values()) {
    rows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
    const first = rows[0];
    const last = rows[rows.length - 1];
    const delta = {};
    for (const [key, value] of Object.entries(last.metrics)) {
      const before = first.metrics[key];
      if (typeof value === 'number' && typeof before === 'number') delta[key] = Number((value - before).toFixed(4));
    }
    items.push({
      platform: last.platform,
      title: last.title,
      publishedAt: last.publishedAt || null,
      status: last.status || null,
      observations: rows.length,
      firstAt: first.at,
      lastAt: last.at,
      metrics: last.metrics,
      delta,
    });
  }
  return items.sort((a, b) => Date.parse(b.publishedAt || 0) - Date.parse(a.publishedAt || 0));
}

export function summary(registry = loadRegistry()) {
  const counts = {};
  for (const item of registry.items) {
    counts[item.state] = (counts[item.state] || 0) + 1;
  }
  return { total: registry.items.length, counts };
}

export function packDirInUse(registry, packName) {
  const item = registry.items.find((entry) => entry.packName === packName && entry.pack);
  return item ? path.dirname(item.pack) : null;
}
