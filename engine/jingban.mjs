/**
 * jingban.mjs — 京办通知开放接口客户端（零依赖，P1）
 *
 * 只负责「通知侧」：文本截断、卡片文案、查重、创建、发送、错误分类、状态查询。
 * 不参与探测与告警判定；调用方见 alert.mjs（P2 接入）。
 *
 * 依据《通知开放接口 2026-11-17》：
 *   - 鉴权固定 X-API-Key，缺失/错误 = HTTP 401
 *   - HTTP 200 也可能是失败，必须看响应 body.code：0000 / 4000 / 5000
 *   - 京办标题 ≤12 字；正文 ≤2000 字，按 markdown 解释
 *   - detailPath 必填，同源相对路径
 *   - 创建不幂等（发送前先 page 查重），send/cancel/withdraw 幂等
 *   - 发送异步：send 返回 SENDING，终态需轮询详情
 */

import { readFile } from 'node:fs/promises';
import { appendFileSync, existsSync, mkdirSync, renameSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const SERVICE_ACCOUNT_ID = '920000000000000012';
export const NOTICE_PATH = '/api/v1/open/notices';
export const MAX_TITLE = 12;
export const MAX_CONTENT = 2000;
export const ALLOWED_CHANNELS = ['IN_SITE', 'JINGBAN', 'BOTH'];
export const TERMINAL_STATUSES = ['SENT', 'SENT_WITH_FAILURES', 'FAILED', 'WITHDRAWN', 'CANCELED'];

/** 结构化请求日志：每行一条 JSON，默认 <dataDir>/out/jingban.log，超 5 MB 轮转为 .1。 */
export const REQUEST_LOG_FILE = 'jingban.log';
export const REQUEST_LOG_MAX_BYTES = 5 * 1024 * 1024;

function requestLogFile(cfg, deps) {
  if (deps.requestLog === false) return '';
  if (deps.requestLogPath) return deps.requestLogPath;
  if (!cfg.dataDir) return '';
  return join(cfg.dataDir, 'out', REQUEST_LOG_FILE);
}

function writeRequestLog(cfg, deps, entry) {
  const file = requestLogFile(cfg, deps);
  if (!file) return;
  try {
    mkdirSync(dirname(file), { recursive: true });
    if (existsSync(file) && statSync(file).size >= REQUEST_LOG_MAX_BYTES) {
      renameSync(file, `${file}.1`);
    }
    appendFileSync(
      file,
      `${JSON.stringify({ ts: new Date().toISOString(), keyMasked: maskKey(cfg.apiKey), ...entry })}\n`,
      'utf8',
    );
  } catch {
    /* 写日志失败不能影响通知投递 */
  }
}

/** 业务/传输错误。kind: auth | param | business | network | config */
export class JingbanError extends Error {
  constructor(kind, message, extra = {}) {
    super(message);
    this.name = 'JingbanError';
    this.kind = kind;
    this.httpStatus = extra.httpStatus ?? null;
    this.code = extra.code ?? null;
    this.retryable = extra.retryable ?? false;
    this.body = extra.body ?? null;
  }
}

/** 按「字符」截断（不是字节），超长补省略号。 */
export function fitText(value, max) {
  const chars = Array.from(String(value ?? ''));
  if (chars.length <= max) return chars.join('');
  if (max <= 1) return '…'.slice(0, max);
  return chars.slice(0, max - 1).join('') + '…';
}

/** 只显示 Key 末四位，用于日志/看板。 */
export function maskKey(key) {
  const s = String(key ?? '');
  if (!s) return '(未配置)';
  if (s.length <= 4) return '****';
  return '****' + s.slice(-4);
}

/** detailPath 同源相对路径校验，返回 null 表示合法，否则返回原因。 */
export function validateDetailPath(p) {
  const s = String(p ?? '');
  if (!s) return 'detailPath 不能为空';
  if (s.length > 2048) return 'detailPath 超过 2048 字符';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) return 'detailPath 不能包含 scheme';
  if (s.startsWith('//')) return 'detailPath 不能以 // 开头（协议相对地址）';
  if (!s.startsWith('/')) return 'detailPath 必须以 / 开头';
  if (s.includes('\\')) return 'detailPath 不能包含反斜杠';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(s)) return 'detailPath 不能包含控制字符';
  if (s.split('/').includes('..')) return 'detailPath 不能包含 .. 路径段';
  return null;
}

/** 归一化接收人；allFlag 一律剔除（开放接口禁止全员广播）。 */
export function normalizeRecipients(spec = {}) {
  const arr = (v) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
  return {
    roleCodes: arr(spec.roleCodes),
    deptIds: arr(spec.deptIds),
    userIds: arr(spec.userIds),
    allFlag: false,
  };
}

/**
 * 卡片文案默认模板：未配置 settings.jingban.templates 时使用。
 *
 * 注意：平台详情页按 CommonMark 渲染（不支持 GFM 表格）。写「| a | b |」表格时，
 * 连续几行会被合并成一个普通段落、`| --- |` 原样露出来。因此默认模板一律用列表；
 * `{{models_md_table}}` 仍保留，供确认支持表格的渲染端使用。
 */
export const DEFAULT_CARD_TEMPLATES = {
  alertTitle: '🔴 故障告警',
  alertBody: [
    '## 故障告警',
    '',
    '- **检测时间**：{{time}}',
    '- **连续失败次数**：{{threshold}} 次',
    '',
    '### 异常模型详情',
    '',
    '{{models_md_list}}',
    '',
    '### 服务状态',
    '',
    '- **{{ok_ratio}} 正常**',
    '',
    '> 请相关值班人员尽快排查异常模型，确认上游服务状态及错误码含义，必要时进行流量切换或降级处理。',
  ].join('\n'),
  recoverTitle: '🟢 故障恢复',
  recoverBody: [
    '## 故障恢复',
    '',
    '- **恢复时间**：{{time}}',
    '- **恢复模型数**：{{count}} 个',
    '- **故障持续时长**：{{down_minutes}}',
    '- **当前响应延迟**：{{latency_ms}}',
    '',
    '### 已恢复的模型',
    '',
    '{{recovered_md_list}}',
    '',
    '### 服务状态',
    '',
    '- **{{ok_ratio}} 正常**',
  ].join('\n'),
};

/**
 * 极简占位替换：{{key}} 用 vars 渲染，未知占位符原样保留（不吞内容、不抛错）。
 * @param {string} tpl
 * @param {Record<string, unknown>} vars
 */
export function renderTemplate(tpl, vars = {}) {
  return String(tpl ?? '').replace(/\{\{\s*([A-Za-z0-9_]+)\s*\}\}/g, (whole, key) =>
    (Object.prototype.hasOwnProperty.call(vars, key) && vars[key] != null ? String(vars[key]) : whole));
}

/**
 * 生成一条京办卡片文案（标题 ≤12、正文 ≤2000 字，markdown）。
 * kind: 'alert' | 'recover'
 * items: [{ name, reason }]（reason 可缺省）
 * templates: 可选的文案模板（settings.jingban.templates）；不传时沿用内置分支逻辑
 * extra: { time, threshold, gateway } 供模板使用的补充变量
 */
export function buildCard({ kind = 'alert', items = [], ok = 0, total = 0, runId = '', templates = null, extra = null }) {
  const short = (s, n) => fitText(String(s ?? '').replace(/\s+/g, ' ').trim(), n);
  const suffix = runId ? ` #${String(runId).slice(-8)}` : '';
  const budget = MAX_CONTENT - Array.from(suffix).length;

  // 每行错误详情预算：正文 2000 字内按行数摊分（60–400 字），行数多时自动收紧，
  // 避免旧版固定 60 字把错误码/原因截成残句。
  const rowCapFor = (n) => Math.max(60, Math.min(400, Math.floor((budget - 160) / Math.max(1, n))));

  const compose = (rowCap) => {
  const list = items.map((it) => ({ name: short(it.name, 40), reason: short(it.reason, rowCap) }));
  const isRecover = kind === 'recover';
  const tplIn = templates && typeof templates === 'object' ? templates : null;
  let head;

  // 模板渲染：未配置时用内置默认文案（与邮件告警同构的 markdown 结构）
  {
    // 空字符串/纯空白视作「未配置」，回退内置默认，避免发出只有标题的空卡片
    const pick = (k) => {
      const v = tplIn == null ? null : tplIn[k];
      return typeof v === 'string' && v.trim() ? v : null;
    };
    const tpl = {
      alertTitle: pick('alertTitle') ?? DEFAULT_CARD_TEMPLATES.alertTitle,
      alertBody: pick('alertBody') ?? DEFAULT_CARD_TEMPLATES.alertBody,
      recoverTitle: pick('recoverTitle') ?? DEFAULT_CARD_TEMPLATES.recoverTitle,
      recoverBody: pick('recoverBody') ?? DEFAULT_CARD_TEMPLATES.recoverBody,
    };
    const names = list.length
      ? list.map((x) => (x.reason ? `${x.name}(${x.reason})` : x.name)).join('、') + (list.length > 5 ? ' 等' : '')
      : '—';
    const table = list.length
      ? list.map((x) => `| ${x.name} | ${(x.reason || '异常').replace(/\|/g, '\\|')} |`).join('\n')
      : '| — | — |';
    const bullets = list.length ? list.map((x) => `- ${x.name}：${x.reason || '异常'}`).join('\n') : '- —';
    const nameBullets = list.length ? list.map((x) => `- ${x.name}`).join('\n') : '- —';
    const e = extra && typeof extra === 'object' ? extra : {};
    const inline = names;
    const ratio = total ? `${ok}/${total}` : '';
    const vars = {
      // ── 推荐写法（新名）──
      scene: isRecover ? '恢复' : '告警',
      count: list.length,
      total,
      ok_count: ok,
      ok_ratio: ratio,
      time: e.time ?? '',
      run_id: runId,
      threshold: e.threshold ?? '',
      gateway: e.gateway ?? '',
      models_inline: inline,
      models_md_table: table,
      models_md_list: bullets,
      models_md_bullets: nameBullets,
      model: list[0]?.name ?? '',
      model_reason: list[0]?.reason ?? '',
      down_minutes: e.down_minutes ?? '—',
      latency_ms: e.latency_ms == null ? '—' : `${e.latency_ms} ms`,
      fail_streak: e.fail_streak ?? '',
      // 恢复场景语义别名（与上面同值，写恢复模板时更直观）
      recovered_inline: inline,
      recovered_md_table: table,
      recovered_md_list: bullets,
      recovered_md_bullets: nameBullets,
      // ── 旧名兼容（勿在新模板里用）──
      names,
      name: list[0]?.name ?? '',
      reason: list[0]?.reason ?? '',
      ok,
      runId,
      okRatio: ratio,
      namesList: bullets,
      models_table: table,
      models_list: bullets,
      models_bullets: nameBullets,
      models: table,
    };
    const title = renderTemplate(isRecover ? tpl.recoverTitle : tpl.alertTitle, vars);
    let rawBody = String(renderTemplate(isRecover ? tpl.recoverBody : tpl.alertBody, vars))
      .replace(/\r\n/g, '\n')
      .trim();
    if (!rawBody) {
      // 模板渲染后为空（例如只写了取不到值的变量）同样回退默认正文
      const fallback = isRecover ? DEFAULT_CARD_TEMPLATES.recoverBody : DEFAULT_CARD_TEMPLATES.alertBody;
      rawBody = String(renderTemplate(fallback, vars)).replace(/\r\n/g, '\n').trim();
    }
    const multiline = rawBody.includes('\n');
    const content = multiline
      ? fitText(rawBody, MAX_CONTENT)
      : fitText(rawBody.replace(/\s+/g, ' ').trim(), budget) + suffix;
    return {
      title: fitText(String(title).replace(/\s+/g, ' ').trim(), MAX_TITLE),
      content,
      runId,
    };
  }
  };

  // 按行数给一个初始预算；若模板展开后仍超过平台 2000 字上限，再逐步收紧重渲染
  let rowCap = rowCapFor(items.length || 1);
  let out = compose(rowCap);
  let guard = 0;
  while (Array.from(out.content).length > MAX_CONTENT && rowCap > 60 && guard++ < 5) {
    rowCap = Math.max(60, Math.floor(rowCap * 0.8));
    out = compose(rowCap);
  }
  return out;
}


/** 从数据目录的独立文件读取 Key（不读 overrides，避免随配置回显给前端）。 */
export async function loadApiKey({ dataDir, apiKeyFile = 'jingban.key' } = {}) {
  if (!dataDir || !apiKeyFile) return '';
  try {
    return (await readFile(join(dataDir, apiKeyFile), 'utf8')).trim();
  } catch {
    return '';
  }
}

/** 校验调用配置，返回归一化后的对象；非法时抛 config 错误。 */
export function normalizeConfig(raw = {}) {
  const cfg = {
    enable: raw.enable !== false,
    baseUrl: String(raw.baseUrl || 'http://ai.zwfwj.bj.cegn').replace(/\/+$/, ''),
    apiKey: String(raw.apiKey || ''),
    apiKeyFile: String(raw.apiKeyFile || 'jingban.key'),
    dataDir: raw.dataDir || '',
    channel: String(raw.channel || 'BOTH').toUpperCase(),
    detailPath: String(raw.detailPath || ''),
    recipients: normalizeRecipients(raw.recipients),
    maxRecipients: Number(raw.maxRecipients) > 0 ? Number(raw.maxRecipients) : 50,
    dryRun: raw.dryRun === true,
    requestTimeoutMs: Number(raw.requestTimeoutMs) > 0 ? Number(raw.requestTimeoutMs) : 15000,
    retryDelaysMs: Array.isArray(raw.retryDelaysMs) ? raw.retryDelaysMs : [60_000, 120_000, 240_000],
  };
  if (!ALLOWED_CHANNELS.includes(cfg.channel)) {
    throw new JingbanError('config', `channel 取值不支持：${cfg.channel}（仅 IN_SITE / JINGBAN / BOTH）`);
  }
  const dpErr = validateDetailPath(cfg.detailPath);
  if (dpErr) throw new JingbanError('config', dpErr);
  const count =
    cfg.recipients.roleCodes.length + cfg.recipients.deptIds.length + cfg.recipients.userIds.length;
  if (count === 0) throw new JingbanError('config', '接收人为空：请显式配置 roleCodes / deptIds / userIds');
  if (count > cfg.maxRecipients) {
    throw new JingbanError('config', `接收人配置项 ${count} 个，超过上限 ${cfg.maxRecipients}`);
  }
  return cfg;
}

/* ------------------------------ HTTP ------------------------------ */

async function request(cfg, path, { method = 'GET', body, deps = {}, action = '' } = {}) {
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const url = `${cfg.baseUrl}${NOTICE_PATH}${path}`;
  const startedAt = Date.now();
  const done = (entry) =>
    writeRequestLog(cfg, deps, {
      action: action || `${method} ${path || '/'}`,
      method,
      path: `${NOTICE_PATH}${path}`,
      durationMs: Date.now() - startedAt,
      ...(deps.runId ? { runId: String(deps.runId) } : {}),
      ...entry,
    });

  const headers = { 'X-API-Key': cfg.apiKey, Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetchImpl(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(cfg.requestTimeoutMs),
    });
  } catch (e) {
    done({ ok: false, status: null, kind: 'network', message: String(e?.message || e).slice(0, 300) });
    throw new JingbanError('network', `请求失败：${e?.message || e}`, { retryable: true });
  }

  let json = null;
  const text = await res.text().catch(() => '');
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  const fail = (kind, message, extra) => {
    done({
      ok: false,
      status: res.status,
      kind,
      code: extra?.code ?? null,
      message: String(message).slice(0, 300),
    });
    return new JingbanError(kind, message, extra);
  };

  if (res.status === 401) {
    throw fail('auth', json?.message || 'Invalid API Key（HTTP 401）', {
      httpStatus: 401,
      code: json?.code ?? 401,
      body: json ?? text,
    });
  }
  if (res.status === 400) {
    throw fail('param', json?.message || '请求参数不合法（HTTP 400）', {
      httpStatus: 400,
      code: json?.code ?? 4000,
      body: json ?? text,
    });
  }
  if (res.status >= 500) {
    throw fail('network', `平台返回 HTTP ${res.status}`, {
      httpStatus: res.status,
      retryable: true,
      body: json ?? text,
    });
  }
  if (!json) {
    throw fail('network', `响应不是 JSON（HTTP ${res.status}）`, {
      httpStatus: res.status,
      retryable: true,
    });
  }

  const code = String(json.code ?? '');
  if (code === '0000') {
    done({
      ok: true,
      status: res.status,
      code,
      ...(json.data?.id ? { noticeId: String(json.data.id) } : {}),
      ...(json.data?.status ? { noticeStatus: json.data.status } : {}),
    });
    return { httpStatus: res.status, json, data: json.data };
  }

  const msg = String(json.message || '');
  // 可恢复的业务拒绝：发布端口暂不可用 / 出站事件写入失败（事务已回滚）
  const retryable = /暂不可用|出站事件写入失败|请稍后重试/.test(msg);
  throw fail('business', msg || `业务失败 code=${code}`, {
    httpStatus: res.status,
    code,
    retryable,
    body: json,
  });
}

/* --------------------------- 通知操作 --------------------------- */

export async function queryPage(cfg, filter = {}, deps = {}) {
  const body = {
    pageNo: filter.pageNo ?? 1,
    pageSize: Math.min(Math.max(filter.pageSize ?? 20, 1), 100),
    ...(filter.status ? { status: filter.status } : {}),
    ...(filter.channel ? { channel: filter.channel } : {}),
    ...(filter.title ? { title: filter.title } : {}),
    ...(filter.senderUserId ? { senderUserId: filter.senderUserId } : {}),
  };
  const { data } = await request(cfg, '/page', { method: 'POST', body, deps, action: 'page' });
  return { rows: data?.rows || [], total: data?.total ?? 0 };
}

/** 按 runId 查重：正文末尾的 #runId 是唯一锚点。返回命中的通知或 null。 */
export async function findExisting(cfg, { title, runId }, deps = {}) {
  if (!runId) return null;
  const anchor = `#${String(runId).slice(-8)}`;
  const { rows } = await queryPage(
    cfg,
    { title, senderUserId: SERVICE_ACCOUNT_ID, pageSize: 50 },
    deps,
  );
  return rows.find((r) => String(r.content || '').includes(anchor)) || null;
}

export async function createNotice(cfg, { title, content, detailPath, channel, recipients }, deps = {}) {
  const body = {
    title,
    content,
    // 正文格式：卡片正文是 markdown（标题/表格/引用），声明后可让平台按 markdown 渲染，
    // 否则会按纯文本原样显示 ## 与 | 管道符。
    contentFormat: 'MARKDOWN',
    detailPath,
    channel,
    recipientSpec: normalizeRecipients(recipients),
  };
  // 防御：绝不发送 allFlag
  delete body.recipientSpec.allFlag;
  const { data } = await request(cfg, '', { method: 'POST', body, deps, action: 'create' });
  if (!data?.id) throw new JingbanError('business', '创建成功但响应缺少 data.id', { body: data });
  return data;
}

/** 立即发送（服务端幂等）。返回 getNotice 的 data。 */
export async function sendNotice(cfg, id, deps = {}) {
  const { data } = await request(cfg, `/${encodeURIComponent(id)}/send`, {
    method: 'POST',
    deps,
    action: 'send',
  });
  return data ?? null;
}

export async function getNotice(cfg, id, deps = {}) {
  const { data } = await request(cfg, `/${encodeURIComponent(id)}`, { deps, action: 'get' });
  return data;
}

export async function getRecipients(cfg, id, deps = {}) {
  const { data } = await request(cfg, `/${encodeURIComponent(id)}/recipients`, {
    deps,
    action: 'recipients',
  });
  return data || [];
}

/**
 * 主入口：查重 → 创建 → 发送。
 * 返回 { ok, noticeId, deduped, status, dryRun? }
 */
export async function pushNotice(rawCfg, card, deps = {}) {
  const log = deps.log || (() => {});
  const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const cfg = normalizeConfig(rawCfg);

  if (!cfg.enable) {
    log('[jingban] 通道未启用，跳过');
    return { ok: false, skipped: true };
  }

  const title = fitText(card?.title, MAX_TITLE);
  let content = String(card?.content ?? '');
  if (!content.trim()) {
    // 兜底：任何情况下都不发「只有标题」的空卡片
    log('[jingban] 正文为空，已用兜底文案替代（检查 settings.jingban.templates）');
    content = String(card?.runId ? `异常模型请查看巡检看板 #${String(card.runId).slice(-8)}` : '异常模型请查看巡检看板');
  }
  if (Array.from(content).length > MAX_CONTENT) {
    throw new JingbanError('param', `正文超过 ${MAX_CONTENT} 字符（实际 ${Array.from(content).length}）`);
  }
  const runId = String(card?.runId || '');
  const opDeps = runId ? { ...deps, runId } : deps;

  if (cfg.dryRun) {
    log(`[jingban] DRY-RUN 标题=${title} 正文=${content}`);
    log(
      `[jingban] DRY-RUN 渠道=${cfg.channel} detailPath=${cfg.detailPath} 接收人=${JSON.stringify(cfg.recipients)}`,
    );
    writeRequestLog(cfg, deps, {
      action: 'dry-run',
      method: '-',
      path: NOTICE_PATH,
      ok: true,
      status: 'DRY_RUN',
      durationMs: 0,
      ...(runId ? { runId } : {}),
    });
    return { ok: true, dryRun: true, noticeId: null, status: 'DRY_RUN' };
  }

  if (!cfg.apiKey) cfg.apiKey = await loadApiKey(cfg);
  if (!cfg.apiKey) {
    throw new JingbanError('auth', `未配置通知 Key（期望文件：${cfg.apiKeyFile}）`);
  }
  log(`[jingban] 使用 Key ${maskKey(cfg.apiKey)}，目标 ${cfg.baseUrl}`);

  // 1) 查重（创建不幂等）
  let existing = null;
  try {
    existing = await findExisting(cfg, { title, runId }, opDeps);
  } catch (e) {
    if (e instanceof JingbanError && e.kind === 'auth') throw e;
    log(`[jingban] 查重失败（继续创建）：${e.message}`);
  }

  if (existing) {
    log(`[jingban] 命中已有通知 ${existing.id}（状态 ${existing.status}），不再重复创建`);
    let status = existing.status;
    if (status === 'DRAFT' || status === 'SCHEDULED') {
      const sent = await sendNotice(cfg, existing.id, opDeps);
      status = sent?.status || 'SENDING';
    }
    return { ok: true, noticeId: String(existing.id), deduped: true, status };
  }

  // 2) 创建（网络类失败时先回查，避免重复草稿）
  let notice = null;
  let lastErr = null;
  for (let attempt = 0; attempt <= cfg.retryDelaysMs.length; attempt++) {
    try {
      notice = await createNotice(
        cfg,
        { title, content, detailPath: cfg.detailPath, channel: cfg.channel, recipients: cfg.recipients },
        opDeps,
      );
      break;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof JingbanError) || !e.retryable) throw e;
      log(`[jingban] 创建失败（第 ${attempt + 1} 次）：${e.message}`);
      if (attempt < cfg.retryDelaysMs.length) {
        await sleep(cfg.retryDelaysMs[attempt]);
        const again = await findExisting(cfg, { title, runId }, opDeps).catch(() => null);
        if (again) {
          notice = again;
          break;
        }
      }
    }
  }
  if (!notice) throw lastErr || new JingbanError('business', '创建通知失败');

  log(`[jingban] 已创建通知 ${notice.id}（状态 ${notice.status ?? 'DRAFT'}）`);

  // 3) 发送（幂等）
  let sent = null;
  for (let attempt = 0; attempt <= cfg.retryDelaysMs.length; attempt++) {
    try {
      sent = await sendNotice(cfg, notice.id, opDeps);
      break;
    } catch (e) {
      lastErr = e;
      if (!(e instanceof JingbanError) || !e.retryable) throw e;
      log(`[jingban] 发送失败（第 ${attempt + 1} 次）：${e.message}`);
      if (attempt < cfg.retryDelaysMs.length) await sleep(cfg.retryDelaysMs[attempt]);
    }
  }
  if (!sent && lastErr) throw lastErr;

  log(`[jingban] 已提交发送 ${notice.id}，状态 ${sent?.status ?? 'SENDING'}`);
  return { ok: true, noticeId: String(notice.id), deduped: false, status: sent?.status || 'SENDING' };
}
