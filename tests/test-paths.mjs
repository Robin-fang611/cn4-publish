import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok } from './_harness.mjs';
import {
  CN4_HOME,
  STATE_DIR,
  PROFILE,
  ensureState,
  findChrome,
  findMediaTool,
  readJson,
  shortTime,
  which,
  writeJson,
} from '../scripts/lib/paths.mjs';

test('CN4_HOME 自包含：默认路径都落在 CN4_HOME 下', () => {
  ok(CN4_HOME.startsWith(process.env.CN4_HOME));
  ok(STATE_DIR.includes(path.join('state')));
  ok(PROFILE.includes('browser-profile'));
});

test('findChrome：返回系统 Chrome 或 null，不抛', () => {
  const chrome = findChrome();
  ok(chrome === null || (typeof chrome.cmd === 'string' && chrome.source));
});

test('writeJson：连续 300 次原子写，读回来永远合法', () => {
  const file = path.join(STATE_DIR, 'atomic.json');
  for (let i = 0; i < 300; i += 1) {
    writeJson(file, { i, text: 'x'.repeat(i % 50), unicode: '中文🎬' });
    const parsed = readJson(file);
    eq(parsed.i, i);
  }
  const leftovers = fs.readdirSync(STATE_DIR).filter((name) => name.startsWith('atomic.json.tmp'));
  eq(leftovers.length, 0);
});

test('readJson：损坏/不存在都回退，不抛', () => {
  const file = path.join(STATE_DIR, 'broken.json');
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(file, '{ broken');
  eq(readJson(file, { fallback: true }).fallback, true);
  eq(readJson(path.join(STATE_DIR, 'nope.json'), null), null);
});

test('ensureState：目录齐全', () => {
  ensureState();
  for (const dir of ['locks', 'logs', 'reports', 'spotchecks', 'verify', 'metrics']) {
    ok(fs.existsSync(path.join(STATE_DIR, dir)), dir);
  }
});

test('which：不存在的命令返回 null', () => {
  eq(which('cn4-definitely-not-a-real-binary-xyz'), null);
});

test('findMediaTool：返回对象或 null，不抛', () => {
  const tool = findMediaTool('ffprobe');
  ok(tool === null || typeof tool.cmd === 'string');
});

test('shortTime：非法值不抛', () => {
  eq(typeof shortTime('bad-date'), 'string');
  eq(typeof shortTime(null), 'string');
});

await done();
