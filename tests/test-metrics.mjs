import { test, done, eq } from './_harness.mjs';
import { PARSERS } from '../scripts/lib/metrics.mjs';

// 按小红书「数据分析 → 笔记数据」页面 innerText 的真实结构仿写：单元格之间是 \t 行。
const cells = (values) => values.flatMap((value) => ['\t', value]);
const xhsPage = [
  '曝光', '观看', '封面点击率', '点赞', '评论', '收藏', '涨粉', '分享', '人均观看时长', '弹幕', '\t', '操作', '', '',
  '正常发布的一条', '发布于2026-11-16 10:34',
  ...cells(['675', '56', '3.80%', '7', '0', '1', '0', '0', '10s', '0']), '\t', '分析详情', '', '',
  '未通过',
  '被打回的一条', '发布于2026-11-15 21:18', '查看修改建议',
  ...cells(['855', '64', '9.20%', '8', '0', '1', '1', '0', '18s', '0']), '\t', '分析详情', '', '',
].join('\n');

test('小红书：正常行按表头取值', () => {
  const [row] = PARSERS.xiaohongshu(xhsPage);
  eq(row.title, '正常发布的一条');
  eq(row.status, '已发布');
  eq(row.metrics.impression, 675);
  eq(row.metrics.view, 56);
  eq(row.metrics.like, 7);
  eq(row.metrics.avg_watch_sec, 10);
});

test('小红书：「查看修改建议」不占位，未通过状态被识别', () => {
  const row = PARSERS.xiaohongshu(xhsPage)[1];
  eq(row.title, '被打回的一条');
  eq(row.status, '未通过');
  eq(row.metrics.impression, 855);
  eq(row.metrics.view, 64);
  eq(row.metrics.cover_ctr, 0.092);
  eq(row.metrics.like, 8);
  eq(row.metrics.avg_watch_sec, 18);
  eq(row.metrics.danmaku, 0);
});

await done();
