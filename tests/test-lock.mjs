import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { test, done, eq, ok } from './_harness.mjs';
import { acquireLock } from '../scripts/lib/cdp.mjs';
import { LOCKS, STATE_DIR } from '../scripts/lib/paths.mjs';

const lockFile = path.join(LOCKS, 'test.lock');
const cdpPath = path.resolve(import.meta.dirname, '../scripts/lib/cdp.mjs');
const cdpUrl = pathToFileURL(cdpPath).href;

test('锁：活进程占着时第二个进程被拒', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString(), label: 'parent' }));
  let blocked = false;
  try {
    acquireLock(lockFile, { staleMs: 60000, label: 'second' });
  } catch (error) {
    blocked = /已有/.test(String(error.message));
  }
  ok(blocked);
  fs.rmSync(lockFile, { force: true });
});

test('锁：死 pid 的陈旧锁可以接管', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: new Date(0).toISOString(), label: 'dead' }));
  const release = acquireLock(lockFile, { staleMs: 1000, label: 'takeover' });
  eq(JSON.parse(fs.readFileSync(lockFile, 'utf8')).label, 'takeover');
  release();
  eq(fs.existsSync(lockFile), false);
});

test('锁：损坏的锁文件不会挡住', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.writeFileSync(lockFile, '{ broken');
  const release = acquireLock(lockFile, { staleMs: 1000, label: 'recover' });
  ok(fs.existsSync(lockFile));
  release();
});

test('锁：6 个进程同一时刻抢，只有一个成功', () => {
  fs.mkdirSync(LOCKS, { recursive: true });
  fs.rmSync(lockFile, { force: true });
  const worker = `
import { acquireLock } from ${JSON.stringify(cdpUrl)};
const start = Number(process.env.CN4_TEST_START || 0);
while (Date.now() < start) {}
try {
  const release = acquireLock(${JSON.stringify(lockFile)}, { staleMs: 60000, label: 'worker' });
  await new Promise((resolve) => setTimeout(resolve, 4000));
  release();
  console.log('ACQUIRED');
} catch (error) {
  console.log('BUSY:' + (error.code || '') + ':' + String(error.message || error));
}
`;
  const conductor = `
import { spawn } from 'node:child_process';
const worker = ${JSON.stringify(worker)};
const start = Date.now() + 3000;
const jobs = Array.from({ length: 6 }, () => new Promise((resolve) => {
  const child = spawn(process.execPath, ['--input-type=module', '-e', worker], { env: { ...process.env, CN4_TEST_START: String(start) } });
  let out = '';
  child.stdout.on('data', (chunk) => { out += chunk; });
  child.stderr.on('data', (chunk) => { out += chunk; });
  child.on('close', () => resolve(out.trim()));
}));
const results = await Promise.all(jobs);
console.log(JSON.stringify(results));
`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', conductor], {
    env: { ...process.env, CN4_STATE: STATE_DIR },
    encoding: 'utf8',
    timeout: 60000,
  });
  eq(result.status, 0, result.stderr);
  const results = JSON.parse(result.stdout.trim());
  eq(results.filter((item) => item === 'ACQUIRED').length, 1, JSON.stringify(results));
  eq(results.filter((item) => item.startsWith('BUSY')).length, 5, JSON.stringify(results));
});

await done();
