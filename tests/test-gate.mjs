import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok, throws, tmpDir, write, json, makeVideoPack } from './_harness.mjs';
import { buildManifest } from '../scripts/lib/manifest.mjs';
import {
  assertLiveReady,
  confirmFile,
  findQa,
  qaGate,
  readConfirm,
  revokeConfirm,
  writeConfirm,
} from '../scripts/lib/gate.mjs';

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('qaGate：缺 qa.json 拦截', () => {
  const pack = makeVideoPack(tmpDir());
  fs.rmSync(path.join(pack, 'work', 'qa.json'));
  const result = qaGate(pack, buildManifest(pack));
  eq(result.ok, false);
  ok(/没有 qa.json/.test(result.reason));
});

test('qaGate：FAIL 拦截，PASS 放行', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  eq(qaGate(pack, manifest).ok, true);
  json(path.join(pack, 'work', 'qa.json'), { status: 'PASS', createdAt: new Date().toISOString(), checks: [{ id: 'x', level: 'FAIL' }] });
  eq(qaGate(pack, manifest).ok, false);
});

test('qaGate：成片在 QA 之后改过要重跑', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(pack, 'final.mp4'), future, future);
  const result = qaGate(pack, manifest);
  eq(result.ok, false);
  ok(/QA 之后改过/.test(result.reason));
});

test('qaGate：画幅变体晚于 QA 不算改过', () => {
  const pack = makeVideoPack(tmpDir());
  write(path.join(pack, 'final-916.mp4'));
  const manifest = buildManifest(pack);
  const future = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(pack, 'final-916.mp4'), future, future);
  eq(qaGate(pack, manifest).ok, true);
});

test('findQa：支持 work/qa.json 与根目录 qa.json', () => {
  const pack = makeVideoPack(tmpDir());
  eq(path.basename(findQa(pack)), 'qa.json');
  fs.rmSync(path.join(pack, 'work', 'qa.json'));
  json(path.join(pack, 'qa.json'), { status: 'PASS', checks: [{ level: 'PASS' }] });
  eq(findQa(pack), path.join(pack, 'qa.json'));
});

test('confirm：写入后可读，改文案即失效', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  writeConfirm(pack, manifest, { platforms: ['xiaohongshu'], ttlHours: 1 });
  eq(readConfirm(pack, manifest).ok, true);
  eq(readConfirm(pack, manifest, { platforms: ['xiaohongshu'] }).ok, true);
  const outOfScope = readConfirm(pack, manifest, { platforms: ['channels'] });
  eq(outOfScope.ok, false);
  ok(/只覆盖/.test(outOfScope.reason));
  manifest.platforms.xiaohongshu.title = '改过的标题';
  const changed = readConfirm(pack, manifest);
  eq(changed.ok, false);
  ok(/改过/.test(changed.reason));
});

test('confirm：过期令牌拒绝', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  writeConfirm(pack, manifest, { ttlHours: -1 });
  const result = readConfirm(pack, manifest);
  eq(result.ok, false);
  ok(/过期/.test(result.reason));
});

test('confirm：损坏的 expiresAt 必须拒绝（不能当成永久有效）', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  writeConfirm(pack, manifest, { ttlHours: 1 });
  const token = readJson(confirmFile(pack));
  token.expiresAt = 'not-a-date';
  json(confirmFile(pack), token);
  const result = readConfirm(pack, manifest);
  eq(result.ok, false);
});

test('confirm：损坏的令牌文件拒绝', () => {
  const pack = makeVideoPack(tmpDir());
  write(confirmFile(pack), '{ broken');
  const result = readConfirm(pack, buildManifest(pack));
  eq(result.ok, false);
});

test('confirm：revoke 后失效', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  writeConfirm(pack, manifest, { ttlHours: 1 });
  revokeConfirm(pack);
  eq(readConfirm(pack, manifest).ok, false);
});

test('assertLiveReady：QA 未过直接抛错', () => {
  const pack = makeVideoPack(tmpDir());
  fs.rmSync(path.join(pack, 'work', 'qa.json'));
  const manifest = buildManifest(pack);
  throws(() => assertLiveReady(pack, manifest));
});

test('assertLiveReady：QA + 令牌齐了才通过', () => {
  const pack = makeVideoPack(tmpDir());
  const manifest = buildManifest(pack);
  writeConfirm(pack, manifest, { ttlHours: 1 });
  const result = assertLiveReady(pack, manifest, { platforms: ['douyin'] });
  eq(result.qa.ok, true);
  eq(result.confirm.platforms.includes('douyin'), true);
});

await done();
