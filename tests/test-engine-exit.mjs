// 引擎必须强制收尾。
// 背景：cn4.mjs 的 runEngine 用 spawn 等子进程的 close 事件（scripts/cn4.mjs:516-547）。
// 引擎跑完后 CDP 的 WebSocket 等句柄不一定释放，事件循环不空就不会退出，
// 父进程于是挂在那个 Promise 上 —— 连跑多平台时后续平台全部停摆。
// publish-cdp.mjs 末尾一直有 process.exit 收尾；publish-channels.mjs 原来没有。
//
// 说明：这里查的是「引擎尾部是否有强制收尾」这个结构不变量，不是端到端复现。
// 端到端要让引擎真连上 CDP 才能持有句柄，那需要假 Chrome 调试端点，本测试没做。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { test, done, ok } from './_harness.mjs';

const SCRIPTS = path.resolve(import.meta.dirname, '../scripts');

// 两个引擎的入口形态不同：publish-channels.mjs 是 main().then().catch()，
// publish-cdp.mjs 是顶层 try/catch。取各自入口之后的尾部代码来查收尾。
function tail(file) {
  const src = fs.readFileSync(path.join(SCRIPTS, file), 'utf8');
  const i = src.lastIndexOf('main()');
  if (i !== -1) return src.slice(i);
  const j = src.lastIndexOf('\ntry {');
  return j === -1 ? '' : src.slice(j);
}

for (const file of ['publish-channels.mjs', 'publish-cdp.mjs']) {
  test(`${file} 尾部必须强制收尾，否则连跑会挂死`, () => {
    const t = tail(file);
    ok(t.length > 0, `${file} 没识别出入口尾部，测试本身失效了`);
    ok(/process\.exit\s*\(/.test(t), `${file} 入口之后没有 process.exit，句柄未释放时退不出去`);
    // 收尾必须在「无论成败都走」的位置：.finally 回调里，或顶层 try 的正常路径末尾。
    // 只写在 catch 里不够——成功路径照样挂死。
    const inFinally = /\.finally\s*\(\s*\(\s*\)\s*=>\s*\{[^}]*process\.exit/s.test(t);
    const inTryBody = /\n\s{0,2}process\.exit\s*\([^)]*\);\s*\n\}\s*catch/s.test(t);
    ok(inFinally || inTryBody, `${file} 的 process.exit 不在无条件路径上（只在 catch 里不够）`);
  });
}

// 证明机制本身成立：同样留一个未释放句柄，只有强制收尾的那份能退出。
// 这条是机制演示，不是对仓库代码的断言。
test('机制演示：留未释放句柄时，只有强制收尾才能退出', async () => {
  const base = process.env.CN4_HOME || os.tmpdir();
  fs.mkdirSync(base, { recursive: true });
  const dir = fs.mkdtempSync(path.join(base, 'exit-'));
  const body = `
const srv = (await import('node:net')).createServer();
srv.listen(0, '127.0.0.1');
async function main() { return { status: 'dry-run' }; }
main().then(() => {})`;
  const noExit = path.join(dir, 'no-exit.mjs');
  const withExit = path.join(dir, 'with-exit.mjs');
  fs.writeFileSync(noExit, `${body};\n`);
  fs.writeFileSync(withExit, `${body}.finally(() => { process.exit(process.exitCode || 0); });\n`);

  const run = (script, timeoutMs = 4000) => new Promise((resolve) => {
    const child = spawn(process.execPath, [script], { stdio: 'ignore' });
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(false); }, timeoutMs);
    child.on('close', () => { clearTimeout(timer); resolve(true); });
    child.on('error', () => { clearTimeout(timer); resolve(false); });
  });

  ok(!(await run(noExit)), '对照组本该挂死却退出了，说明这条演示失去判别力');
  ok(await run(withExit), '有强制收尾却仍挂死');
  fs.rmSync(dir, { recursive: true, force: true });
});

await done();
