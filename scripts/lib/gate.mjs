/**
 * 真发前的两道闸：质量（qa.json）+ 人工确认（本地令牌）。
 *
 * 为什么不用远程确认卡：这套 Skill 要在无人值守的定时任务里跑抽检，确认必须离线可查。
 * 机器检查自动过；「人点头」由智能体在对话里拿到明确同意后写一枚 24h 令牌，
 * 令牌绑定文案与素材摘要——素材/文案一改，令牌自动失效，避免「确认的是旧版」。
 */
import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson, nowIso, PLATFORM_IDS } from './paths.mjs';
import { manifestDigest, resolveMedia } from './manifest.mjs';

export function confirmFile(pack) {
  return path.join(pack, '.cn4', 'confirm.json');
}

export function findQa(pack, hint = null) {
  const candidates = [hint, 'work/qa.json', 'qa.json', 'out/qa.json', 'cut/qa.json'].filter(Boolean);
  for (const rel of candidates) {
    const file = path.isAbsolute(rel) ? rel : path.join(pack, rel);
    if (fs.existsSync(file)) return file;
  }
  return null;
}

/** 机器闸：qa.json 必须 PASS，且不能是成片改过之前跑的。 */
export function qaGate(pack, manifest) {
  const file = findQa(pack, manifest?.qa);
  if (!file) return { ok: false, reason: '没有 qa.json：先跑 studio QA，或在包里放一份 PASS 的 qa.json' };
  const qa = readJson(file, null);
  if (!qa) return { ok: false, reason: `qa.json 不是合法 JSON：${path.relative(pack, file)}` };
  const passed = qa.pass === true || String(qa.status || '').toUpperCase() === 'PASS';
  if (!passed) return { ok: false, reason: `qa.json 未通过（status=${qa.status ?? '—'} pass=${qa.pass ?? '—'}）` };
  const checks = Array.isArray(qa.checks) ? qa.checks : [];
  if (!checks.length && qa.pass !== true) return { ok: false, reason: 'qa.json 里没有检查项，不能算通过' };
  const failed = checks.filter((check) => check && (check.pass === false || String(check.level || '').toUpperCase() === 'FAIL'));
  if (failed.length) return { ok: false, reason: `qa.json 有 ${failed.length} 项未过：${failed.map((check) => check.id || check.label).join('、')}` };
  const checkedAt = Date.parse(qa.createdAt || qa.checkedAt || 0);
  if (Number.isFinite(checkedAt) && checkedAt > 0) {
    const stale = [];
    const seen = new Set();
    const candidates = [];
    for (const id of PLATFORM_IDS) {
      const video = resolveMedia(pack, manifest?.platforms?.[id]?.video);
      if (!video || seen.has(video) || !fs.existsSync(video)) continue;
      seen.add(video);
      candidates.push(video);
    }
    // 画幅变体（final-916/34/169）是从母版机械派生的，晚于 QA 是正常现象；只查母版
    const derived = /final-(916|34|169)\.(mp4|mov)$/i;
    const masters = candidates.filter((file) => !derived.test(path.basename(file)));
    const fallbackMasters = [path.join(pack, 'out', 'final.mp4'), path.join(pack, 'cut', 'final.mp4')].filter((file) => fs.existsSync(file));
    for (const video of new Set([...masters, ...fallbackMasters])) {
      if (fs.statSync(video).mtimeMs > checkedAt + 5000) stale.push(path.basename(video));
    }
    if (stale.length) return { ok: false, reason: `成片在 QA 之后改过（${stale.join('、')}），要重跑 QA` };
  }
  return { ok: true, reason: `qa.json PASS · ${checks.length} 项 · ${qa.createdAt || qa.checkedAt || ''}`, file };
}

export function writeConfirm(pack, manifest, { ttlHours = 24, by = 'owner', platforms = PLATFORM_IDS } = {}) {
  if (!manifest) throw new Error('writeConfirm 需要 manifest');
  const now = Date.now();
  const token = {
    pack: pack,
    packName: path.basename(pack),
    by,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + ttlHours * 3600 * 1000).toISOString(),
    platforms: [...platforms],
    digest: null,
  };
  token.digest = digestOf(pack, manifest);
  writeJson(confirmFile(pack), token);
  return token;
}

export function revokeConfirm(pack) {
  const file = confirmFile(pack);
  if (fs.existsSync(file)) fs.rmSync(file, { force: true });
}

function digestOf(pack, manifest) {
  try {
    return manifestDigest(pack, manifest);
  } catch {
    return null;
  }
}

export function readConfirm(pack, manifest, { platforms = null } = {}) {
  const token = readJson(confirmFile(pack), null);
  if (!token) return { ok: false, reason: '没有确认令牌：先跑 cn4 confirm --pack <包>' };
  const expires = Date.parse(token.expiresAt || '');
  if (!Number.isFinite(expires)) {
    return { ok: false, reason: '确认令牌损坏（expiresAt 不可解析），重新 confirm' };
  }
  if (expires < Date.now()) {
    return { ok: false, reason: `确认令牌已过期（${String(token.expiresAt).slice(0, 16)}），重新确认` };
  }
  if (token.pack && token.pack !== pack) {
    return { ok: false, reason: '确认令牌属于另一个发布包，重新 confirm' };
  }
  if (token.platforms !== undefined && !Array.isArray(token.platforms)) {
    return { ok: false, reason: '确认令牌的平台范围损坏，重新 confirm' };
  }
  const digest = digestOf(pack, manifest);
  if (!token.digest || !digest || token.digest !== digest) {
    return { ok: false, reason: '文案或素材在确认之后改过，令牌失效，重新确认' };
  }
  if (platforms && Array.isArray(token.platforms) && token.platforms.length) {
    const missing = platforms.filter((id) => !token.platforms.includes(id));
    if (missing.length) {
      return { ok: false, reason: `确认令牌只覆盖 ${token.platforms.join('、')}，不包含 ${missing.join('、')}；要发这几个平台就重新 confirm --platforms` };
    }
  }
  return { ok: true, token };
}

/** live 前的统一断言：质量 + 确认，任何一条不过就一条都不发。 */
export function assertLiveReady(pack, manifest, { platforms = PLATFORM_IDS } = {}) {
  const qa = qaGate(pack, manifest);
  if (!qa.ok) throw new Error(`质量闸门未过：${qa.reason}`);
  const confirm = readConfirm(pack, manifest, { platforms });
  if (!confirm.ok) throw new Error(`确认闸门未过：${confirm.reason}`);
  return { qa, confirm: confirm.token };
}
