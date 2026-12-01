#!/usr/bin/env node
/**
 * 跑 tests/test-*.mjs。每个测试一个独立进程 + 独立 CN4_HOME，互不污染。
 * 用法：node tests/runs.mjs [--browser] [--filter manifest]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const DIR = import.meta.dirname;
const args = process.argv.slice(2);
const withBrowser = args.includes('--browser');
const filterIndex = args.indexOf('--filter');
const filter = filterIndex > -1 ? args[filterIndex + 1] : null;

const files = fs
  .readdirSync(DIR)
  .filter((name) => /^test-.*\.mjs$/.test(name))
  .filter((name) => !name.includes('browser') || withBrowser)
  .filter((name) => (filter ? name.includes(filter) : true))
  .sort();

if (!files.length) {
  console.error('没有可跑的测试');
  process.exit(1);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cn4-tests-'));
const results = [];
for (const file of files) {
  const name = file.replace(/^test-|\.mjs$/g, '');
  const home = path.join(root, name, 'home');
  const env = {
    ...process.env,
    CN4_HOME: home,
    CN4_STATE: path.join(home, 'state'),
    CN4_PROFILE: path.join(home, 'browser-profile'),
    CN4_TEST_ROOT: path.join(root, name),
  };
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(DIR, file)], { env, encoding: 'utf8', timeout: 20 * 60 * 1000 });
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  const output = `${result.stdout || ''}${result.stderr || ''}`.trim();
  results.push({ name, code: result.status, output, elapsed });
  console.log(`\n===== ${name} (${elapsed}s, exit ${result.status}) =====`);
  console.log(output || '(无输出)');
}

const failed = results.filter((row) => row.code !== 0);
console.log(`\n===== 汇总：${results.length - failed.length}/${results.length} 通过 =====`);
for (const row of failed) console.log(`✗ ${row.name} exit=${row.code}`);
fs.rmSync(root, { recursive: true, force: true });
process.exit(failed.length ? 1 : 0);
