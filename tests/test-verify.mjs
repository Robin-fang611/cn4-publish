import { test, done, eq, ok } from './_harness.mjs';
import { durationToSeconds, matchRows, normalize, similarity } from '../scripts/lib/verify.mjs';

const at = Date.parse('2026-12-01T10:00:00Z');
const row = (over = {}) => ({
  title: '12 秒代码视频：出片不靠抽卡',
  publishedAt: '2026-12-01T10:01:00Z',
  status: '已发布',
  duration: '00:18',
  metrics: { view: 10, like: 1 },
  ...over,
});

test('相似度：标点/空格归一化', () => {
  eq(similarity('12 秒代码视频', '12 秒代码视频！'), 1);
  eq(normalize('《标题》 #话题'), '标题话题');
  ok(similarity('完全不同的内容', '12 秒代码视频') < 0.2);
});

test('时长解析', () => {
  eq(durationToSeconds('00:18'), 18);
  eq(durationToSeconds('01:02:03'), 3723);
  eq(durationToSeconds('bad'), null);
});

test('精确命中：标题+时间+时长', () => {
  const result = matchRows('douyin', [row()], { title: '12 秒代码视频', at, expectedDuration: 18 });
  eq(result.verdict, 'FOUND');
  eq(result.best.metrics.view, 10);
  ok(result.best.minuteDiff <= 10);
});

test('视频号没有短标题：用正文前 60 字命中', () => {
  const result = matchRows('channels', [row({ title: '稳定出片靠管线，不靠抽卡。一条 40 秒的代码视频' })], {
    title: '12 秒代码视频',
    body: '稳定出片靠管线，不靠抽卡。',
    at,
    expectedDuration: 18,
  });
  eq(result.verdict, 'FOUND');
});

test('同名但发布时间差太远：判不了', () => {
  const old = row({ publishedAt: '2026-11-20T10:00:00Z' });
  const result = matchRows('douyin', [old], { title: '12 秒代码视频', at, expectedDuration: 18 });
  eq(result.verdict, 'UNKNOWN');
});

test('时长对不上：可能是同名，未知', () => {
  const result = matchRows('douyin', [row({ duration: '00:40' })], { title: '12 秒代码视频', at, expectedDuration: 18 });
  eq(result.verdict, 'UNKNOWN');
  ok(/时长/.test(result.reason));
});

test('后台没有：NOT_FOUND', () => {
  const result = matchRows('douyin', [], { title: '不存在的标题', at });
  eq(result.verdict, 'NOT_FOUND');
});

test('脏数据不崩：null 标题/时间/指标', () => {
  const rows = [
    { title: null, publishedAt: null, duration: null, metrics: null },
    { title: '12 秒代码视频', publishedAt: 'bad-date', duration: 'bad', metrics: null },
  ];
  const result = matchRows('douyin', rows, { title: '12 秒代码视频', at: null, expectedDuration: 18 });
  ok(['FOUND', 'UNKNOWN', 'NOT_FOUND'].includes(result.verdict));
});

test('没有预期时间也能只靠标题命中', () => {
  const result = matchRows('douyin', [row()], { title: '12 秒代码视频', at: null, expectedDuration: null });
  eq(result.verdict, 'FOUND');
});

test('emoji/中文标题不崩', () => {
  const result = matchRows('xiaohongshu', [row({ title: '🎬 12 秒代码视频' })], { title: '12 秒代码视频', at, expectedDuration: 18 });
  ok(['FOUND', 'UNKNOWN'].includes(result.verdict));
});

await done();
