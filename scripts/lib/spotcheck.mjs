/**
 * 定期抽检：一次抓取四平台后台列表，回答四个问题：
 *   1. 登录态还在吗？（跳登录页 = P0）
 *   2. 抽到的那几条还在架吗？状态正常吗？（不见了/受限 = P1）
 *   3. 数据有没有异常？（发布 24h 播放为 0 = P2）
 *   4. 解析器还认识页面吗？（抓到 0 行/解析失败 = P1，可能是平台改版）
 *
 * 只读：只打开列表页读 DOM + 截图，不点发布/删除。样本默认每平台最近 3 条、7 天内。
 * 每次结果落 spotchecks/<ts>.json + reports/spotcheck-latest.md，指标追加 observations.jsonl。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  PLATFORMS,
  PLATFORM_IDS,
  REPORTS,
  SPOTCHECKS,
  VERIFY_DIR,
  ensureState,
  nowIso,
  probeMedia,
  shortTime,
  writeJson,
} from './paths.mjs';
import { LIVE_STATES, appendObservation, entries, loadRegistry, saveRegistry } from './registry.mjs';
import { fetchList, matchRows } from './verify.mjs';
import { notifyLocal } from './os.mjs';

const SEVERITY = { P0: 0, P1: 1, P2: 2 };

function ageHours(iso) {
  const at = Date.parse(iso || 0);
  return Number.isFinite(at) ? (Date.now() - at) / 3600000 : null;
}

function statusAbnormal(status) {
  return /审核中|未通过|仅自己可见|已删除|下架|不可见|违规|限流/.test(String(status || ''));
}

function viewCount(metrics) {
  if (!metrics) return null;
  for (const key of ['view', 'impression', 'play']) {
    if (typeof metrics[key] === 'number') return metrics[key];
  }
  return null;
}

function platformItem(entry, list) {
  if (list.error) return { verdict: 'unknown', why: list.error };
  if (list.loginRequired) return { verdict: 'login', why: '登录失效' };
  if (list.parseError) return { verdict: 'parse_error', why: `解析失败：${list.parseError}` };
  const rows = Array.isArray(list.rows) ? list.rows : [];
  const expectedDuration = entry.duration || probeMedia(entry.video)?.duration || null;
  const matched = matchRows(entry.platform, rows, {
    title: entry.title,
    body: entry.body,
    at: Date.parse(entry.publishedAt || entry.lastAttemptAt || 0) || null,
    expectedDuration,
  });
  const age = ageHours(entry.publishedAt || entry.lastAttemptAt);
  if (matched.verdict === 'FOUND') {
    const status = matched.best?.status || '';
    return {
      verdict: statusAbnormal(status) ? 'restricted' : 'live',
      why: matched.reason,
      best: matched.best,
      status,
      ageHours: age,
    };
  }
  if (matched.verdict === 'NOT_FOUND') {
    return {
      verdict: age !== null && age > 2 ? 'missing' : 'unverified',
      why: matched.reason,
      best: matched.best,
      status: '',
      ageHours: age,
    };
  }
  return { verdict: 'unverified', why: matched.reason, best: matched.best, status: '', ageHours: age };
}

function addAnomaly(anomalies, severity, platform, code, message, item = null) {
  anomalies.push({ severity, platform, code, message, item });
}

function renderMarkdown(report) {
  const lines = [];
  const stamp = shortTime(report.at);
  lines.push(`# 四平台抽检 · ${stamp}`);
  lines.push('');
  const counts = report.summary.severity;
  lines.push(`**结论：** 检查 ${report.summary.platforms} 平台 / ${report.summary.items} 条，P0 ${counts.P0} · P1 ${counts.P1} · P2 ${counts.P2}。${counts.P0 || counts.P1 ? '有需要处理的项目。' : '无需处理。'}`);
  lines.push('');
  if (report.anomalies.length) {
    lines.push('## 要处理');
    for (const row of report.anomalies.slice().sort((a, b) => SEVERITY[a.severity] - SEVERITY[b.severity])) {
      lines.push(`- [${row.severity}] ${PLATFORMS[row.platform]?.name || row.platform}：${row.message}`);
    }
    lines.push('');
  }
  lines.push('## 平台');
  lines.push('| 平台 | 登录 | 后台行数 | 抽检 | 在架 | 异常 |');
  lines.push('|---|---|---|---|---|---|');
  for (const id of PLATFORM_IDS) {
    const row = report.platforms[id];
    if (!row) continue;
    const abnormal = row.restricted + row.missing;
    lines.push(`| ${PLATFORMS[id].name} | ${row.loginRequired ? '失效' : '正常'} | ${row.rows} | ${row.checked} | ${row.live} | ${abnormal} |`);
  }
  lines.push('');
  lines.push('## 明细');
  lines.push('| 平台 | 内容 | 发布 | 状态 | 播放 | 点赞 | 判定 |');
  lines.push('|---|---|---|---|---|---|---|');
  for (const item of report.results) {
    const metrics = item.best?.metrics || {};
    const title = String(item.title || '').slice(0, 18).replace(/\|/g, '/');
    const published = String(item.publishedAt || '').slice(5, 16).replace('T', ' ');
    const label = { live: '在架', restricted: '受限', missing: '不见了', unverified: '未核到', unknown: '无法核', login: '登录失效' }[item.verdict] || item.verdict;
    lines.push(`| ${PLATFORMS[item.platform]?.name || item.platform} | ${title} | ${published} | ${item.status || '—'} | ${metrics.view ?? '—'} | ${metrics.like ?? '—'} | ${label} |`);
  }
  lines.push('');
  lines.push(`证据：\`${report.file}\`；截图在 \`${VERIFY_DIR}\`。`);
  return lines.join('\n');
}

/**
 * 跑一轮抽检。返回报告对象。
 * options: {platforms, days, limit, all, log, notify, screenshot}
 */
export async function runSpotcheck({
  platforms = PLATFORM_IDS,
  days = 7,
  limit = 3,
  all = false,
  log = () => {},
  notify = false,
  screenshot = true,
  fetchListImpl = fetchList,
} = {}) {
  ensureState();
  const registry = loadRegistry();
  const sampled = entries({ platforms, days, limit: all ? null : limit }).filter((entry) => LIVE_STATES.includes(entry.state));
  const byPlatform = {};
  for (const id of platforms) byPlatform[id] = { rows: 0, checked: 0, live: 0, restricted: 0, missing: 0, unverified: 0, loginRequired: false, error: null };
  const results = [];
  const anomalies = [];
  const stamp = nowIso().replace(/[:.]/g, '-');
  const shots = [];

  for (const platform of platforms) {
    const items = sampled.filter((entry) => entry.platform === platform);
    const shot = screenshot ? path.join(VERIFY_DIR, `spotcheck-${platform}-${stamp}.png`) : null;
    log(`抓取 ${PLATFORMS[platform].name} 后台列表…`);
    const list = await fetchListImpl(platform, { screenshot: shot });
    if (shot && fs.existsSync(shot)) shots.push(shot);
    const bucket = byPlatform[platform];
    bucket.rows = list.rows?.length || 0;
    bucket.loginRequired = !!list.loginRequired;
    bucket.error = list.error || list.parseError || null;
    if (list.loginRequired) {
      addAnomaly(anomalies, 'P0', platform, 'login_expired', '登录已失效，抽检无法进行；跑 cn4 login 重新扫码');
    } else if (list.error) {
      addAnomaly(anomalies, 'P1', platform, 'capture_failed', list.error);
    } else if (list.parseError) {
      addAnomaly(anomalies, 'P1', platform, 'parse_failed', `解析器可能失效：${list.parseError}`);
    } else if (!list.rows.length) {
      addAnomaly(anomalies, 'P1', platform, 'zero_rows', '后台列表解析出 0 行：平台可能改版，或账号下确实没有内容');
    }

    // 后台列表里的每一行都进时间序列，不管登记簿里有没有这条。
    // 登记簿为空时旧逻辑会丢掉全部数据；有了这一份，data-driven 才有东西可读。
    for (const row of list.rows || []) {
      const metrics = row.metrics || null;
      if (!metrics || !Object.keys(metrics).length) continue;
      appendObservation({
        at: nowIso(),
        source: 'list',
        pack: null,
        platform,
        verdict: 'listed',
        status: row.status || null,
        publishedAt: row.publishedAt || null,
        title: row.title || '',
        metrics,
      });
    }

    for (const entry of items) {
      const outcome = platformItem(entry, list);
      const row = {
        pack: entry.packName,
        platform,
        title: entry.title,
        publishedAt: entry.publishedAt || entry.lastAttemptAt || null,
        state: entry.state,
        verdict: outcome.verdict,
        status: outcome.status || '',
        reason: outcome.why,
        best: outcome.best || null,
        metrics: outcome.best?.metrics || null,
        checkedAt: nowIso(),
      };
      results.push(row);
      bucket.checked += 1;
      if (outcome.verdict === 'live') bucket.live += 1;
      else if (outcome.verdict === 'restricted') bucket.restricted += 1;
      else if (outcome.verdict === 'missing') bucket.missing += 1;
      else bucket.unverified += 1;

      const live = registry.items.find((item) => item.id === `${entry.packName}::${platform}`);
      if (live) {
        live.lastCheckedAt = row.checkedAt;
        live.lastVerdict = outcome.verdict;
        live.lastStatus = outcome.status || null;
        live.postUrl = outcome.best?.postUrl || live.postUrl || null;
        live.lastMetrics = outcome.best?.metrics || live.lastMetrics || null;
        if (outcome.verdict === 'live' && live.state === 'submitted') live.state = 'published';
      }
      appendObservation({
        at: row.checkedAt,
        source: 'registry',
        pack: entry.packName,
        platform,
        verdict: outcome.verdict,
        status: outcome.status || null,
        ageHours: outcome.ageHours ?? null,
        title: entry.title,
        metrics: outcome.best?.metrics || null,
      });

      if (outcome.verdict === 'restricted') {
        addAnomaly(anomalies, 'P1', platform, 'restricted', `「${String(entry.title).slice(0, 20)}」状态为${outcome.status || '受限'}`, row);
      } else if (outcome.verdict === 'missing') {
        addAnomaly(anomalies, 'P1', platform, 'missing', `「${String(entry.title).slice(0, 20)}」后台没找到（发布 ${Math.round(outcome.ageHours)} 小时前），先看截图再决定`, row);
      } else if (outcome.verdict === 'live') {
        const views = viewCount(outcome.best?.metrics);
        if (views === 0 && (outcome.ageHours || 0) > 24) {
          addAnomaly(anomalies, 'P2', platform, 'zero_views', `「${String(entry.title).slice(0, 20)}」发布 ${Math.round(outcome.ageHours)} 小时播放仍为 0`, row);
        }
      }
    }
  }

  // 没核到的「待核/不确定」超过 6 小时也报出来，免得永远挂着
  for (const item of registry.items) {
    if (!platforms.includes(item.platform)) continue;
    if (!['submitted', 'uncertain'].includes(item.state)) continue;
    if ((ageHours(item.publishedAt || item.lastAttemptAt) || 0) < 6) continue;
    const checked = results.find((row) => row.pack === item.packName && row.platform === item.platform);
    if (checked && checked.verdict !== 'unverified') continue;
    addAnomaly(anomalies, 'P1', item.platform, 'pending_too_long', `「${String(item.title).slice(0, 20)}」发布 6 小时以上仍没核到，跑 cn4 verify 人工看`);
  }

  const severity = { P0: 0, P1: 0, P2: 0 };
  for (const row of anomalies) severity[row.severity] += 1;
  const report = {
    at: nowIso(),
    days,
    limit: all ? null : limit,
    platforms: byPlatform,
    results,
    anomalies,
    summary: {
      platforms: platforms.length,
      items: results.length,
      severity,
      shots,
    },
    file: path.join(SPOTCHECKS, `spotcheck-${stamp}.json`),
  };
  writeJson(report.file, report);
  const markdown = renderMarkdown(report);
  writeJson(path.join(REPORTS, 'spotcheck-latest.json'), report);
  fs.mkdirSync(REPORTS, { recursive: true });
  fs.writeFileSync(path.join(REPORTS, 'spotcheck-latest.md'), `${markdown}\n`, 'utf8');
  saveRegistry(registry);
  if (notify && (severity.P0 || severity.P1)) {
    notifyLocal('cn4 抽检', `P0 ${severity.P0} / P1 ${severity.P1}，看 spotcheck-latest.md`);
  }
  return { ...report, markdown };
}
