import fs from 'node:fs';
import { test, done, eq, ok } from './_harness.mjs';
import { saveCookieSnapshot } from '../scripts/lib/login.mjs';
import { COOKIE_FILE } from '../scripts/lib/paths.mjs';

const cookies = (n) => Array.from({ length: n }, (_, i) => ({ name: `c${i}`, value: 'v', domain: '.example.com' }));
const read = () => {
  try { return JSON.parse(fs.readFileSync(COOKIE_FILE, 'utf8')); } catch { return []; }
};

test('首次快照：落盘，不产生 .bak', async () => {
  const result = await saveCookieSnapshot(0, { snapshot: async () => cookies(200) });
  eq(result.ok, true);
  eq(result.count, 200);
  eq(read().length, 200);
  eq(fs.existsSync(`${COOKIE_FILE}.bak.1`), false);
});

test('第二次快照：旧文件轮转到 .bak.1', async () => {
  const result = await saveCookieSnapshot(0, { snapshot: async () => cookies(210) });
  eq(result.count, 210);
  eq(read().length, 210);
  eq(JSON.parse(fs.readFileSync(`${COOKIE_FILE}.bak.1`, 'utf8')).length, 200);
});

test('第三次快照：最多保留 3 份轮转', async () => {
  await saveCookieSnapshot(0, { snapshot: async () => cookies(220) });
  eq(JSON.parse(fs.readFileSync(`${COOKIE_FILE}.bak.1`, 'utf8')).length, 210);
  eq(JSON.parse(fs.readFileSync(`${COOKIE_FILE}.bak.2`, 'utf8')).length, 200);
});

test('异常收缩：拒绝覆盖，旧快照保留，新快照写 .new', async () => {
  const before = read().length;
  const result = await saveCookieSnapshot(0, { snapshot: async () => cookies(50) });
  eq(result.ok, false);
  ok(/收缩/.test(result.reason));
  eq(read().length, before);
  eq(JSON.parse(fs.readFileSync(`${COOKIE_FILE}.new`, 'utf8')).length, 50);
});

test('读不到 Cookie：不覆盖旧快照', async () => {
  const before = read().length;
  const result = await saveCookieSnapshot(0, { snapshot: async () => [] });
  eq(result.ok, false);
  eq(read().length, before);
});

test('快照函数抛错：向上抛出，由调用方兜住', async () => {
  let threw = false;
  try {
    await saveCookieSnapshot(0, { snapshot: async () => { throw new Error('CDP down'); } });
  } catch (error) {
    threw = /CDP down/.test(error.message);
  }
  ok(threw);
});

await done();
