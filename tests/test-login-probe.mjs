import { test, done, eq } from './_harness.mjs';
import { loginProbe } from '../scripts/lib/login.mjs';

// 假时钟 + 假页面：按「页面打开后第几毫秒」返回不同正文，复现抖音先营销页、后登录墙。
function fakePage(timeline) {
  let clock = 0;
  const at = () => timeline.filter((step) => step.at <= clock).pop() || { len: 0, ok: false };
  return {
    now: () => clock,
    sleepImpl: async (ms) => {
      clock += ms;
    },
    page: {
      eval: async (expression) => {
        const state = at();
        if (expression.startsWith('JSON.stringify')) {
          return JSON.stringify({ h: 'https://creator.douyin.com/', r: 'complete', len: state.len, kids: 5 });
        }
        return state.ok;
      },
    },
  };
}

test('抖音：营销页先出「作品管理」、6 秒后盖登录墙 → 判未登录', async () => {
  const fake = fakePage([
    { at: 0, len: 0, ok: false },
    { at: 3000, len: 1044, ok: true }, // 营销页正文含「作品管理」，旧判定会在这里判已登录
    { at: 6000, len: 1127, ok: false }, // 扫码登录弹窗出现
  ]);
  const result = await loginProbe(fake.page, 'expr', 25000, { sleepImpl: fake.sleepImpl, now: fake.now });
  eq(result.ok, false);
});

test('真登录：页面稳定后一直为真 → 判已登录', async () => {
  const fake = fakePage([
    { at: 0, len: 0, ok: false },
    { at: 2000, len: 3200, ok: true },
  ]);
  const result = await loginProbe(fake.page, 'expr', 25000, { sleepImpl: fake.sleepImpl, now: fake.now });
  eq(result.ok, true);
  eq(result.stable, true);
});

test('一直是登录页 → 判未登录', async () => {
  const fake = fakePage([
    { at: 0, len: 0, ok: false },
    { at: 1500, len: 900, ok: false },
  ]);
  const result = await loginProbe(fake.page, 'expr', 25000, { sleepImpl: fake.sleepImpl, now: fake.now });
  eq(result.ok, false);
});

await done();
