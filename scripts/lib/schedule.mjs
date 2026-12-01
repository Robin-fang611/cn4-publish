/**
 * 定时任务：登录保鲜（每 20 分钟）+ 抽检（每天 10:05 / 20:05）。
 *
 * 三端各用系统自带调度，不装守护进程：
 *   macOS   launchd（~/Library/LaunchAgents/io.cn4.*.plist）
 *   Linux   crontab 托管块（# >>> cn4 >>>）
 *   Windows 任务计划程序（schtasks，.cmd 包装脚本）
 *
 * 只装 cn4 自己的任务；升级时可用 CN4_LEGACY_LABELS 传逗号分隔的旧 label 一并清理。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { CN4_HOME, LOGS, SKILL_DIR, STATE_DIR, isLinux, isMac, isWindows, nowIso } from './paths.mjs';

const NODE = process.execPath;
const SCRIPT = path.join(SKILL_DIR, 'scripts', 'cn4.mjs');
const LAUNCH_AGENTS = path.join(os.homedir(), 'Library', 'LaunchAgents');
const UID = process.getuid ? process.getuid() : 501;

export const LEGACY_LABELS = (process.env.CN4_LEGACY_LABELS || '')
  .split(',')
  .map((label) => label.trim())
  .filter(Boolean);

export const JOBS = {
  keepalive: {
    label: 'io.cn4.keepalive',
    task: 'cn4-keepalive',
    args: ['keepalive', '--once', '--force', '--quiet'],
    interval: 1200,
    runAtLoad: true,
    note: '每 20 分钟检查四平台登录态并快照 Cookie',
  },
  spotcheck: {
    label: 'io.cn4.spotcheck',
    task: 'cn4-spotcheck',
    args: ['spotcheck', '--days', '7', '--limit', '3', '--quiet'],
    calendar: [
      { Hour: 10, Minute: 5 },
      { Hour: 20, Minute: 5 },
    ],
    runAtLoad: false,
    note: '每天 10:05 / 20:05 抽检（登录/在架/状态/异常）',
  },
};

export function backend() {
  if (isMac) return 'launchd';
  if (isLinux) return 'cron';
  if (isWindows) return 'schtasks';
  return 'manual';
}

function xml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function run(cmd, args, options = {}) {
  try {
    return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', timeout: 30000, ...options }) };
  } catch (error) {
    return { ok: false, out: `${error.stdout || ''}${error.stderr || ''}`.trim() || String(error.message || error) };
  }
}

// ── macOS launchd ─────────────────────────────────────────────────────────
function plistXml(job) {
  const out = [];
  out.push('<?xml version="1.0" encoding="UTF-8"?>');
  out.push('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">');
  out.push('<plist version="1.0"><dict>');
  out.push(`  <key>Label</key><string>${xml(job.label)}</string>`);
  out.push('  <key>ProgramArguments</key><array>');
  out.push(`    <string>${xml(NODE)}</string>`);
  for (const arg of [SCRIPT, ...job.args]) out.push(`    <string>${xml(arg)}</string>`);
  out.push('  </array>');
  out.push('  <key>EnvironmentVariables</key><dict>');
  out.push(`    <key>CN4_HOME</key><string>${xml(CN4_HOME)}</string>`);
  out.push(`    <key>CN4_STATE</key><string>${xml(STATE_DIR)}</string>`);
  out.push(`    <key>PATH</key><string>${xml(`${path.dirname(NODE)}:/usr/bin:/bin:/usr/sbin:/sbin`)}</string>`);
  out.push(`    <key>HOME</key><string>${xml(os.homedir())}</string>`);
  out.push('  </dict>');
  if (job.interval) out.push(`  <key>StartInterval</key><integer>${job.interval}</integer>`);
  if (job.calendar) {
    out.push('  <key>StartCalendarInterval</key><array>');
    for (const slot of job.calendar) {
      out.push(`    <dict><key>Hour</key><integer>${slot.Hour}</integer><key>Minute</key><integer>${slot.Minute}</integer></dict>`);
    }
    out.push('  </array>');
  }
  out.push(`  <key>RunAtLoad</key><${job.runAtLoad ? 'true' : 'false'}/>`);
  out.push(`  <key>StandardOutPath</key><string>${xml(path.join(LOGS, `${job.label}.log`))}</string>`);
  out.push(`  <key>StandardErrorPath</key><string>${xml(path.join(LOGS, `${job.label}.err.log`))}</string>`);
  out.push('  <key>ProcessType</key><string>Background</string>');
  out.push('  <key>LowPriorityIO</key><true/>');
  out.push('</dict></plist>');
  return out.join('\n');
}

function launchdStatus(job) {
  const file = path.join(LAUNCH_AGENTS, `${job.label}.plist`);
  const installed = fs.existsSync(file);
  const print = installed ? run('/bin/launchctl', ['print', `gui/${UID}/${job.label}`]) : { ok: false };
  return { label: job.label, installed, loaded: print.ok, file, note: job.note, backend: 'launchd', log: path.join(LOGS, `${job.label}.log`) };
}

function launchdInstall() {
  fs.mkdirSync(LAUNCH_AGENTS, { recursive: true });
  const results = [];
  for (const legacy of LEGACY_LABELS) {
    run('/bin/launchctl', ['bootout', `gui/${UID}/${legacy}`]);
    fs.rmSync(path.join(LAUNCH_AGENTS, `${legacy}.plist`), { force: true });
  }
  for (const job of Object.values(JOBS)) {
    const file = path.join(LAUNCH_AGENTS, `${job.label}.plist`);
    fs.writeFileSync(file, plistXml(job), 'utf8');
    run('/bin/launchctl', ['bootout', `gui/${UID}/${job.label}`]);
    const load = run('/bin/launchctl', ['bootstrap', `gui/${UID}`, file]);
    results.push({ label: job.label, file, loaded: load.ok, detail: load.ok ? 'loaded' : load.out });
  }
  return results;
}

function launchdUninstall() {
  const results = [];
  for (const label of [...Object.values(JOBS).map((job) => job.label), ...LEGACY_LABELS]) {
    run('/bin/launchctl', ['bootout', `gui/${UID}/${label}`]);
    const file = path.join(LAUNCH_AGENTS, `${label}.plist`);
    fs.rmSync(file, { force: true });
    results.push({ label, file, removed: !fs.existsSync(file) });
  }
  return results;
}

// ── Linux cron ────────────────────────────────────────────────────────────
const CRON_BEGIN = '# >>> cn4 >>>';
const CRON_END = '# <<< cn4 <<<';

export function cronBlock({ node = NODE, script = SCRIPT, home = CN4_HOME, state = STATE_DIR, logs = LOGS } = {}) {
  const env = `CN4_HOME="${home}" CN4_STATE="${state}" PATH="${path.dirname(node)}:/usr/local/bin:/usr/bin:/bin"`;
  const keepalive = `${env} "${node}" "${script}" keepalive --once --force --quiet >> "${path.join(logs, 'io.cn4.keepalive.log')}" 2>&1`;
  const spotcheck = `${env} "${node}" "${script}" spotcheck --days 7 --limit 3 --quiet >> "${path.join(logs, 'io.cn4.spotcheck.log')}" 2>&1`;
  return [
    CRON_BEGIN,
    '# 由 cn4 schedule install 生成；改这里不会自动生效，重新跑 install',
    `*/20 * * * * ${keepalive}`,
    `5 10,20 * * * ${spotcheck}`,
    CRON_END,
  ].join('\n');
}

export function stripCronBlock(text) {
  const lines = String(text || '').split('\n');
  const out = [];
  let inside = false;
  for (const line of lines) {
    if (line.trim() === CRON_BEGIN) {
      inside = true;
      continue;
    }
    if (line.trim() === CRON_END) {
      inside = false;
      continue;
    }
    if (!inside) out.push(line);
  }
  return out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd();
}

function readCrontab() {
  const result = run('crontab', ['-l']);
  return result.ok ? result.out : '';
}

function writeCrontab(text) {
  const result = spawnSync('crontab', ['-'], { input: text, encoding: 'utf8', timeout: 20000 });
  return result.status === 0;
}

function cronInstall() {
  fs.mkdirSync(LOGS, { recursive: true });
  const current = stripCronBlock(readCrontab());
  const next = `${current}${current ? '\n\n' : ''}${cronBlock()}\n`;
  const ok = writeCrontab(next);
  return Object.values(JOBS).map((job) => ({ label: job.label, file: 'crontab', loaded: ok, detail: ok ? 'crontab 已写入' : 'crontab 写入失败' }));
}

function cronStatus(job) {
  const text = readCrontab();
  const inBlock = text.includes(CRON_BEGIN) && text.includes(CRON_END);
  const loaded = inBlock && (job.label.includes('keepalive') ? text.includes(' keepalive ') : text.includes(' spotcheck '));
  return { label: job.label, installed: inBlock, loaded, file: 'crontab', note: job.note, backend: 'cron', log: path.join(LOGS, `${job.label}.log`) };
}

function cronUninstall() {
  const ok = writeCrontab(`${stripCronBlock(readCrontab())}\n`);
  return Object.values(JOBS).map((job) => ({ label: job.label, file: 'crontab', removed: ok }));
}

// ── Windows schtasks ──────────────────────────────────────────────────────
export function windowsWrapper(job, { node = NODE, script = SCRIPT, home = CN4_HOME, state = STATE_DIR, logs = LOGS } = {}) {
  const log = path.join(logs, `${job.label}.log`);
  return [
    '@echo off',
    `set "CN4_HOME=${home}"`,
    `set "CN4_STATE=${state}"`,
    `"${node}" "${script}" ${job.args.join(' ')} >> "${log}" 2>&1`,
  ].join('\r\n');
}

function taskName(job, at = null) {
  return at ? `${job.task}-${String(at.Hour).padStart(2, '0')}${String(at.Minute).padStart(2, '0')}` : job.task;
}

function schtasksInstall() {
  fs.mkdirSync(LOGS, { recursive: true });
  const results = [];
  for (const job of Object.values(JOBS)) {
    const cmdFile = path.join(STATE_DIR, `${job.task}.cmd`);
    fs.writeFileSync(cmdFile, windowsWrapper(job), 'utf8');
    for (const slot of job.calendar || [null]) {
      const name = taskName(job, slot);
      const args = ['/Create', '/TN', name, '/TR', `"${cmdFile}"`, '/F'];
      if (slot) args.push('/SC', 'DAILY', '/ST', `${String(slot.Hour).padStart(2, '0')}:${String(slot.Minute).padStart(2, '0')}`);
      else args.push('/SC', 'MINUTE', '/MO', String(Math.max(1, Math.round((job.interval || 1200) / 60))));
      const result = run('schtasks', args);
      results.push({ label: name, file: cmdFile, loaded: result.ok, detail: result.ok ? 'task created' : result.out });
    }
  }
  return results;
}

function schtasksStatus(job) {
  const names = job.calendar ? job.calendar.map((slot) => taskName(job, slot)) : [job.task];
  const rows = names.map((name) => ({ name, ok: run('schtasks', ['/Query', '/TN', name]).ok }));
  return {
    label: job.label,
    installed: rows.every((row) => row.ok),
    loaded: rows.every((row) => row.ok),
    file: `schtasks:${rows.map((row) => row.name).join(',')}`,
    note: job.note,
    backend: 'schtasks',
    log: path.join(LOGS, `${job.label}.log`),
  };
}

function schtasksUninstall() {
  const results = [];
  for (const job of Object.values(JOBS)) {
    for (const name of job.calendar ? job.calendar.map((slot) => taskName(job, slot)) : [job.task]) {
      run('schtasks', ['/Delete', '/TN', name, '/F']);
      results.push({ label: name, removed: !run('schtasks', ['/Query', '/TN', name]).ok });
    }
    fs.rmSync(path.join(STATE_DIR, `${job.task}.cmd`), { force: true });
  }
  return results;
}

// ── 对外 ──────────────────────────────────────────────────────────────────
export function status() {
  const mode = backend();
  if (mode === 'launchd') return Object.values(JOBS).map((job) => launchdStatus(job));
  if (mode === 'cron') return Object.values(JOBS).map((job) => cronStatus(job));
  if (mode === 'schtasks') return Object.values(JOBS).map((job) => schtasksStatus(job));
  return Object.values(JOBS).map((job) => ({
    label: job.label,
    installed: false,
    loaded: false,
    file: null,
    note: `${job.note}（当前平台不支持自动调度，请手动跑）`,
    backend: 'manual',
    log: path.join(LOGS, `${job.label}.log`),
  }));
}

export function install() {
  const mode = backend();
  if (mode === 'launchd') return { at: nowIso(), backend: mode, jobs: launchdInstall() };
  if (mode === 'cron') return { at: nowIso(), backend: mode, jobs: cronInstall() };
  if (mode === 'schtasks') return { at: nowIso(), backend: mode, jobs: schtasksInstall() };
  throw new Error(`当前平台 ${process.platform} 不支持自动调度；请用系统计划任务手动调用 cn4 keepalive --once --force 与 cn4 spotcheck`);
}

export function uninstall() {
  const mode = backend();
  if (mode === 'launchd') return { at: nowIso(), backend: mode, jobs: launchdUninstall() };
  if (mode === 'cron') return { at: nowIso(), backend: mode, jobs: cronUninstall() };
  if (mode === 'schtasks') return { at: nowIso(), backend: mode, jobs: schtasksUninstall() };
  return { at: nowIso(), backend: mode, jobs: [] };
}
