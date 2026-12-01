/**
 * 发布包契约：一份 cn4.json 管四平台文案与素材。
 *
 * 兼容两种输入，智能体不用先手工搬家：
 *   · 旧格式 publish.md：## 抖音 / ## 小红书 / ## B站 / ## 视频号，字段「- 标题：…」
 *   · studio v3 格式：## 标题 / ## 正文 / ## 标签（单份文案，四平台共用，需按平台上限改写）
 *
 * 校验只做「平台硬约束」，不替人改文案：超长、缺素材、缺 AI 声明一律报错，
 * 让智能体按 references/platforms.json 的口径重写，而不是偷偷截断。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PLATFORMS, PLATFORM_IDS, probeMedia } from './paths.mjs';

export const charLen = (value) => [...String(value || '')].length;

const NAME_TO_ID = {
  抖音: 'douyin',
  小红书: 'xiaohongshu',
  B站: 'bilibili',
  哔哩哔哩: 'bilibili',
  bilibili: 'bilibili',
  视频号: 'channels',
  channels: 'channels',
};
const FIELD_NAMES = { 标题: 'title', 正文: 'body', 标签: 'tags' };

/**
 * 解析 publish.md。返回 { base:{title,body,tags}, perPlatform:{id:{...}} }。
 * 行内「- 标题：xxx」与「## 标题」两种写法都认。
 */
export function parsePublishMd(text) {
  const base = {};
  const perPlatform = {};
  let section = null;
  let field = null;
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trim();
    const heading = /^##\s+(.+?)\s*$/.exec(line);
    if (heading) {
      const name = heading[1].trim();
      if (NAME_TO_ID[name]) {
        section = NAME_TO_ID[name];
        field = null;
        perPlatform[section] = perPlatform[section] || {};
        continue;
      }
      if (FIELD_NAMES[name]) {
        section = 'base';
        field = FIELD_NAMES[name];
        base[field] = base[field] || '';
        continue;
      }
      section = null;
      field = null;
      continue;
    }
    if (!section) continue;
    const target = section === 'base' ? base : perPlatform[section];
    const kv = /^[-*]?\s*(标题|正文|标签)\s*[：:]\s*(.*)$/.exec(line);
    if (kv) {
      field = FIELD_NAMES[kv[1]];
      target[field] = kv[2].trim();
      continue;
    }
    if (!line) continue;
    // 续行：分节里的多段正文、或 studio 的「## 正文」下面直接跟正文
    if (field && !/^[-*]\s/.test(line)) {
      target[field] = `${target[field] ? `${target[field]}\n` : ''}${line}`;
    }
  }
  for (const key of ['title', 'body', 'tags']) {
    const value = base[key];
    if (typeof value === 'string') base[key] = value.trim();
  }
  for (const data of Object.values(perPlatform)) {
    for (const key of ['title', 'body', 'tags']) {
      if (typeof data[key] === 'string') data[key] = data[key].trim();
    }
  }
  return { base, perPlatform };
}

function existing(pack, candidates) {
  for (const rel of candidates) {
    const file = path.join(pack, rel);
    if (fs.existsSync(file)) return rel;
  }
  return null;
}

/** 猜素材：每个画幅优先自己的变体，没有就回退母版。返回相对路径。 */
export function inferMedia(pack) {
  const dirs = ['out', 'cut', ''];
  const byAspect = {};
  for (const key of ['916', '34', '169']) {
    const video = existing(pack, dirs.flatMap((dir) => [
      path.join(dir, `final-${key}.mp4`),
      path.join(dir, `video-${key}.mp4`),
    ]));
    const cover = existing(pack, dirs.flatMap((dir) => [
      path.join(dir, `cover-${key}.jpg`),
      path.join(dir, `cover-${key}.png`),
    ]));
    byAspect[key] = { video, cover };
  }
  const master = {
    video: existing(pack, dirs.map((dir) => path.join(dir, 'final.mp4'))),
    cover: existing(pack, dirs.flatMap((dir) => [path.join(dir, 'cover.jpg'), path.join(dir, 'cover.png')])),
  };
  return { byAspect, master };
}

/** 从 publish.md（或已存在的 cn4.json）生成完整清单；不写盘。 */
export function buildManifest(pack) {
  const mdRel = existing(pack, ['out/publish.md', 'publish.md']);
  const parsed = mdRel ? parsePublishMd(fs.readFileSync(path.join(pack, mdRel), 'utf8')) : { base: {}, perPlatform: {} };
  const media = inferMedia(pack);
  const platforms = {};
  for (const id of PLATFORM_IDS) {
    const copy = { ...parsed.base, ...(parsed.perPlatform[id] || {}) };
    const aspect = PLATFORMS[id].aspectKey;
    const variant = media.byAspect[aspect] || {};
    platforms[id] = {
      title: copy.title || '',
      body: copy.body || '',
      tags: copy.tags || '',
      video: variant.video || media.master.video || '',
      cover: variant.cover || media.master.cover || '',
      aiLabel: true,
    };
  }
  const qaRel = existing(pack, ['work/qa.json', 'qa.json', 'out/qa.json']);
  return {
    version: 1,
    pack: path.basename(pack),
    qa: qaRel || null,
    platforms,
    _source: mdRel ? `${mdRel}（自动推导）` : '未找到 publish.md，请手写 cn4.json',
  };
}

export function loadManifest(pack, { write = false, force = false } = {}) {
  const file = path.join(pack, 'cn4.json');
  let manifest;
  if (fs.existsSync(file)) {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('cn4.json 顶层必须是对象');
    const platforms = {};
    for (const id of PLATFORM_IDS) {
      const data = raw.platforms?.[id] || {};
      platforms[id] = {
        title: data.title ?? raw.title ?? '',
        body: data.body ?? raw.body ?? '',
        tags: data.tags ?? raw.tags ?? '',
        video: data.video ?? '',
        cover: data.cover ?? '',
        aiLabel: data.aiLabel ?? true,
      };
    }
    manifest = { ...raw, version: 1, platforms };
  } else {
    manifest = buildManifest(pack);
    if (write) fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  }
  // 没写素材的字段用推导值补齐（cn4.json 只写文案也能发）
  const derived = buildManifest(pack);
  for (const id of PLATFORM_IDS) {
    if (!manifest.platforms[id].video) manifest.platforms[id].video = derived.platforms[id].video;
    if (!manifest.platforms[id].cover) manifest.platforms[id].cover = derived.platforms[id].cover;
  }
  if (!manifest.qa) manifest.qa = derived.qa;
  return manifest;
}

export function resolveMedia(pack, value) {
  if (!value) return null;
  return path.isAbsolute(value) ? value : path.join(pack, value);
}

/** 标签归一化成发布引擎认的「#a #b」。 */
export function tagsToEngineString(tags) {
  if (Array.isArray(tags)) tags = tags.join(' ');
  const text = String(tags || '').trim();
  if (!text) return '';
  if (text.startsWith('#')) {
    return text.split(/[\s,，]+/).filter(Boolean).map((tag) => (tag.startsWith('#') ? tag : `#${tag}`)).join(' ');
  }
  return text
    .split(/[\s,，]+/)
    .filter(Boolean)
    .map((tag) => (tag.startsWith('#') ? tag : `#${tag}`))
    .join(' ');
}

export function tagList(tags) {
  return tagsToEngineString(tags).split(/\s+/).filter(Boolean);
}

const PLACEHOLDER = /(TODO|待填|占位|xxx|XXX)/;

/**
 * 逐平台校验。返回结构化结果，CLI 只负责打印。
 * strictAspect=true 时，画幅不符直接算错；默认只警告（用母版顶）。
 */
export function validateManifest(pack, manifest, { platforms = PLATFORM_IDS, strictAspect = false } = {}) {
  const errors = [];
  const warnings = [];
  const details = {};
  for (const id of platforms) {
    const spec = PLATFORMS[id];
    if (!spec) {
      errors.push({ platform: id, message: `未知平台 ${id}` });
      continue;
    }
    const data = manifest.platforms[id] || {};
    const title = String(data.title || '').trim();
    const body = String(data.body || '').trim();
    const tags = tagList(data.tags);
    const chars = {
      title: charLen(title),
      body: charLen(body),
      tags: tags.length,
    };
    details[id] = { chars, limits: { title: spec.title.maxChars, body: spec.desc.maxChars, tags: spec.tags.max } };
    const push = (message) => errors.push({ platform: id, message });
    if (!title) push('缺标题');
    else if (spec.title.maxChars && chars.title > spec.title.maxChars) {
      push(`标题 ${chars.title} 字，超过 ${spec.name} 上限 ${spec.title.maxChars} 字`);
    }
    if (!body) push('缺正文');
    else if (spec.desc.maxChars && chars.body > spec.desc.maxChars) {
      push(`正文 ${chars.body} 字，超过 ${spec.name} 上限 ${spec.desc.maxChars} 字`);
    }
    if (spec.tags.max && chars.tags > spec.tags.max) push(`标签 ${chars.tags} 个，超过上限 ${spec.tags.max} 个`);
    if (!tags.length) warnings.push({ platform: id, message: '没有标签' });
    if (PLACEHOLDER.test(title) || PLACEHOLDER.test(body)) push('文案里还有占位符');
    if (data.aiLabel === false) push('AI 声明被关掉：本 Skill 只服务含 AI 生成内容，四平台都必须声明');
    const video = resolveMedia(pack, data.video);
    const cover = resolveMedia(pack, data.cover);
    if (!video || !fs.existsSync(video)) push(`成片不存在：${data.video || '未填'}`);
    if (!cover || !fs.existsSync(cover)) warnings.push({ platform: id, message: '没有封面，平台可能自动截帧' });
    if (video && fs.existsSync(video)) {
      const key = spec.aspectKey;
      const expected = key === '916' ? 9 / 16 : key === '34' ? 3 / 4 : 16 / 9;
      const probed = probeMedia(video);
      const actual = probed && probed.width && probed.height ? probed.width / probed.height : null;
      const aspectOk = actual ? Math.abs(actual - expected) / expected < 0.02 : new RegExp(`(final|video)-${key}\\.`).test(path.basename(video));
      if (!aspectOk) {
        const message = `素材不是 ${spec.aspect} 变体（${path.basename(video)}），按母版发会留边`;
        if (strictAspect) push(message);
        else warnings.push({ platform: id, message: `${message}；先跑 cn4 media 生成变体` });
      }
    }
  }
  return { ok: errors.length === 0, errors, warnings, details };
}

export function manifestDigest(pack, manifest) {
  const parts = [];
  for (const id of PLATFORM_IDS) {
    const data = manifest.platforms[id] || {};
    parts.push(id, data.title, data.body, tagsToEngineString(data.tags), data.video, data.cover);
    for (const key of ['video', 'cover']) {
      const file = resolveMedia(pack, data[key]);
      if (file && fs.existsSync(file)) {
        const stat = fs.statSync(file);
        parts.push(key, String(stat.size), String(stat.mtimeMs));
      }
    }
  }
  return crypto.createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 16);
}
