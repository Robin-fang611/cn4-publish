import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok, tmpDir, write, json, makeVideoPack } from './_harness.mjs';
import { buildManifest, loadManifest, manifestDigest, parsePublishMd, validateManifest } from '../scripts/lib/manifest.mjs';
import { findBlocking, itemId, loadRegistry, saveRegistry, upsertItem } from '../scripts/lib/registry.mjs';
import { matchRows } from '../scripts/lib/verify.mjs';

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const random = rng(20261201);
const pick = (list) => list[Math.floor(random() * list.length)];
const strings = ['', '标题', '🎬 代码视频', 'a'.repeat(200), '带\n换行', '带#标签', '《书名》', null, undefined, 123, 'x'.repeat(5000)];

test('模糊：500 份随机 manifest 校验不崩，返回结构稳定', () => {
  const pack = makeVideoPack(tmpDir());
  for (let i = 0; i < 500; i += 1) {
    const manifest = buildManifest(pack);
    for (const platform of Object.keys(manifest.platforms)) {
      manifest.platforms[platform] = {
        title: pick(strings),
        body: pick(strings),
        tags: pick([[], '#a', '#a #b #c #d #e #f #g', null, 42, '中文标签']),
        video: pick(['final.mp4', 'missing.mp4', null, '']),
        cover: pick(['cover.jpg', 'missing.jpg', null]),
        aiLabel: pick([true, false, undefined, 'yes']),
      };
    }
    const validation = validateManifest(pack, manifest);
    ok(Array.isArray(validation.errors));
    ok(Array.isArray(validation.warnings));
    ok(typeof validation.ok === 'boolean');
    const digest = manifestDigest(pack, manifest);
    eq(typeof digest, 'string');
  }
});

test('模糊：300 段随机 publish.md 解析不崩', () => {
  const parts = ['## 标题', '## 正文', '## 标签', '## 抖音', '## 小红书', '## B站', '## 视频号', '- 标题：x', '- 正文：y', '- 标签：#z', '', '普通行', '\r\n', '\uFEFF'];
  for (let i = 0; i < 300; i += 1) {
    const text = Array.from({ length: 30 }, () => pick(parts)).join('\n');
    const parsed = parsePublishMd(text);
    ok(parsed && typeof parsed.base === 'object');
    ok(parsed.perPlatform && typeof parsed.perPlatform === 'object');
  }
});

test('模糊：1000 次登记簿写入，id 唯一且已发不降级', () => {
  const states = ['submitted', 'published', 'uncertain', 'failed'];
  const platforms = ['douyin', 'xiaohongshu', 'bilibili', 'channels'];
  const packs = ['a', 'b', 'c', 'd', 'e'];
  const registry = { version: 1, items: [] };
  const published = new Set();
  for (let i = 0; i < 1000; i += 1) {
    const packName = pick(packs);
    const platform = pick(platforms);
    const state = pick(states);
    upsertItem(registry, {
      packName,
      platform,
      pack: `/tmp/${packName}`,
      state,
      title: pick(strings),
      body: pick(strings),
      publishedAt: pick([new Date().toISOString(), null, 'bad-date', undefined]),
    });
    const id = itemId(packName, platform);
    const item = registry.items.find((row) => row.id === id);
    ok(item, id);
    if (state === 'published') published.add(id);
    if (published.has(id)) eq(item.state, 'published');
    ok(findBlocking(registry, packName, platform) === null || ['submitted', 'published', 'uncertain'].includes(item.state));
  }
  eq(new Set(registry.items.map((row) => row.id)).size, registry.items.length);
});

test('模糊：1000 次 registry 读写往返', () => {
  for (let i = 0; i < 50; i += 1) {
    const registry = { version: 1, items: [] };
    for (let j = 0; j < 20; j += 1) upsertItem(registry, { packName: `p${j}`, pack: '/tmp/p', platform: 'douyin', state: 'submitted', title: `t${j}` });
    saveRegistry(registry);
    const loaded = loadRegistry();
    eq(loaded.items.length, registry.items.length);
  }
});

test('模糊：800 次随机列表行匹配不崩', () => {
  const rowsPool = [
    { title: '12 秒代码视频', publishedAt: '2026-12-01T10:00:00Z', duration: '00:18', metrics: { view: 1 } },
    { title: null, publishedAt: null, duration: null, metrics: null },
    { title: '完全无关', publishedAt: 'bad', duration: 'bad', metrics: {} },
    { title: '🎬🎬🎬', publishedAt: new Date().toISOString(), duration: '00:40', metrics: { view: 0 } },
  ];
  for (let i = 0; i < 800; i += 1) {
    const rows = Array.from({ length: Math.floor(random() * 5) }, () => ({ ...pick(rowsPool) }));
    const result = matchRows(pick(['douyin', 'xiaohongshu', 'bilibili', 'channels']), rows, {
      title: pick(strings.filter((value) => typeof value === 'string')),
      body: pick(strings.filter((value) => typeof value === 'string')),
      at: pick([Date.now(), null, NaN]),
      expectedDuration: pick([18, null, 40]),
    });
    ok(['FOUND', 'NOT_FOUND', 'UNKNOWN'].includes(result.verdict));
  }
});

await done();
