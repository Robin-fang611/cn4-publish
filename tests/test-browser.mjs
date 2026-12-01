/**
 * 真浏览器演练（需要已安装 CfT）：
 *   node tests/runs.mjs --browser --filter browser
 *
 * 覆盖：冷启动无头 Chrome、CDP 读写、僵尸 DevToolsActivePort 恢复、
 *      浏览器被强杀后按需重启、Cookie 快照读取。
 */
import fs from 'node:fs';
import path from 'node:path';
import { test, done, eq, ok, deepEq } from './_harness.mjs';
import { ensureChrome, livePort, browserInfo, openTab, releaseChrome } from '../scripts/lib/cdp.mjs';
import { PROFILE, findChrome } from '../scripts/lib/paths.mjs';
import { listProcesses, killProcess } from '../scripts/lib/os.mjs';
import { snapshotCookies } from '../scripts/lib/browser-mode.mjs';

const chrome = findChrome();
if (!chrome) {
  console.log('# skip browser tests: 没有找到 Google Chrome');
  await done();
}

function chromePids() {
  return listProcesses()
    .filter((row) => row.command.includes(`--user-data-dir=${PROFILE}`))
    .filter((row) => /(Google Chrome|chrome\.exe)/i.test(row.command))
    .map((row) => row.pid);
}

function killAllChrome(signal = 'SIGTERM') {
  for (const pid of chromePids()) killProcess(pid, signal);
}

async function waitDown(ms = 8000) {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (!(await livePort())) return true;
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  return false;
}

test('冷启动：无头 Chrome + CDP 可用', async () => {
  if (!process.env.CN4_CHROME) return;
  killAllChrome();
  fs.rmSync(path.join(PROFILE, 'DevToolsActivePort'), { force: true });
  const { port } = await ensureChrome({ label: 'test-cold' });
  ok(port);
  const info = await browserInfo();
  eq(info.headless, true);
  const tab = await openTab(port);
  const value = await tab.page.eval('1 + 1');
  eq(value, 2);
  await tab.close();
  releaseChrome();
});

test('僵尸端口：DevToolsActivePort 指向死端口，仍能自动重启', async () => {
  if (!process.env.CN4_CHROME) return;
  killAllChrome();
  await waitDown();
  fs.mkdirSync(PROFILE, { recursive: true });
  fs.writeFileSync(path.join(PROFILE, 'DevToolsActivePort'), '1\n/devtools/browser/dead\n');
  eq(await livePort(), null);
  const { port } = await ensureChrome({ label: 'test-stale' });
  ok(port > 1);
  const info = await browserInfo();
  eq(info.headless, true);
  releaseChrome();
});

test('强杀恢复：浏览器被 kill 后按需重新拉起', async () => {
  if (!process.env.CN4_CHROME) return;
  const { port } = await ensureChrome({ label: 'test-before-kill' });
  ok(port);
  killAllChrome('SIGKILL');
  ok(await waitDown(20000));
  const again = await ensureChrome({ label: 'test-after-kill' });
  ok(again.port);
  const tab = await openTab(again.port);
  eq(await tab.page.eval('2 + 3'), 5);
  await tab.close();
  releaseChrome();
});

test('Cookie 快照：真实浏览器能读出数组', async () => {
  if (!process.env.CN4_CHROME) return;
  const { port } = await ensureChrome({ label: 'test-cookie' });
  const tab = await openTab(port);
  try {
    const cookies = await snapshotCookies(port);
    ok(Array.isArray(cookies));
    ok(cookies.every((cookie) => cookie && cookie.name && cookie.domain));
  } finally {
    await tab.close();
    releaseChrome();
  }
});

test('清理：测试结束杀掉本 profile 的 Chrome', async () => {
  if (!process.env.CN4_CHROME) return;
  killAllChrome('SIGKILL');
  ok(await waitDown(20000));
});

await done();
