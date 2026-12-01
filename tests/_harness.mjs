/**
 * 极简测试脚手架：无第三方依赖，适配 Node 22。
 * 每个测试文件独立进程运行，CN4_HOME 由 runs.mjs 指到临时目录，不碰真实状态。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failures = 0;
let passes = 0;
let chain = Promise.resolve();

function record(name, error = null) {
  if (error) {
    failures += 1;
    console.log(`not ok - ${name}`);
    console.log(`  ${String(error.stack || error.message || error).split('\n').join('\n  ')}`);
  } else {
    passes += 1;
    console.log(`ok - ${name}`);
  }
}

export function test(name, fn) {
  // 顺序执行：异步测试（浏览器/网络）不能并发，否则互相杀进程
  chain = chain.then(async () => {
    try {
      await fn();
      record(name);
    } catch (error) {
      record(name, error);
    }
  });
}

export async function done() {
  await chain;
  console.log(`# pass ${passes} fail ${failures}`);
  process.exit(failures ? 1 : 0);
}

export const eq = assert.equal;
export const deepEq = assert.deepEqual;
export const ok = assert.ok;
export const throws = assert.throws;

export function tmpDir(prefix = 'pack') {
  return fs.mkdtempSync(path.join(os.tmpdir(), `cn4-${prefix}-`));
}

export function write(file, content = '') {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

export function json(file, value) {
  return write(file, JSON.stringify(value, null, 2));
}

export function makeVideoPack(dir, { title = '测试标题', body = '测试正文', tags = '#a #b' } = {}) {
  const pack = path.join(dir, 'pack');
  write(path.join(pack, 'final.mp4'));
  write(path.join(pack, 'cover.jpg'));
  write(path.join(pack, 'out', 'publish.md'), `# 发布包\n\n## 标题\n${title}\n\n## 正文\n${body}\n\n## 标签\n${tags}\n`);
  json(path.join(pack, 'work', 'qa.json'), {
    status: 'PASS',
    createdAt: new Date().toISOString(),
    checks: [{ id: 'fake', level: 'PASS' }],
  });
  return pack;
}
