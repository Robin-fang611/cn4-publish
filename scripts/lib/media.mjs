/**
 * 一版母版 → 四平台画幅变体（9:16 / 3:4 / 16:9），不重新渲染工程。
 *
 * 做法：ffmpeg 模糊背景 + 居中缩放。代码视频/口播都适用；要原生横版构图，
 * 还是在 studio 里直接出 16:9 母版更好，这里是「赶时间也不留黑边」的兜底。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PLATFORM_IDS } from './paths.mjs';
import { resolveMedia } from './manifest.mjs';
import { findMediaTool, probeMedia } from './paths.mjs';

export const SIZES = {
  916: { width: 1080, height: 1920, label: '9:16' },
  34: { width: 1080, height: 1440, label: '3:4' },
  169: { width: 1920, height: 1080, label: '16:9' },
};

function run(tool, args, timeout = 10 * 60 * 1000) {
  return execFileSync(tool.cmd, args, {
    encoding: 'utf8',
    timeout,
    maxBuffer: 16 * 1024 * 1024,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, ...tool.env },
  });
}

function videoFilter(width, height) {
  return [
    `[0:v]split=2[b][f]`,
    `[b]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=28[bg]`,
    `[f]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2[v]`,
  ].join(';');
}

function imageFilter(width, height) {
  return [
    `[0:v]split=2[b][f]`,
    `[b]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},gblur=sigma=28[bg]`,
    `[f]scale=${width}:${height}:force_original_aspect_ratio=decrease[fg]`,
    `[bg][fg]overlay=(W-w)/2:(H-h)/2[v]`,
  ].join(';');
}

function sameAspect(file, key) {
  const probed = probeMedia(file);
  if (!probed || !probed.width || !probed.height) return false;
  const expected = SIZES[key].width / SIZES[key].height;
  return Math.abs(probed.width / probed.height - expected) / expected < 0.01;
}

/**
 * 生成缺失的画幅变体 + 对应封面。返回 {ok, created, skipped, reason}。
 * 已存在且不 force 的文件不动，避免覆盖手工版本。
 */
export function ensureAspectMedia(pack, manifest, { force = false, log = () => {} } = {}) {
  const ffmpeg = findMediaTool('ffmpeg');
  if (!ffmpeg) return { ok: false, created: [], skipped: [], reason: '找不到 ffmpeg（装 ~/.agents/bin 或 studio/bin）' };
  const videos = PLATFORM_IDS.map((id) => resolveMedia(pack, manifest.platforms[id]?.video)).filter((file) => file && fs.existsSync(file));
  const covers = PLATFORM_IDS.map((id) => resolveMedia(pack, manifest.platforms[id]?.cover)).filter((file) => file && fs.existsSync(file));
  const master = videos[0];
  if (!master) return { ok: false, created: [], skipped: [], reason: '包里没有成片' };
  const dir = path.dirname(master);
  const created = [];
  const skipped = [];

  for (const key of Object.keys(SIZES)) {
    const target = path.join(dir, `final-${key}.mp4`);
    if (fs.existsSync(target) && !force) {
      skipped.push(target);
      continue;
    }
    const { width, height } = SIZES[key];
    if (sameAspect(master, key)) {
      // 母版已经是这个画幅：直接复制，不再转码一次
      fs.copyFileSync(master, target);
      created.push(target);
      log(`复制 ${path.basename(target)}（母版已是 ${SIZES[key].label}）`);
      continue;
    }
    log(`生成 ${path.basename(target)}（${width}×${height}）…`);
    run(ffmpeg, [
      '-y', '-i', master,
      '-filter_complex', videoFilter(width, height),
      '-map', '[v]', '-map', '0:a?',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20',
      '-c:a', 'copy', '-movflags', '+faststart',
      target,
    ]);
    created.push(target);
  }

  // 封面：优先用母版封面，没有就从成片 1s 处抽一帧
  let coverMaster = covers[0] || null;
  if (!coverMaster) {
    coverMaster = path.join(dir, 'cover.jpg');
    if (!fs.existsSync(coverMaster) || force) {
      run(ffmpeg, ['-y', '-ss', '1', '-i', master, '-frames:v', '1', '-q:v', '2', coverMaster], 120000);
      created.push(coverMaster);
    }
  }
  for (const key of Object.keys(SIZES)) {
    const target = path.join(dir, `cover-${key}.jpg`);
    if (fs.existsSync(target) && !force) {
      skipped.push(target);
      continue;
    }
    const { width, height } = SIZES[key];
    run(ffmpeg, [
      '-y', '-i', coverMaster,
      '-filter_complex', imageFilter(width, height),
      '-map', '[v]', '-frames:v', '1', '-q:v', '2',
      target,
    ], 120000);
    created.push(target);
  }
  return { ok: true, created, skipped, master, dir };
}
