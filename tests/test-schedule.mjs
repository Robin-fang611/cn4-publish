import { test, done, eq, ok } from './_harness.mjs';
import {
  JOBS,
  LEGACY_LABELS,
  backend,
  cronBlock,
  status,
  stripCronBlock,
  windowsWrapper,
} from '../scripts/lib/schedule.mjs';

test('JOBS：两个任务、label 不带个人品牌', () => {
  eq(Object.keys(JOBS).length, 2);
  ok(JOBS.keepalive.label.startsWith('io.cn4.'));
  ok(JOBS.spotcheck.label.startsWith('io.cn4.'));
  ok(Array.isArray(LEGACY_LABELS));
});

test('backend：当前平台有明确后端', () => {
  const expected = process.platform === 'darwin' ? 'launchd' : process.platform === 'linux' ? 'cron' : process.platform === 'win32' ? 'schtasks' : 'manual';
  eq(backend(), expected);
});

test('cronBlock：包含两个时间表、绝对路径和 CN4_HOME', () => {
  const block = cronBlock({ node: '/usr/bin/node', script: '/s/cn4.mjs', home: '/home/u/.cn4', state: '/home/u/.cn4/state', logs: '/home/u/.cn4/state/logs' });
  ok(block.includes('*/20 * * * *'));
  ok(block.includes('5 10,20 * * *'));
  ok(block.includes('CN4_HOME="/home/u/.cn4"'));
  ok(block.includes('"/usr/bin/node" "/s/cn4.mjs" keepalive'));
  ok(block.includes('"/usr/bin/node" "/s/cn4.mjs" spotcheck'));
});

test('stripCronBlock：只删 cn4 托管块，保留用户已有行', () => {
  const original = ['# user cron', '0 1 * * * backup', '# >>> cn4 >>>', '*/20 * * * * cn4', '# <<< cn4 <<<', '# tail'].join('\n');
  const stripped = stripCronBlock(original);
  ok(stripped.includes('backup'));
  ok(stripped.includes('# tail'));
  eq(stripped.includes('cn4'), false);
});

test('windowsWrapper：cmd 里带 CN4_HOME/STATE 和完整参数', () => {
  const wrapper = windowsWrapper(JOBS.keepalive, { node: 'C:\\node.exe', script: 'C:\\cn4.mjs', home: 'C:\\home', state: 'C:\\home\\state', logs: 'C:\\home\\state\\logs' });
  ok(wrapper.includes('@echo off'));
  ok(wrapper.includes('set "CN4_HOME=C:\\home"'));
  ok(wrapper.includes('set "CN4_STATE=C:\\home\\state"'));
  ok(wrapper.includes('keepalive --once --force --quiet'));
  ok(wrapper.includes('C:\\node.exe'));
});

test('status：返回两个任务结构，不抛', () => {
  const rows = status();
  eq(rows.length, 2);
  for (const row of rows) {
    ok(typeof row.label === 'string');
    ok(typeof row.loaded === 'boolean');
  }
});

await done();
