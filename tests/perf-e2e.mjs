/**
 * 端到端验证（手动跑）：真引擎 + 假模型 + 假 SMTP
 *   node tests/perf-e2e.mjs
 *
 * 覆盖：probe.mjs 测出 TTFT/TPOT → server 存 status → alert.mjs 判定 → mailer 发信。
 * 1) 慢模型（首字节 3.5s）首轮 → 「⚠️ 性能告警 · TTFT」
 * 2) 切快模型（首字节 100ms）连跑 recoverTimes 轮 → 「🟢 性能恢复 · TTFT」
 */
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LOOPBACK = '127.0.0.1';

/* ── 假 OpenAI 流式接口 ── */
let mode = 'slow';
const modelSrv = http.createServer(async (req, res) => {
  const chunks = [];
  let body = '';
  req.on('data', (c) => (body += c));
  await new Promise((r) => req.on('end', r));
  res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const firstDelay = mode === 'slow' ? 3500 : 100;
  const gap = mode === 'slow' ? 120 : 10;
  await sleep(firstDelay);
  const tokens = 10;
  for (let i = 0; i < tokens; i++) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'x' } }] })}\n\n`);
    if (i < tokens - 1) await sleep(gap);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 5, completion_tokens: tokens } })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
});
await new Promise((r) => modelSrv.listen(0, LOOPBACK, r));
const modelPort = modelSrv.address().port;

/* ── 假 SMTP ── */
const mails = [];
const smtpSrv = net.createServer((sock) => {
  let buf = '';
  let inData = false;
  let data = '';
  sock.write('220 fake ready\r\n');
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    if (inData) {
      data += buf; buf = '';
      const end = data.indexOf('\r\n.\r\n');
      if (end < 0) return;
      mails.push(data.slice(0, end)); data = ''; inData = false;
      sock.write('250 queued\r\n');
      return;
    }
    let idx;
    while ((idx = buf.indexOf('\r\n')) >= 0) {
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const cmd = line.toUpperCase();
      if (cmd.startsWith('EHLO')) sock.write('250 fake\r\n');
      else if (cmd.startsWith('AUTH LOGIN')) sock.write('334 VXNlcm5hbWU6\r\n');
      else if (cmd.startsWith('MAIL FROM') || cmd.startsWith('RCPT TO')) sock.write('250 ok\r\n');
      else if (cmd === 'DATA') { inData = true; sock.write('354 go\r\n'); }
      else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
      else sock.write('235 ok\r\n');
    }
  });
});
await new Promise((r) => smtpSrv.listen(0, LOOPBACK, r));
const smtpPort = smtpSrv.address().port;

/* ── 临时数据目录 ── */
const dataDir = await mkdtemp(join(tmpdir(), 'probe-e2e-'));
const catalog = {
  generatedAt: new Date().toISOString(),
  sheetOrder: ['Mock'],
  entries: [{
    id: 'Mock|mock-chat|mock',
    sheet: 'Mock', service: 'Mock', name: 'mock-chat', exampleModel: 'mock-chat',
    kind: 'chat', include: 'include', includeReason: '在用',
    url: `http://${LOOPBACK}:${modelPort}/v1/chat/completions`,
    requestExample: JSON.stringify({ model: 'mock-chat', messages: [{ role: 'user', content: 'hi' }] }),
  }],
};
const overrides = {
  settings: {
    alert: {
      enable: true,
      receivers: 'ops@example.com',
      smtp: { host: LOOPBACK, port: smtpPort, secure: false, auth: { user: 'probe@example.com', pass: 'x' } },
      threshold: { failTimes: 1, recoverTimes: 2, ttftMs: 3000, tpotMs: 200 },
    },
    jingban: { enable: false },
  },
};
await writeFile(join(dataDir, 'catalog.json'), JSON.stringify(catalog, null, 2));
await writeFile(join(dataDir, 'keys.json'), JSON.stringify({ Mock: 'sk-mock' }, null, 2));
await writeFile(join(dataDir, 'overrides.json'), JSON.stringify(overrides, null, 2));

/* ── 起引擎（随机空闲端口，避开别人占用的 8799） ── */
const portSrv = net.createServer();
await new Promise((r) => portSrv.listen(0, LOOPBACK, r));
const enginePort = portSrv.address().port;
await new Promise((r) => portSrv.close(r));
const engine = spawn(process.execPath, ['engine/server.mjs', '--port', String(enginePort), '--data', dataDir], {
  cwd: process.cwd(), stdio: ['ignore', 'pipe', 'pipe'],
});
let engineLog = '';
engine.stdout.on('data', (d) => (engineLog += d));
engine.stderr.on('data', (d) => (engineLog += d));
const base = `http://${LOOPBACK}:${enginePort}`;
let engineUp = false;
for (let i = 0; i < 80; i++) {
  try {
    const r = await fetch(base + '/api/catalog');
    const ct = r.headers.get('content-type') || '';
    if (r.ok && ct.includes('json')) { engineUp = true; break; }
  } catch { /* not yet */ }
  await sleep(250);
}
if (!engineUp) {
  engine.kill();
  console.log('engine 未就绪，日志：\n' + engineLog);
  process.exit(1);
}

async function probeOnce() {
  const r = await fetch(base + '/api/probe', { method: 'POST' });
  if (!r.ok) throw new Error('probe 触发失败 ' + r.status + ' ' + (await r.text()).slice(0, 200));
  for (let i = 0; i < 120; i++) {
    await sleep(300);
    const s = await (await fetch(base + '/api/probe/status')).json();
    if (!s.running) return s;
  }
  throw new Error('probe 超时');
}

const errors = [];
const check = (cond, msg) => { if (!cond) { errors.push(msg); console.log('FAIL', msg); } else console.log('ok  ', msg); };

const subjectOf = (raw) => {
  const m = /^Subject: (.*)$/m.exec(raw) || [];
  const e = /\?B\?(.+)\?=/.exec(m[1] || '');
  return e ? Buffer.from(e[1], 'base64').toString('utf8') : (m[1] || '');
};

try {
  /* 1) 慢模型 → TTFT 告警 */
  await probeOnce();
  const { readFile } = await import('node:fs/promises');
  const status = JSON.parse(await readFile(join(dataDir, 'out', 'status.json'), 'utf8'));
  const row = (status.entries || []).find((x) => x.name === 'mock-chat') || {};
  check(Number(row.ttftMs) >= 3000, `status.json 里 ttftMs=${row.ttftMs}（应 ≥3000）`);
  await sleep(1200);
  check(mails.length === 1, `首轮发出 1 封邮件（实际 ${mails.length}）`);
  check(/性能告警/.test(subjectOf(mails[0] || '')) && /TTFT/.test(subjectOf(mails[0] || '')),
    `第 1 封是 TTFT 性能告警：${subjectOf(mails[0] || '')}`);

  /* 2) 慢模型再跑一轮 → 不重复 */
  await probeOnce();
  await sleep(800);
  check(mails.length === 1, `重复超阈值不再发（实际 ${mails.length}）`);

  /* 3) 切快模型，连续 2 轮 → 性能恢复 */
  mode = 'fast';
  await probeOnce();
  await sleep(800);
  check(mails.length === 1, `第 1 轮回落不发恢复（实际 ${mails.length}）`);
  await probeOnce();
  await sleep(1200);
  check(mails.length === 2, `第 2 轮回落发恢复（实际 ${mails.length}）`);
  check(/性能恢复/.test(subjectOf(mails[1] || '')), `第 2 封是性能恢复：${subjectOf(mails[1] || '')}`);
} catch (e) {
  errors.push(String(e.message || e));
  console.log('ERROR', e);
} finally {
  engine.kill();
  modelSrv.close();
  smtpSrv.close();
  if (errors.length) console.log('\n--- engine log ---\n' + engineLog.slice(-3000));
  await rm(dataDir, { recursive: true, force: true });
}

console.log(errors.length ? `\nFAILED (${errors.length})` : '\nALL PASS');
process.exit(errors.length ? 1 : 0);
