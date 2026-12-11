/**
 * 路径、平台表、外部工具定位。所有脚本只从这里取路径，别在别处写死。
 *
 * 自包含布局（换机器/换用户不用改代码）：
 *   CN4_HOME      默认 ~/.cn4（可用环境变量覆盖）
 *     browser-profile/  登录态专用 profile（存在 ~/.agents/browser-profile 时优先复用它）
 *   浏览器：macOS 优先用 ~/.agents/chrome-for-testing/current（自动化专用，不与日常 Chrome 抢 Dock/链接），
 *           找不到再用系统 Google Chrome（macOS/Windows/Linux 自动探测）
 *     state/      登记簿、抽检报告、日志、Cookie 快照
 *
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const HOME = os.homedir();
export const SKILL_DIR = path.resolve(import.meta.dirname, '..', '..');
export const SCRIPTS_DIR = path.resolve(import.meta.dirname, '..');
export const REFERENCES_DIR = path.join(SKILL_DIR, 'references');

export const CN4_HOME = process.env.CN4_HOME || path.join(HOME, '.cn4');
const LEGACY_STATE = path.join(HOME, '.agents', 'state', 'cn4-publish');
export const STATE_DIR =
  process.env.CN4_STATE ||
  (fs.existsSync(LEGACY_STATE) ? LEGACY_STATE : path.join(CN4_HOME, 'state'));
// profile 选择顺序：环境变量 → CN4_HOME/profile.json → 老 profile → 新 profile
export const LEGACY_PROFILE = path.join(HOME, '.agents', 'browser-profile');
export const PROFILE_CHOICE_FILE = path.join(CN4_HOME, 'profile.json');
function chosenProfile() {
  try {
    const choice = JSON.parse(fs.readFileSync(PROFILE_CHOICE_FILE, 'utf8'));
    return choice?.path && fs.existsSync(choice.path) ? choice.path : null;
  } catch {
    return null;
  }
}
export const PROFILE =
  process.env.CN4_PROFILE ||
  chosenProfile() ||
  (fs.existsSync(LEGACY_PROFILE) ? LEGACY_PROFILE : path.join(CN4_HOME, 'browser-profile'));

export const COOKIE_FILE = path.join(STATE_DIR, 'browser-cookies.json');
export const LOGIN_STATE = path.join(STATE_DIR, 'login-state.json');
export const REGISTRY = path.join(STATE_DIR, 'registry.json');
export const OBSERVATIONS = path.join(STATE_DIR, 'observations.jsonl');
export const EVENTS = path.join(STATE_DIR, 'events.jsonl');
export const LOCKS = path.join(STATE_DIR, 'locks');
export const LOGS = path.join(STATE_DIR, 'logs');
export const SPOTCHECKS = path.join(STATE_DIR, 'spotchecks');
export const REPORTS = path.join(STATE_DIR, 'reports');
export const VERIFY_DIR = path.join(STATE_DIR, 'verify');
export const METRICS_DIR = path.join(STATE_DIR, 'metrics');

export const PLATFORMS = JSON.parse(fs.readFileSync(path.join(SKILL_DIR, 'references', 'platforms.json'), 'utf8'));
export const PLATFORM_IDS = ['douyin', 'xiaohongshu', 'bilibili', 'channels'];
export const PLATFORM_NAMES = Object.fromEntries(
  PLATFORM_IDS.map((id) => [id, PLATFORMS[id]?.name || id]),
);

export const nowIso = () => new Date().toISOString();
export const today = () => nowIso().slice(0, 10);
export const isWindows = process.platform === 'win32';
export const isMac = process.platform === 'darwin';
export const isLinux = process.platform === 'linux';

export function ensureState() {
  for (const dir of [CN4_HOME, STATE_DIR, LOCKS, LOGS, SPOTCHECKS, REPORTS, VERIFY_DIR, METRICS_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

/**
 * 先写 .tmp 再 rename：断电/被杀不会留下半截 JSON。
 * Windows 上 rename 偶发 EPERM（杀毒/索引占用），退一步先删目标再改名。
 */
export function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch (error) {
    if (!isWindows) throw error;
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
}

export function appendJsonl(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

/** 日志：按天一个文件，给定时任务留证据。 */
export function logLine(name, text) {
  try {
    fs.mkdirSync(LOGS, { recursive: true });
    fs.appendFileSync(path.join(LOGS, `${name}-${today()}.log`), `[${nowIso()}] ${text}\n`, 'utf8');
  } catch {}
}

/** 跨平台找可执行文件；找不到返回 null。 */
export function which(bin) {
  try {
    const cmd = isWindows ? 'where' : '/usr/bin/which';
    const out = execFileSync(cmd, [bin], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const first = String(out).split(/\r?\n/).map((line) => line.trim()).filter(Boolean)[0];
    return first || null;
  } catch {
    return null;
  }
}

/**
 * 系统 Google Chrome 的三端候选路径；findChrome 在 macOS 上会先找 Chrome for Testing。
 * CN4_CHROME / CHROME_PATH 可显式覆盖（企业/离线环境）。
 */
export function chromeCandidates(platform = process.platform) {
  if (platform === 'darwin') {
    return [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      path.join(HOME, 'Applications', 'Google Chrome.app', 'Contents', 'MacOS', 'Google Chrome'),
    ];
  }
  if (platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
    return roots.map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));
  }
  if (platform === 'linux') {
    return ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome'];
  }
  return [];
}

export function findChrome() {
  const explicit = process.env.CN4_CHROME || process.env.CHROME_PATH;
  if (explicit && fs.existsSync(explicit)) return { cmd: explicit, source: 'env' };
  // 自动化专用 Chrome for Testing（2026-12-11）：系统 Chrome 无头常驻时，macOS 把
  // com.google.Chrome 判成「已运行」，点 Dock、点链接都会被路由到这个看不见的实例。
  // CfT 是独立 bundle（com.google.chrome.for.testing，注册为 BackgroundOnly），互不干扰。
  if (isMac) {
    const cft = path.join(
      HOME, '.agents', 'chrome-for-testing', 'current',
      'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing',
    );
    if (fs.existsSync(cft)) return { cmd: cft, source: 'chrome-for-testing' };
  }
  for (const candidate of chromeCandidates()) {
    if (fs.existsSync(candidate)) return { cmd: candidate, source: 'system' };
  }
  const onPath = which('google-chrome') || which('google-chrome-stable');
  if (onPath) return { cmd: onPath, source: 'system' };
  return null;
}

const REMOTION_ROOT = path.join(HOME, 'Library', 'Application Support', 'openchatcut');

/**
 * ffmpeg/ffprobe 定位（macOS/Linux/Windows）：
 *   CN4_FFMPEG / CN4_FFPROBE → CN4_HOME/bin → ~/.agents/bin（旧路径）→ PATH
 *   → macOS 上 openchatcut 的动态链接版（兜底）
 * 找不到返回 null，调用方降级，不抛。
 */
export function findMediaTool(name) {
  const exe = isWindows ? `${name}.exe` : name;
  const envKey = `CN4_${name.toUpperCase()}`;
  const candidates = [];
  if (process.env[envKey]) candidates.push({ cmd: process.env[envKey], env: {} });
  candidates.push({ cmd: path.join(CN4_HOME, 'bin', exe), env: {} });
  candidates.push({ cmd: path.join(HOME, '.agents', 'bin', exe), env: {} });
  const onPath = which(exe) || which(name);
  if (onPath) candidates.push({ cmd: onPath, env: {} });
  if (isMac) {
    try {
      const dirs = fs
        .readdirSync(REMOTION_ROOT, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && entry.name.startsWith('remotion-binaries-'))
        .map((entry) => path.join(REMOTION_ROOT, entry.name))
        .sort()
        .reverse();
      for (const dir of dirs) candidates.push({ cmd: path.join(dir, name), env: { DYLD_LIBRARY_PATH: dir } });
    } catch {}
  }
  for (const candidate of candidates) {
    if (candidate.cmd && fs.existsSync(candidate.cmd)) return candidate;
  }
  return null;
}

/** 跑 ffprobe 读时长/宽高；没有工具返回 null，不抛。 */
export function probeMedia(file) {
  if (!file) return null;
  const tool = findMediaTool('ffprobe');
  if (!tool) return null;
  try {
    const out = execFileSync(
      tool.cmd,
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height:format=duration', '-of', 'json', file],
      { encoding: 'utf8', timeout: 30000, env: { ...process.env, ...tool.env }, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    const data = JSON.parse(out);
    const stream = (data.streams || [])[0] || {};
    const duration = parseFloat(data.format?.duration || '');
    return {
      width: Number(stream.width) || null,
      height: Number(stream.height) || null,
      duration: Number.isFinite(duration) ? Math.round(duration * 100) / 100 : null,
    };
  } catch {
    return null;
  }
}

/** 本地时间，给报告用。 */
export function shortTime(iso) {
  const date = new Date(iso || 0);
  if (!Number.isFinite(date.getTime()) || date.getTime() === 0) return String(iso || '').slice(0, 16);
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
