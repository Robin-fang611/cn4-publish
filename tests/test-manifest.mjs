import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok, deepEq, tmpDir, write, json, makeVideoPack } from './_harness.mjs';
import {
  buildManifest,
  charLen,
  loadManifest,
  manifestDigest,
  parsePublishMd,
  tagsToEngineString,
  tagList,
  validateManifest,
} from '../scripts/lib/manifest.mjs';

test('parsePublishMd：studio 单份文案', () => {
  const parsed = parsePublishMd('# 包\n\n## 标题\n12 秒代码视频\n\n## 正文\n第一段。\n第二段。\n\n## 标签\n#AI #代码\n');
  eq(parsed.base.title, '12 秒代码视频');
  eq(parsed.base.body, '第一段。\n第二段。');
  eq(parsed.base.tags, '#AI #代码');
});

test('parsePublishMd：旧的四平台分节', () => {
  const parsed = parsePublishMd('## 抖音\n- 标题：抖音标题\n- 正文：第一行\n第二行\n- 标签：#a #b\n## 视频号\n- 标题：视频号标题\n- 正文：正文\n');
  eq(parsed.perPlatform.douyin.title, '抖音标题');
  eq(parsed.perPlatform.douyin.body, '第一行\n第二行');
  eq(parsed.perPlatform.channels.title, '视频号标题');
});

test('charLen 按码点计数：emoji 算 1', () => {
  eq(charLen('🎬'), 1);
  eq(charLen('中文abc'), 5);
  eq(charLen('👨‍👩‍👧'), 5); // ZWJ 组合按码点，平台侧同样按字符数
});

test('标签归一化：数组/逗号/带井号', () => {
  eq(tagsToEngineString(['AI', '#代码', '  ']), '#AI #代码');
  eq(tagsToEngineString('AI, 代码，工具'), '#AI #代码 #工具');
  eq(tagsToEngineString('#AI #代码'), '#AI #代码');
  deepEq(tagList('#AI  #代码'), ['#AI', '#代码']);
});

test('buildManifest：按画幅挑变体，四平台各就位', () => {
  const pack = makeVideoPack(tmpDir());
  write(path.join(pack, 'final-916.mp4'));
  write(path.join(pack, 'final-34.mp4'));
  write(path.join(pack, 'final-169.mp4'));
  write(path.join(pack, 'cover-916.jpg'));
  write(path.join(pack, 'cover-34.jpg'));
  write(path.join(pack, 'cover-169.jpg'));
  const manifest = buildManifest(pack);
  eq(manifest.platforms.douyin.video, 'final-916.mp4');
  eq(manifest.platforms.xiaohongshu.video, 'final-34.mp4');
  eq(manifest.platforms.bilibili.video, 'final-169.mp4');
  eq(manifest.platforms.channels.video, 'final-916.mp4');
  const validation = validateManifest(pack, manifest);
  ok(validation.ok, validation.errors.map((row) => row.message).join('；'));
});

test('validate：视频号 17 字标题被拦', () => {
  const pack = makeVideoPack(tmpDir(), { title: '一二三四五六七八九十一二三四五六七' });
  const manifest = buildManifest(pack);
  const validation = validateManifest(pack, manifest, { platforms: ['channels'] });
  eq(validation.ok, false);
  ok(validation.errors.some((row) => /超过/.test(row.message)));
});

test('validate：缺成片 / 缺封面 / 关 AI 声明', () => {
  const pack = makeVideoPack(tmpDir());
  fs.rmSync(path.join(pack, 'final.mp4'));
  fs.rmSync(path.join(pack, 'cover.jpg'));
  const manifest = buildManifest(pack);
  manifest.platforms.channels.aiLabel = false;
  const validation = validateManifest(pack, manifest, { platforms: ['channels'] });
  ok(validation.errors.some((row) => /成片不存在/.test(row.message)));
  ok(validation.errors.some((row) => /AI 声明/.test(row.message)));
  ok(validation.warnings.some((row) => /封面/.test(row.message)));
});

test('validate：占位符与标签超限', () => {
  const pack = makeVideoPack(tmpDir(), { title: 'TODO 标题', tags: '#a #b #c #d #e #f' });
  const manifest = buildManifest(pack);
  const validation = validateManifest(pack, manifest, { platforms: ['douyin'] });
  ok(validation.errors.some((row) => /占位符/.test(row.message)));
  ok(validation.errors.some((row) => /标签/.test(row.message)));
});

test('loadManifest：cn4.json 平台字段留空继承顶层', () => {
  const pack = makeVideoPack(tmpDir(), { title: '顶层标题', body: '顶层正文', tags: '#顶层' });
  json(path.join(pack, 'cn4.json'), {
    version: 1,
    title: '顶层标题',
    body: '顶层正文',
    tags: '#顶层',
    platforms: { douyin: {}, channels: { title: '视频号标题' } },
  });
  const manifest = loadManifest(pack);
  eq(manifest.platforms.douyin.title, '顶层标题');
  eq(manifest.platforms.channels.title, '视频号标题');
  eq(manifest.platforms.channels.body, '顶层正文');
});

test('loadManifest：显式空字符串会覆盖顶层并被校验拦下', () => {
  const pack = makeVideoPack(tmpDir());
  json(path.join(pack, 'cn4.json'), { version: 1, title: '顶层', body: '正文', platforms: { douyin: { title: '' } } });
  const manifest = loadManifest(pack);
  eq(manifest.platforms.douyin.title, '');
  const validation = validateManifest(pack, manifest, { platforms: ['douyin'] });
  eq(validation.ok, false);
});

test('loadManifest：损坏的 cn4.json 会抛错（CLI 负责打印）', () => {
  const pack = makeVideoPack(tmpDir());
  write(path.join(pack, 'cn4.json'), '{ not json');
  let threw = false;
  try {
    loadManifest(pack);
  } catch {
    threw = true;
  }
  ok(threw);
});

test('manifestDigest：文案变化即变化，素材不变时稳定', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  const first = manifestDigest(pack, manifest);
  const second = manifestDigest(pack, buildManifest(pack));
  eq(first, second);
  manifest.platforms.douyin.title = '改过的标题';
  ok(manifestDigest(pack, manifest) !== first);
});

test('路径含空格/中文也能推导', () => {
  const base = path.join(tmpDir(), '中文 目录');
  const pack = makeVideoPack(base);
  const manifest = buildManifest(pack);
  eq(manifest.platforms.douyin.video, 'final.mp4');
  eq(manifest.platforms.douyin.cover, 'cover.jpg');
});

await done();
