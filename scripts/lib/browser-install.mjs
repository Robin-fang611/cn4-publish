/**
 * 浏览器：Google Chrome；macOS 上优先用已安装的 Chrome for Testing（不自动下载）。
 *
 * 为什么 macOS 优先 CfT：
 *   · 系统 Chrome 无头常驻时，macOS 把 com.google.Chrome 判成「已运行」，
 *     点 Dock、点链接都会被路由到那个看不见的实例；
 *   · CfT 是独立 bundle（com.google.chrome.for.testing），互不干扰。
 *
 * Keychain 弹窗靠 profile 解决：新 profile 加 --use-mock-keychain（macOS）/
 * --password-store=basic（Linux）。
 *
 * 需要离线/企业环境时用 CN4_CHROME 指定可执行文件。
 */
import { chromeCandidates, findChrome } from './paths.mjs';

const DOWNLOAD = 'https://www.google.com/chrome/';

export function browserStatus() {
  const chrome = findChrome();
  const candidates = chromeCandidates();
  return {
    installed: !!chrome,
    chrome,
    path: chrome?.cmd || null,
    source: chrome?.source || null,
    version: null,
    expectedPath: candidates[0] || null,
    candidates,
    platform: `${process.platform}/${process.arch}`,
    download: DOWNLOAD,
    profile: null,
  };
}

export async function installBrowser() {
  const current = findChrome();
  if (current) return { ok: true, skipped: true, path: current.cmd, source: current.source };
  throw new Error(`没有找到 Google Chrome。安装地址：${DOWNLOAD} 装完重跑 node cn4.mjs browser status；企业环境可用 CN4_CHROME 指定 chrome 可执行文件`);
}

/** 给 doctor 用：Chrome 是否可用 + 路径。 */
export function requireChrome() {
  const chrome = findChrome();
  if (!chrome) throw new Error(`没有找到 Google Chrome：${DOWNLOAD}`);
  return chrome;
}
