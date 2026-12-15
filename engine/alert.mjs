/**
 * alert.mjs — 邮件告警判定与发送（零依赖）
 *
 * 规则：
 *   - 某接口连续失败 >= threshold.failTimes 次 → 发送一次告警（已告警不重复发）
 *   - 已告警的接口连续成功 >= threshold.recoverTimes 次 → 发送恢复通知
 * 状态保存在 out/alert-state.json
 */
import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { sendHtmlMail, parseReceivers } from './mailer.mjs';
import { pushNotice, buildCard, renderTemplate } from './jingban.mjs';

// 推送给「告警聚合」的错误摘要上限：过短会让京办/邮件只剩错误码前缀
const MAX_REASON_CHARS = 400;
// 状态文件里保留的最近错误（仅看板/排障用，不推送）
const MAX_LAST_ERROR_CHARS = 1500;
// 邮件正文/变量里的错误详情上限（HTML 正文可放宽到 600，主题仍保持 60 字内）
const MAX_MAIL_ERROR_CHARS = 600;

function esc(s) {
  return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
}

function fmtLocal(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function layout({ title, color, rows, footer }) {
  const body = rows
    .map(([k, v]) => `<tr>
      <td style="padding:10px 20px;color:#6b7280;border-bottom:1px solid #f3f4f6;vertical-align:top;white-space:nowrap;width:120px">${k}</td>
      <td style="padding:10px 20px;color:#111827;border-bottom:1px solid #f3f4f6;word-break:break-all">${v}</td>
    </tr>`)
    .join('');
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,'Helvetica Neue',Arial,sans-serif;max-width:640px;margin:0 auto;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
    <div style="background:${color};color:#fff;padding:16px 20px;font-size:18px;font-weight:600">${title}</div>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${body}</table>
    <div style="padding:14px 20px;color:#6b7280;font-size:12px;background:#f9fafb">${footer}</div>
  </div>`;
}

/**
 * 邮件正文默认模板（HTML）。看板「文案模板」页在未配置时直接展示这份内容，
 * 用户改一行就能保存成自定义模板；内置渲染出的邮件与它逐字一致。
 * 变量一律用 html_* 安全转义版，避免错误信息里的 < > & 破坏版式。
 */
function mailDefaultBody({ title, color, rows, footer }) {
  const body = rows
    .map(([k, v]) => `\n      <tr>
        <td style="padding:10px 20px;color:#6b7280;border-bottom:1px solid #f3f4f6;vertical-align:top;white-space:nowrap;width:120px">${k}</td>
        <td style="padding:10px 20px;color:#111827;border-bottom:1px solid #f3f4f6;word-break:break-all">${v}</td>
      </tr>`)
    .join('');
  return `<div style="font-family:-apple-system,Segoe UI,Roboto,'Helvetica Neue',Arial,sans-serif;max-width:640px;margin:0 auto;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden">
    <div style="background:${color};color:#fff;padding:16px 20px;font-size:18px;font-weight:600">${title}</div>
    <table style="width:100%;border-collapse:collapse;font-size:14px">${body}</table>
    <div style="padding:14px 20px;color:#6b7280;font-size:12px;background:#f9fafb">${footer}</div>
  </div>`;
}

export const DEFAULT_MAIL_TEMPLATES = {
  subjectAlert: '【大模型接口告警】{{model}} 检测异常',
  subjectRecover: '【大模型接口恢复】{{model}} 已恢复正常',
  bodyAlert: mailDefaultBody({
    title: '🔴 故障告警',
    color: '#dc2626',
    rows: [
      ['告警状态', '🔴 故障告警'],
      ['接口名称', '{{html_model}}'],
      ['接口地址', '{{html_url}}'],
      ['检测时间', '{{time}}'],
      ['连续失败次数', '{{fail_streak}} 次'],
      ['错误详情', '{{html_reason}}'],
      ['响应摘要', '{{html_error_or_none}}'],
    ],
    footer: '可访问监控面板查看详细数据。此邮件由大模型接口巡检自动发送，请勿直接回复。',
  }),
  bodyRecover: mailDefaultBody({
    title: '🟢 故障恢复',
    color: '#059669',
    rows: [
      ['告警状态', '🟢 故障恢复'],
      ['接口名称', '{{html_model}}'],
      ['恢复时间', '{{time}}'],
      ['故障持续时长', '{{down_minutes}}'],
      ['当前响应延迟', '{{latency_text}}'],
    ],
    footer: '接口已恢复正常运行。可访问监控面板查看详细数据。此邮件由大模型接口巡检自动发送。',
  }),
};

function mailVars(entry, m, kind = 'alert') {
  const name = entry.service || entry.name;
  const errDetail = entry.status
    ? `HTTP ${entry.status}${entry.error ? '：' + String(entry.error) : ''}`
    : (entry.error ? String(entry.error) : '未知错误');
  const models = [{ name, reason: errDetail }];
  const rows = models
    .map((x) => `<tr><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6">${esc(x.name)}</td><td style="padding:8px 12px;border-bottom:1px solid #f3f4f6;word-break:break-all">${esc(x.reason)}</td></tr>`)
    .join('');
  const failStreak = m.failStreak ?? 0;
  const downMin = m.downMinutes != null ? `${m.downMinutes} 分钟` : '';
  const out = {
    // ── 推荐写法（新名）──
    scene: kind === 'recover' ? '恢复' : '告警',
    time: fmtLocal(entry.at || new Date().toISOString()),
    model: name,
    model_id: entry.name || name,
    model_url: entry.url || '',
    model_status: entry.status ?? '',
    model_error: String(entry.error || '').slice(0, MAX_MAIL_ERROR_CHARS),
    model_reason: errDetail,
    fail_streak: failStreak,
    latency_ms: entry.latencyMs ?? '',
    down_minutes: downMin,
    // 模板里可安全插入 HTML 的转义版（默认模板用这些）
    html_model: esc(name),
    html_url: esc(entry.url || ''),
    html_reason: esc(errDetail),
    html_error_or_none: esc(String(entry.error || '').slice(0, MAX_MAIL_ERROR_CHARS)) || '（无响应内容）',
    latency_text: entry.latencyMs == null ? '—' : `${entry.latencyMs} ms`,
    models_html_rows: rows,
    models_md_list: `${name}：${errDetail}`,
    models_md_bullets: `- ${name}`,
    // ── 旧名兼容 ──
    name,
    status: entry.status ?? '',
    error: String(entry.error || '').slice(0, MAX_MAIL_ERROR_CHARS),
    failStreak,
    latencyMs: entry.latencyMs ?? '',
    url: entry.url || '',
    count: 1,
    ok: '',
    total: '',
    runId: m.runId ?? '',
    duration: downMin,
    models_rows: rows,
    models_list: `${name}：${errDetail}`,
    kind,
  };
  return out;
}

function str(v) {
  return typeof v === 'string' && v.trim() ? v : '';
}

function buildAlertMail({ entry, m, templates = null }) {
  const name = entry.service || entry.name;
  const errDetail = entry.status
    ? `HTTP ${entry.status}${entry.error ? '：' + String(entry.error) : ''}`
    : (entry.error ? String(entry.error) : '未知错误');
  const html = layout({
    title: '🔴 故障告警',
    color: '#dc2626',
    rows: [
      ['告警状态', '🔴 故障告警'],
      ['接口名称', esc(name)],
      ['接口地址', esc(entry.url || '')],
      ['检测时间', fmtLocal(entry.at)],
      ['连续失败次数', `${m.failStreak} 次`],
      ['错误详情', esc(errDetail)],
      ['响应摘要', esc(String(entry.error || '').slice(0, MAX_MAIL_ERROR_CHARS) || '（无响应内容）')],
    ],
    footer: '可访问监控面板查看详细数据。此邮件由大模型接口巡检自动发送，请勿直接回复。',
  });
  const tpl = templates && typeof templates === 'object' ? templates : null;
  const vars = mailVars(entry, m, 'alert');
  const subjectTpl = str(tpl?.subjectAlert) || DEFAULT_MAIL_TEMPLATES.subjectAlert;
  const subject = renderTemplate(subjectTpl, { ...vars, error: String(entry.error || '').slice(0, 60) });
  // 未配置正文 → 用内置 HTML 模板（与看板展示的默认内容一致）
  const bodyTpl = str(tpl?.bodyAlert) || DEFAULT_MAIL_TEMPLATES.bodyAlert;
  const htmlOut = renderTemplate(bodyTpl, vars) || html;
  return { subject, html: htmlOut };
}

function buildRecoverMail({ entry, m, templates = null }) {
  const name = entry.service || entry.name;
  const start = m.firstFailAt ? Date.parse(m.firstFailAt) : NaN;
  const mins = Number.isFinite(start) ? Math.max(0, Math.round((Date.now() - start) / 60000)) : null;
  const html = layout({
    title: '🟢 故障恢复',
    color: '#059669',
    rows: [
      ['告警状态', '🟢 故障恢复'],
      ['接口名称', esc(name)],
      ['恢复时间', fmtLocal(new Date().toISOString())],
      ['故障持续时长', mins == null ? '未知' : `${mins} 分钟`],
      ['当前响应延迟', entry.latencyMs == null ? '—' : `${entry.latencyMs} ms`],
    ],
    footer: '接口已恢复正常运行。可访问监控面板查看详细数据。此邮件由大模型接口巡检自动发送。',
  });
  const tpl2 = templates && typeof templates === 'object' ? templates : null;
  const vars = mailVars(entry, m, 'recover');
  vars.duration = mins == null ? '未知' : `${mins} 分钟`;
  vars.down_minutes = vars.duration;
  const subjectTpl = str(tpl2?.subjectRecover) || DEFAULT_MAIL_TEMPLATES.subjectRecover;
  const subject = renderTemplate(subjectTpl, vars);
  const bodyTpl = str(tpl2?.bodyRecover) || DEFAULT_MAIL_TEMPLATES.bodyRecover;
  const htmlOut = renderTemplate(bodyTpl, vars) || html;
  return { subject, html: htmlOut };
}

/** 性能告警默认阈值（ms）：TTFT 首 token 时间，TPOT 每 token 生成时间。 */
export const DEFAULT_PERF_LIMITS = { ttftMs: 3000, tpotMs: 200 };
/** 指标展示信息：metric → 名称/单位/entry 字段。 */
const PERF_META = {
  ttft: { label: 'TTFT', unit: 'ms', field: 'ttftMs', limitKey: 'ttftMs', hint: '首 token 响应时间' },
  tpot: { label: 'TPOT', unit: 'ms/token', field: 'tpotMs', limitKey: 'tpotMs', hint: '每 token 生成时间' },
};

/**
 * 读取性能阈值，支持单模型覆盖：
 *   alert.threshold.perModel[<模型 id 或 name>].ttftMs / .tpotMs
 * 优先级：单模型值 → 全局 alert.threshold.* → 内置默认（3000 / 200）；
 * 显式 0/负数 = 关闭该项；空串视为「未设置」继续向上回退。
 */
export function perfLimitFor(alertCfg, metric, modelKey) {
  const meta = PERF_META[metric];
  if (!meta) return 0;
  let raw;
  let own = null;
  const per = alertCfg?.threshold?.perModel;
  if (per && typeof per === 'object' && modelKey != null) {
    const hit = per[String(modelKey)];
    if (hit && typeof hit === 'object') own = hit;
  }
  if (own) {
    const v = own[meta.limitKey];
    if (v != null && v !== '') raw = v;
  }
  if (raw === undefined) raw = alertCfg?.threshold?.[meta.limitKey];
  const n = raw == null || raw === '' ? DEFAULT_PERF_LIMITS[meta.limitKey] : Number(raw);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 全局阈值（忽略单模型覆盖），保留给旧调用方。 */
export function perfLimitOf(alertCfg, metric) {
  return perfLimitFor(alertCfg, metric, null);
}

/**
 * 某个巡检结果的最终阈值：按 e.id 命中单模型覆盖（含显式 0=关闭），
 * 未命中再看 e.name，最后回退全局。
 */
export function perfLimitForEntry(alertCfg, metric, entry) {
  const meta = PERF_META[metric];
  if (!meta) return 0;
  const per = alertCfg?.threshold?.perModel;
  if (per && typeof per === 'object') {
    for (const key of [entry?.id, entry?.name]) {
      if (key == null) continue;
      const own = per[String(key)];
      if (!own || typeof own !== 'object') continue;
      const v = own[meta.limitKey];
      if (v == null || v === '') continue;
      const n = Number(v);
      return Number.isFinite(n) && n > 0 ? n : 0;
    }
  }
  return perfLimitFor(alertCfg, metric, null);
}

/**
 * 单个模型的性能告警状态机（纯函数，便于单测）。
 * 超过阈值立即告警一次（不重复发）；回落到阈值内持续 recoverTimes 轮后发恢复。
 * @returns {{next:{slow:number,ok:number,alerted:boolean,last:number|null}, action:'alert'|'recover'|null}}
 */
export function evalPerf(prev, value, limit, recoverTimes = 3) {
  const st = {
    slow: Number(prev?.slow) || 0,
    ok: Number(prev?.ok) || 0,
    alerted: !!prev?.alerted,
    last: prev?.last ?? null,
  };
  const v = Number(value);
  if (value == null || !Number.isFinite(v)) return { next: st, action: null };
  st.last = v;
  if (!limit || limit <= 0) {
    return { next: { slow: 0, ok: 0, alerted: false, last: v }, action: null };
  }
  if (v > limit) {
    st.slow += 1;
    st.ok = 0;
    if (!st.alerted) {
      st.alerted = true;
      return { next: st, action: 'alert' };
    }
    return { next: st, action: null };
  }
  st.slow = 0;
  st.ok += 1;
  if (st.alerted && st.ok >= Math.max(1, Number(recoverTimes) || 3)) {
    return { next: { slow: 0, ok: 0, alerted: false, last: v }, action: 'recover' };
  }
  return { next: st, action: null };
}

/** 性能告警 / 恢复邮件：固定版式（不走可配模板，避免与故障告警文案混淆）。 */
function buildPerfMail({ entry, metric, value, limit, phase, recoverTimes = 3 }) {
  const meta = PERF_META[metric];
  const name = entry.service || entry.name;
  const num = (n) => Number(n).toLocaleString('zh-CN');
  const isRecover = phase === 'recover';
  const title = isRecover ? `🟢 ${meta.label} 恢复` : `🟠 ${meta.label} 告警`;
  const html = layout({
    title,
    color: isRecover ? '#059669' : '#d97706',
    rows: [
      ['告警状态', title],
      ['接口名称', esc(name)],
      ['接口地址', esc(entry.url || '')],
      ['检测时间', fmtLocal(entry.at || new Date().toISOString())],
      ['告警指标', `${meta.label}（${meta.hint}）`],
      ['当前值', `${num(value)} ${meta.unit}`],
      ['告警阈值', `${num(limit)} ${meta.unit}`],
      ...(isRecover ? [['恢复条件', `连续 ${Math.max(1, Number(recoverTimes) || 3)} 轮低于阈值`]] : []),
      ['模型', esc(entry.name || name)],
    ],
    footer: isRecover
      ? '性能指标已回落到阈值内。此邮件由大模型接口巡检自动发送。'
      : '该模型仍可正常返回，但性能低于预期，请关注上游负载。此邮件由大模型接口巡检自动发送。',
  });
  const subject = isRecover
    ? `【大模型接口性能恢复】${name} ${meta.label} 已回落至 ${num(value)}${meta.unit}`
    : `【大模型接口性能告警】${name} ${meta.label} ${num(value)}${meta.unit} 超阈值 ${num(limit)}${meta.unit}`;
  return { subject, html };
}

/**
 * 处理一轮巡检的告警。
 * @param {{entries:Array, alertCfg:object, statePath:string, log:Function}} opts
 * @returns {Promise<{alerts:number, recovers:number, skipped?:string}>}
 */
export async function runAlerts({ entries, alertCfg, statePath, log = () => {} }) {
  const cfg = alertCfg || {};
  if (!cfg.enable) return { alerts: 0, recovers: 0, skipped: 'disabled' };

  const receivers = parseReceivers(cfg.receivers);
  if (!receivers.length) {
    log('邮件告警已启用，但未配置收件人，跳过');
    return { alerts: 0, recovers: 0, skipped: 'no-receivers' };
  }
  const smtp = cfg.smtp || {};
  if (!smtp.host || !smtp.auth?.user) {
    log('邮件告警已启用，但 SMTP 配置不完整，跳过');
    return { alerts: 0, recovers: 0, skipped: 'no-smtp' };
  }

  const failTimes = Math.max(1, Number(cfg.threshold?.failTimes ?? 3));
  const recoverTimes = Math.max(1, Number(cfg.threshold?.recoverTimes ?? 3));
  // 性能阈值：0 = 关闭；TTFT 默认 3000ms，TPOT 默认 200ms/token
  const perfLimits = { ttft: perfLimitOf(cfg, 'ttft'), tpot: perfLimitOf(cfg, 'tpot') };

  let state = { models: {} };
  try {
    if (existsSync(statePath)) {
      const doc = JSON.parse(await readFile(statePath, 'utf8'));
      if (doc && typeof doc === 'object' && doc.models) state = doc;
    }
  } catch (e) {
    log(`告警状态文件解析失败，按空状态处理: ${e.message}`);
  }
  const models = state.models || {};
  let alerts = 0;
  let recovers = 0;
  let perfAlerts = 0;
  let perfRecovers = 0;
  let smtpBroken = false;
  const alertNames = [];
  const recoverNames = [];
  const alertItems = [];
  const recoverItems = [];

  for (const e of entries) {
    const m = models[e.id] || { failStreak: 0, okStreak: 0, alerted: false };

    if (!e.ok) {
      m.failStreak = (Number(m.failStreak) || 0) + 1;
      m.okStreak = 0;
      m.lastError = String(e.error || '').slice(0, MAX_LAST_ERROR_CHARS);
      m.lastStatus = e.status ?? null;
      if (!m.firstFailAt) m.firstFailAt = e.at || new Date().toISOString();

      if (!m.alerted && m.failStreak >= failTimes && !smtpBroken) {
        const r = await sendHtmlMail(smtp, { to: receivers, ...buildAlertMail({ entry: e, m, templates: cfg.templates }) });
        if (r.ok) {
          m.alerted = true;
          m.alertedAt = new Date().toISOString();
          alerts++;
          alertNames.push(e.service || e.name);
          alertItems.push({
            name: e.service || e.name,
            reason: String(e.error || '').trim().slice(0, MAX_REASON_CHARS) || (e.status ? `HTTP ${e.status}` : '检测失败'),
            failStreak: m.failStreak,
          });
          log(`告警邮件已发送: ${e.service || e.name}（连续失败 ${m.failStreak} 次）`);
        } else {
          smtpBroken = true;
          log(`告警邮件发送失败（本轮不再尝试）: ${r.error}`);
        }
      }
    } else {
      m.okStreak = (Number(m.okStreak) || 0) + 1;
      m.failStreak = 0;
      if (m.alerted && m.okStreak >= recoverTimes && !smtpBroken) {
        const r = await sendHtmlMail(smtp, { to: receivers, ...buildRecoverMail({ entry: e, m, templates: cfg.templates }) });
        if (r.ok) {
          m.alerted = false;
          m.recoveredAt = new Date().toISOString();
          recovers++;
          recoverNames.push(e.service || e.name);
          {
            const start = m.firstFailAt ? Date.parse(m.firstFailAt) : NaN;
            const mins = Number.isFinite(start) ? Math.max(0, Math.round((Date.now() - start) / 60000)) : null;
            recoverItems.push({
              name: e.service || e.name,
              reason: String(e.error || '').trim().slice(0, MAX_REASON_CHARS) || '已恢复',
              downMinutes: mins,
              latencyMs: e.latencyMs ?? null,
            });
          }
          m.firstFailAt = null;
          log(`恢复邮件已发送: ${e.service || e.name}（连续成功 ${m.okStreak} 次）`);
        } else {
          smtpBroken = true;
          log(`恢复邮件发送失败（本轮不再尝试）: ${r.error}`);
        }
      }

      // ── 性能告警：TTFT / TPOT（模型正常返回但变慢） ──
      if (String(e.kind || '') === 'chat') {
        m.perf = m.perf && typeof m.perf === 'object' ? m.perf : {};
        for (const metric of Object.keys(PERF_META)) {
          const meta = PERF_META[metric];
          // 非流式模型没有真实的 TTFT/TPOT（ttft 等于总耗时、tpot 由总耗时推算），
          // 不参与性能告警，避免升级后大量误报。
          if (e.streamed !== true) continue;
          // 单模型覆盖优先（id → name → 全局）；显式 0 表示该模型关闭该项
          const limit = perfLimitForEntry(cfg, metric, e);
          if (!limit) continue;
          const p = evalPerf(m.perf[metric], e[meta.field], limit, recoverTimes);
          m.perf[metric] = p.next;
          if (!p.action || smtpBroken) continue;
          const value = p.next.last;
          const shown = `${Number(value).toLocaleString('zh-CN')}${meta.unit}`;
          const limitShown = `${Number(limit).toLocaleString('zh-CN')}${meta.unit}`;
          const r = await sendHtmlMail(smtp, {
            to: receivers,
            ...buildPerfMail({ entry: e, metric, value, limit, phase: p.action, recoverTimes }),
          });
          if (!r.ok) {
            smtpBroken = true;
            log(`性能告警邮件发送失败（本轮不再尝试）: ${r.error}`);
            continue;
          }
          if (p.action === 'alert') {
            alerts++;
            perfAlerts++;
            alertNames.push(e.service || e.name);
            alertItems.push({ name: e.service || e.name, reason: `${meta.label} ${shown} 超阈值 ${limitShown}` });
            log(`性能告警邮件已发送: ${e.service || e.name}（${meta.label} ${shown} > ${limitShown}）`);
          } else {
            recovers++;
            perfRecovers++;
            recoverNames.push(e.service || e.name);
            recoverItems.push({ name: e.service || e.name, reason: `${meta.label} 回落至 ${shown}（阈值 ${limitShown}）`, latencyMs: e.latencyMs ?? null });
            log(`性能恢复邮件已发送: ${e.service || e.name}（${meta.label} ${shown} ≤ ${limitShown}）`);
          }
        }
      }
    }
    models[e.id] = m;
  }

  try {
    await writeFile(statePath, JSON.stringify({ updatedAt: new Date().toISOString(), models }, null, 2), 'utf8');
  } catch (e) {
    log(`告警状态写入失败: ${e.message}`);
  }
  return { alerts, recovers, perfAlerts, perfRecovers, alertNames, recoverNames, alertItems, recoverItems, failTimes, perfLimits };
}

/**
 * 把本轮告警/恢复汇总成京办（或站内信）卡片推送。
 * 与邮件相互独立：推送失败只记日志，不影响邮件结果。
 * @param {{jingbanCfg:object, alertNames?:string[], recoverNames?:string[],
 *          ok:number, total:number, runId:string, dataDir?:string, log?:Function}} opts
 */
/** 京办文案里的「连续失败次数」：优先用告警配置透传的阈值，缺省 3。 */
function failTimesOf(jingbanCfg) {
  const n = Number(jingbanCfg?.failTimes ?? jingbanCfg?.threshold?.failTimes);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

export async function pushRoundNotices({
  jingbanCfg,
  alertNames = [],
  recoverNames = [],
  alertItems = [],
  recoverItems = [],
  failTimes = null,
  ok = 0,
  total = 0,
  runId = '',
  dataDir = '',
  log = () => {},
}) {
  if (!jingbanCfg || !jingbanCfg.enable) return { pushed: 0, failed: 0, skipped: 'disabled' };
  if (!alertNames.length && !recoverNames.length) return { pushed: 0, failed: 0, skipped: 'nothing' };

  const cfg = { ...jingbanCfg, dataDir: dataDir || jingbanCfg.dataDir };
  let pushed = 0;
  let failed = 0;

  const send = async (kind, names, items) => {
    const detail = (items || []).filter((x) => x && x.name);
    const withReason = detail.length
      ? detail.slice(0, 10).map((x) => ({ name: x.name, reason: x.reason }))
      : names.slice(0, 10).map((name) => ({ name }));
    const downs = detail.map((x) => x.downMinutes).filter((v) => typeof v === 'number');
    const lats = detail.map((x) => x.latencyMs).filter((v) => typeof v === 'number');
    const extra = {
      time: fmtLocal(new Date().toISOString()),
      threshold: Number(failTimes) > 0 ? Number(failTimes) : failTimesOf(jingbanCfg),
      down_minutes: downs.length ? `${Math.max(...downs)} 分钟` : '—',
      latency_ms: lats.length ? Math.round(lats.reduce((a, b) => a + b, 0) / lats.length) : null,
    };
    const card = buildCard({
      kind,
      items: withReason,
      ok,
      total,
      runId,
      templates: jingbanCfg.templates,
      extra,
    });
    try {
      const r = await pushNotice(cfg, card, { log });
      pushed++;
      log(`[jingban] ${kind === 'recover' ? '恢复' : '告警'}已推送 ${names.length} 个：${r.noticeId}（${r.status}）`);
      return r;
    } catch (e) {
      failed++;
      log(`[jingban] ${kind === 'recover' ? '恢复' : '告警'}推送失败：${e.message}`);
      return null;
    }
  };

  if (alertNames.length) await send('alert', alertNames, alertItems);
  if (recoverNames.length) await send('recover', recoverNames, recoverItems);
  return { pushed, failed };
}

export { buildAlertMail, buildRecoverMail, buildPerfMail };
