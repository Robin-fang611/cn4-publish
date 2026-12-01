/**
 * 唯一浏览器：Google Chrome（系统安装）。
 *
 * 为什么不再自动下载 Chrome for Testing：
 *   · 同一台机器上两套 Chrome 会有两个 Keychain 条目，macOS 反复弹密码；
 *   · 系统 Chrome 已经授权过钥匙串，复用旧 profile 不会再问；
 *   · Windows / Linux / macOS 都有官方 Chrome，路径自动探测即可。
 *
 * 需要离线/企业环境时用 CN4_CHROME 指定同一支 Chrome 的可执行文件。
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
