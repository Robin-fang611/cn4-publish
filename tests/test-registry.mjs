import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok, tmpDir } from './_harness.mjs';
import {
  LIVE_STATES,
  appendObservation,
  entries,
  findBlocking,
  getItem,
  itemId,
  loadRegistry,
  saveRegistry,
  summary,
  upsertItem,
} from '../scripts/lib/registry.mjs';
import { OBSERVATIONS, REGISTRY } from '../scripts/lib/paths.mjs';

function base(overrides = {}) {
  return {
    packName: 'p',
    pack: '/tmp/p',
    platform: 'douyin',
    state: 'submitted',
    title: '标题',
    body: '正文',
    publishedAt: new Date().toISOString(),
    ...overrides,
  };
}

test('初始登记簿为空且不崩', () => {
  const registry = loadRegistry();
  eq(registry.items.length, 0);
  eq(summary(registry).total, 0);
});

test('upsert：同包同平台只留一条', () => {
  const registry = loadRegistry();
  upsertItem(registry, base());
  upsertItem(registry, base({ state: 'published' }));
  eq(registry.items.length, 1);
  eq(getItem(registry, 'p', 'douyin').state, 'published');
  saveRegistry(registry);
  eq(loadRegistry().items.length, 1);
});

test('状态机：published 不会被 uncertain/failed 降级', () => {
  const registry = { version: 1, items: [] };
  upsertItem(registry, base({ state: 'submitted' }));
  upsertItem(registry, base({ state: 'published' }));
  upsertItem(registry, base({ state: 'uncertain' }));
  eq(getItem(registry, 'p', 'douyin').state, 'published');
  upsertItem(registry, base({ state: 'failed' }));
  eq(getItem(registry, 'p', 'douyin').state, 'published');
});

test('重发闸：已发/待核/不确定拦，失败放行', () => {
  for (const state of LIVE_STATES) {
    const registry = { version: 1, items: [] };
    upsertItem(registry, base({ state }));
    ok(findBlocking(registry, 'p', 'douyin'), `${state} 应拦截`);
  }
  const failed = { version: 1, items: [] };
  upsertItem(failed, base({ state: 'failed' }));
  eq(findBlocking(failed, 'p', 'douyin'), null);
  eq(findBlocking(failed, 'p', 'channels'), null);
});

test('entries：按平台/天数/条数过滤', () => {
  const registry = { version: 1, items: [] };
  const old = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
  upsertItem(registry, base({ platform: 'douyin', publishedAt: old }));
  for (let i = 0; i < 3; i += 1) upsertItem(registry, base({ packName: `p${i}`, platform: 'xiaohongshu', publishedAt: new Date().toISOString() }));
  saveRegistry(registry);
  eq(entries({ platforms: ['douyin'], days: 7 }).length, 0);
  eq(entries({ platforms: ['xiaohongshu'], days: 7 }).length, 3);
  eq(entries({ platforms: ['xiaohongshu'], days: 7, limit: 2 }).length, 2);
});

test('损坏的 registry.json 当空处理，不崩', () => {
  fs.mkdirSync(path.dirname(REGISTRY), { recursive: true });
  fs.writeFileSync(REGISTRY, '{ broken');
  eq(loadRegistry().items.length, 0);
});

test('observations 追加 JSONL', () => {
  appendObservation({ at: new Date().toISOString(), platform: 'douyin', verdict: 'live' });
  const lines = fs.readFileSync(OBSERVATIONS, 'utf8').trim().split('\n');
  eq(lines.length, 1);
  eq(JSON.parse(lines[0]).verdict, 'live');
});

test('itemId 稳定且可读', () => {
  eq(itemId('p', 'douyin'), 'p::douyin');
});

await done();
