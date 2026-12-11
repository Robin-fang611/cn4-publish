import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok } from './_harness.mjs';
import { runSpotcheck } from '../scripts/lib/spotcheck.mjs';
import { metricsSeries, readObservations, saveRegistry, upsertItem } from '../scripts/lib/registry.mjs';
import { REPORTS, SPOTCHECKS } from '../scripts/lib/paths.mjs';

function setRegistry(items) {
  const registry = { version: 1, items: [] };
  for (const item of items) upsertItem(registry, item);
  saveRegistry(registry);
}

const now = Date.now();
const hoursAgo = (hours) => new Date(now - hours * 3600 * 1000).toISOString();

function entry(over = {}) {
  return {
    packName: 'p',
    pack: '/tmp/p',
    platform: 'xiaohongshu',
    state: 'published',
    title: '12 秒代码视频',
    body: '稳定出片靠管线',
    publishedAt: new Date().toISOString(),
    duration: 18,
    ...over,
  };
}

function row(over = {}) {
  return {
    title: '12 秒代码视频：出片不靠抽卡',
    publishedAt: new Date().toISOString(),
    status: '已发布',
    duration: '00:18',
    metrics: { view: 100, like: 5 },
    ...over,
  };
}

test('登录失效：P0，不误报内容异常', async () => {
  setRegistry([entry({ platform: 'douyin', packName: 'login' })]);
  const report = await runSpotcheck({
    platforms: ['douyin'],
    fetchListImpl: async () => ({ loginRequired: true, rows: [] }),
  });
  eq(report.summary.severity.P0, 1);
  eq(report.summary.severity.P1, 0);
  ok(report.anomalies.some((item) => item.code === 'login_expired'));
});

test('在架 / 受限 / 不见了 / 零播放：四类判定', async () => {
  setRegistry([
    entry({ platform: 'xiaohongshu', packName: 'live' }),
    entry({ platform: 'bilibili', packName: 'restricted', title: '受限视频' }),
    entry({ platform: 'channels', packName: 'missing', title: '消失的视频', publishedAt: hoursAgo(5) }),
    entry({ platform: 'douyin', packName: 'zero', title: '零播放视频', publishedAt: hoursAgo(30) }),
  ]);
  const rows = {
    xiaohongshu: [row()],
    bilibili: [row({ title: '受限视频', status: '审核中' })],
    channels: [row({ title: '渠道里的其他内容' })],
    douyin: [row({ title: '零播放视频', publishedAt: hoursAgo(30), metrics: { view: 0, like: 0 } })],
  };
  const report = await runSpotcheck({
    platforms: ['xiaohongshu', 'bilibili', 'channels', 'douyin'],
    fetchListImpl: async (platform) => ({ loginRequired: false, rows: rows[platform] || [] }),
  });
  const verdicts = Object.fromEntries(report.results.map((item) => [item.pack, item.verdict]));
  eq(verdicts.live, 'live');
  eq(verdicts.restricted, 'restricted');
  eq(verdicts.missing, 'missing');
  eq(verdicts.zero, 'live');
  eq(report.summary.severity.P1, 2); // restricted + missing
  eq(report.summary.severity.P2, 1); // zero views
  ok(report.anomalies.some((item) => item.code === 'zero_views'));
});

test('解析失败：P1，不把条目判成不见', async () => {
  setRegistry([entry({ platform: 'xiaohongshu', packName: 'parse' })]);
  const report = await runSpotcheck({
    platforms: ['xiaohongshu'],
    fetchListImpl: async () => ({ loginRequired: false, rows: [], parseError: 'selector changed' }),
  });
  eq(report.summary.severity.P1, 1);
  ok(report.anomalies.some((item) => item.code === 'parse_failed'));
});

test('后台 0 行：P1 提示可能改版', async () => {
  setRegistry([entry({ platform: 'xiaohongshu', packName: 'empty' })]);
  const report = await runSpotcheck({
    platforms: ['xiaohongshu'],
    fetchListImpl: async () => ({ loginRequired: false, rows: [] }),
  });
  ok(report.anomalies.some((item) => item.code === 'zero_rows'));
});

test('空登记簿：正常出 0 条报告', async () => {
  setRegistry([]);
  const report = await runSpotcheck({
    platforms: ['xiaohongshu'],
    fetchListImpl: async () => ({ loginRequired: false, rows: [row()] }),
  });
  eq(report.summary.items, 0);
  eq(report.summary.severity.P0, 0);
  ok(fs.existsSync(path.join(REPORTS, 'spotcheck-latest.md')));
  ok(fs.readdirSync(SPOTCHECKS).length > 0);
});

test('抓取抛错：P1，不崩', async () => {
  setRegistry([entry({ platform: 'xiaohongshu', packName: 'boom' })]);
  const report = await runSpotcheck({
    platforms: ['xiaohongshu'],
    fetchListImpl: async () => ({ loginRequired: false, rows: [], error: 'network down' }),
  });
  eq(report.summary.severity.P1, 1);
  ok(report.anomalies.some((item) => item.code === 'capture_failed'));
});

test('空登记簿：后台列表每一行仍写进指标时间序列', async () => {
  setRegistry([]);
  const before = readObservations({ source: 'list' }).length;
  await runSpotcheck({
    platforms: ['xiaohongshu'],
    fetchListImpl: async () => ({
      loginRequired: false,
      rows: [row({ title: '甲', metrics: { view: 10 } }), row({ title: '乙', metrics: { view: 3 } }), row({ title: '无指标', metrics: {} })],
    }),
  });
  const added = readObservations({ source: 'list' }).slice(before);
  eq(added.length, 2); // 没有指标的行不写
  ok(added.every((item) => item.platform === 'xiaohongshu' && item.verdict === 'listed'));
});

test('指标序列：同一条内容多次观测合并，增量 = 最新 − 最早', () => {
  const publishedAt = '2026-12-01T10:00:00.000Z';
  const series = metricsSeries([
    { at: '2026-12-02T02:00:00Z', platform: 'bilibili', title: '丙', publishedAt, metrics: { view: 10, like: 1 } },
    { at: '2026-12-02T12:00:00Z', platform: 'bilibili', title: '丙', publishedAt, metrics: { view: 25, like: 3 } },
    { at: '2026-12-02T12:00:00Z', platform: 'bilibili', title: '丁', publishedAt, metrics: { view: 7 } },
  ]);
  eq(series.length, 2);
  const item = series.find((entry) => entry.title === '丙');
  eq(item.observations, 2);
  eq(item.metrics.view, 25);
  eq(item.delta.view, 15);
  eq(item.delta.like, 2);
});

await done();
