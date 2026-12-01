import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { test, done, eq, ok, tmpDir, write, json, makeVideoPack } from './_harness.mjs';

const CN4 = path.resolve(import.meta.dirname, '../scripts/cn4.mjs');
const env = { ...process.env, CN4_CHROME: process.execPath };

function run(args, options = {}) {
  return spawnSync(process.execPath, [CN4, ...args], {
    env: { ...env, ...(options.env || {}) },
    encoding: 'utf8',
    timeout: 60000,
  });
}

test('help / version 正常', () => {
  const help = run(['help']);
  eq(help.status, 0);
  ok(help.stdout.includes('cn4'));
  const version = run(['version']);
  eq(version.status, 0);
  ok(version.stdout.includes('cn4-publish 1.1.0'));
});

test('doctor --json：结构完整，缺少 profile 不算阻断', () => {
  const result = run(['doctor', '--json']);
  eq(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  ok(Array.isArray(data.checks));
  ok(data.checks.some((check) => check.id === 'browser'));
  ok(data.checks.some((check) => check.id === 'state'));
  eq(data.ok, true);
});

test('browser status --json', () => {
  const result = run(['browser', 'status', '--json']);
  eq(result.status, 0);
  const data = JSON.parse(result.stdout);
  eq(typeof data.installed, 'boolean');
  ok(data.path === null || fs.existsSync(data.path));
});

test('manifest：缺包 / 合法包 / 超限包', () => {
  const missing = run(['manifest', '--pack', path.join(tmpDir(), 'nope')]);
  eq(missing.status, 2);

  const pack = makeVideoPack(tmpDir());
  const good = run(['manifest', '--pack', pack]);
  eq(good.status, 0, good.stdout + good.stderr);

  const bad = makeVideoPack(tmpDir(), { title: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十' });
  const blocked = run(['manifest', '--pack', bad]);
  eq(blocked.status, 2);
  ok(blocked.stdout.includes('超过'));
});

test('confirm：合法包写令牌，缺包退出 2', () => {
  const pack = makeVideoPack(tmpDir());
  const okRun = run(['confirm', '--pack', pack, '--platforms', 'xiaohongshu']);
  eq(okRun.status, 0, okRun.stdout + okRun.stderr);
  ok(fs.existsSync(path.join(pack, '.cn4', 'confirm.json')));

  const missing = run(['confirm', '--pack', path.join(tmpDir(), 'nope')]);
  eq(missing.status, 2);
});

test('publish：没有 --yes 的 live 被拒，且不启动浏览器', () => {
  const pack = makeVideoPack(tmpDir());
  json(path.join(pack, 'cn4.json'), { version: 1, title: '标题', body: '正文', tags: '#a', platforms: {} });
  const result = run(['publish', '--pack', pack, '--live']);
  eq(result.status, 2);
  ok(result.stderr.includes('--yes'));
});

test('publish：清单超限时不发', () => {
  const pack = makeVideoPack(tmpDir(), { title: '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十' });
  const result = run(['publish', '--pack', pack]);
  eq(result.status, 2);
  ok(result.stderr.includes('硬错误') || result.stderr.includes('超过'));
});

test('publish：遗留引擎状态文件也会拦重发', () => {
  const pack = makeVideoPack(tmpDir());
  json(path.join(pack, '.cn4', 'publish-douyin.json'), { status: 'submitted', at: new Date().toISOString(), steps: [] });
  const result = run(['publish', '--pack', pack, '--platforms', 'douyin']);
  eq(result.status, 4);
  ok(result.stdout.includes('引擎状态文件'));
});

test('profile：查看 / 新建后生效', () => {
  const before = run(['profile', '--json'], { env: { CN4_PROFILE: '' } });
  eq(before.status, 0);
  const data = JSON.parse(before.stdout);
  ok(typeof data.current === 'string');
  ok(['legacy', 'new', 'new-default', 'profile.json', 'CN4_PROFILE'].includes(data.source));
  const created = run(['profile', 'new'], { env: { CN4_PROFILE: '' } });
  eq(created.status, 0);
  const after = JSON.parse(run(['profile', '--json'], { env: { CN4_PROFILE: '' } }).stdout);
  eq(after.source, 'new');
  ok(after.current.includes('browser-profile'));
});

test('status --json：有缓存登录态时不启动浏览器', () => {
  const stateDir = process.env.CN4_STATE;
  fs.mkdirSync(stateDir, { recursive: true });
  json(path.join(stateDir, 'login-state.json'), {
    checkedAt: new Date().toISOString(),
    ok: false,
    ready: 0,
    total: 4,
    platforms: [
      { id: 'douyin', name: '抖音', ok: false, note: '未登录' },
      { id: 'xiaohongshu', name: '小红书', ok: false, note: '未登录' },
      { id: 'bilibili', name: 'B站', ok: false, note: '未登录' },
      { id: 'channels', name: '视频号', ok: false, note: '未登录' },
    ],
  });
  const result = run(['status', '--json']);
  eq(result.status, 0, result.stderr);
  const data = JSON.parse(result.stdout);
  ok(data.browser);
  ok(data.login);
  eq(data.login.total, 4);
});

test('schedule status --json：两个任务', () => {
  const result = run(['schedule', 'status', '--json']);
  eq(result.status, 0);
  const data = JSON.parse(result.stdout);
  eq(data.length, 2);
  ok(data.every((row) => row.label.startsWith('io.cn4.')));
});

done();
