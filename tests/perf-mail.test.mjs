import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runAlerts } from '../engine/alert.mjs';

/** 极简假 SMTP（明文），只够跑通 mailer.mjs 的握手与 DATA。 */
function startFakeSmtp() {
  const messages = [];
  const server = net.createServer((sock) => {
    let buf = '';
    let inData = false;
    let data = '';
    sock.write('220 fake-smtp ready\r\n');
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      if (inData) {
        data += buf;
        buf = '';
        const end = data.indexOf('\r\n.\r\n');
        if (end < 0) return;
        messages.push(data.slice(0, end));
        data = '';
        inData = false;
        sock.write('250 queued\r\n');
        return;
      }
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const cmd = line.toUpperCase();
        if (cmd.startsWith('EHLO')) sock.write('250 fake-smtp\r\n');
        else if (cmd.startsWith('AUTH LOGIN')) sock.write('334 VXNlcm5hbWU6\r\n');
        else if (cmd === '235') sock.write('235 ok\r\n');
        else if (cmd.startsWith('MAIL FROM') || cmd.startsWith('RCPT TO')) sock.write('250 ok\r\n');
        else if (cmd === 'DATA') { inData = true; sock.write('354 go ahead\r\n'); }
        else if (cmd === 'QUIT') { sock.write('221 bye\r\n'); sock.end(); }
        else sock.write('235 ok\r\n');
      }
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, messages, port: server.address().port })));
}

function decodeSubject(raw) {
  const m = /^Subject: (.*)$/m.exec(raw);
  if (!m) return '';
  const v = m[1];
  const e = /\?B\?(.+)\?=/.exec(v);
  return e ? Buffer.from(e[1], 'base64').toString('utf8') : v;
}

test('runAlerts：TTFT 超阈值发性能告警，不重复；回落 recoverTimes 轮后发性能恢复', async () => {
  const { server, messages, port } = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'perf-'));
  const statePath = join(dir, 'alert-state.json');
  const alertCfg = {
    enable: true,
    receivers: 'ops@example.com',
    smtp: { host: '127.0.0.1', port, secure: false, auth: { user: 'probe@example.com', pass: 'x' } },
    threshold: { failTimes: 2, recoverTimes: 2, ttftMs: 3000, tpotMs: 200 },
  };
  const entry = (ttft, tpot, over = {}) => ({
    id: 'm1', name: 'deepseek-v4', service: 'DeepSeek', kind: 'chat', ok: true,
    url: 'http://x/v1/chat/completions', at: new Date().toISOString(),
    latencyMs: 900, ttftMs: ttft, tpotMs: tpot, streamed: true, ...over,
  });
  try {
    // 1) 首轮 TTFT 3500ms → 告警
    let r = await runAlerts({ entries: [entry(3500, 80)], alertCfg, statePath, log: () => {} });
    assert.equal(r.alerts, 1);
    assert.equal(r.perfAlerts, 1);
    assert.equal(messages.length, 1);
    assert.match(decodeSubject(messages[0]), /性能告警.*TTFT/);
    assert.match(decodeSubject(messages[0]), /3,500ms/);

    // 2) 再次超阈值 → 不重复
    r = await runAlerts({ entries: [entry(4200, 80)], alertCfg, statePath, log: () => {} });
    assert.equal(r.alerts, 0);
    assert.equal(messages.length, 1);

    // 3) TPOT 超阈值 → 独立的一条 TPOT 告警
    r = await runAlerts({ entries: [entry(900, 260)], alertCfg, statePath, log: () => {} });
    assert.equal(r.perfAlerts, 1);
    assert.equal(messages.length, 2);
    assert.match(decodeSubject(messages[1]), /性能告警.*TPOT/);

    // 4) 两项都回落：TTFT 第 2 轮先恢复（第 3 轮已是 ok1），TPOT 第 2 轮恢复
    r = await runAlerts({ entries: [entry(700, 90)], alertCfg, statePath, log: () => {} });
    assert.equal(r.perfRecovers, 1);
    assert.match(decodeSubject(messages[2]), /性能恢复.*TTFT/);
    r = await runAlerts({ entries: [entry(650, 80)], alertCfg, statePath, log: () => {} });
    assert.equal(r.perfRecovers, 1);
    assert.match(decodeSubject(messages[3]), /性能恢复.*TPOT/);
    assert.equal(messages.length, 4);

    const st = JSON.parse(await readFile(statePath, 'utf8'));
    assert.equal(st.models.m1.perf.ttft.alerted, false);
    assert.equal(st.models.m1.perf.tpot.alerted, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('runAlerts：阈值填 0 关闭性能告警，非 chat 模型不参与', async () => {
  const { server, messages, port } = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'perf-'));
  const statePath = join(dir, 'alert-state.json');
  const mk = (threshold, kind = 'chat') => ({
    enable: true, receivers: 'ops@example.com',
    smtp: { host: '127.0.0.1', port, secure: false, auth: { user: 'probe@example.com', pass: 'x' } },
    threshold,
  });
  const entry = (kind) => ({
    id: `${kind}1`, name: 'x', service: 'X', kind, ok: true, url: 'http://x', at: new Date().toISOString(),
    latencyMs: 100, ttftMs: 9000, tpotMs: 900, streamed: true,
  });
  try {
    let r = await runAlerts({ entries: [entry('chat')], alertCfg: mk({ ttftMs: 0, tpotMs: 0 }), statePath, log: () => {} });
    assert.equal(r.alerts, 0);
    assert.equal(messages.length, 0);

    r = await runAlerts({ entries: [entry('embeddings')], alertCfg: mk({ ttftMs: 3000, tpotMs: 200 }), statePath, log: () => {} });
    assert.equal(r.alerts, 0);
    assert.equal(messages.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('runAlerts：单模型覆盖生效——大阈值模型不告警，0 表示该模型关闭', async () => {
  const { server, messages, port } = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'perf-'));
  const statePath = join(dir, 'alert-state.json');
  const smtp = { host: '127.0.0.1', port, secure: false, auth: { user: 'probe@example.com', pass: 'x' } };
  const alertCfg = {
    enable: true, receivers: 'ops@example.com', smtp,
    threshold: { failTimes: 2, recoverTimes: 2, ttftMs: 3000, tpotMs: 200, perModel: { lo: { ttftMs: 6000 } } },
  };
  const entry = (id, ttft) => ({
    id, name: id, service: id, kind: 'chat', ok: true, url: 'http://x', at: new Date().toISOString(),
    latencyMs: 500, ttftMs: ttft, tpotMs: 50, streamed: true,
  });
  try {
    // 4000ms：全局会告警，但 lo 覆盖到 6000 → 不告警
    let r = await runAlerts({ entries: [entry('lo', 4000), entry('hi', 4000)], alertCfg, statePath, log: () => {} });
    assert.equal(r.perfAlerts, 1, '只有 hi 触发');
    assert.equal(r.alertItems.length, 1);
    assert.equal(r.alertItems[0].name, 'hi');

    // 关掉 hi 的 TTFT（0）后，6000ms 也不再告警
    const cfg2 = { ...alertCfg, threshold: { ...alertCfg.threshold, perModel: { lo: { ttftMs: 6000 }, hi: { ttftMs: 0 } } } };
    const before = messages.length;
    r = await runAlerts({ entries: [entry('hi', 6000)], alertCfg: cfg2, statePath, log: () => {} });
    assert.equal(r.perfAlerts, 0);
    assert.equal(messages.length, before);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});

test('runAlerts：非流式结果（streamed!==true）不触发性能告警', async () => {
  const { server, messages, port } = await startFakeSmtp();
  const dir = await mkdtemp(join(tmpdir(), 'perf-'));
  const statePath = join(dir, 'alert-state.json');
  const smtp = { host: '127.0.0.1', port, secure: false, auth: { user: 'probe@example.com', pass: 'x' } };
  const alertCfg = { enable: true, receivers: 'ops@example.com', smtp, threshold: { failTimes: 2, recoverTimes: 2, ttftMs: 1000, tpotMs: 1 } };
  const mk = (id, streamed) => ({
    id, name: id, service: id, kind: 'chat', ok: true, url: 'http://x', at: new Date().toISOString(),
    latencyMs: 5000, ttftMs: 5000, tpotMs: 0.5, streamed,
  });
  try {
    const r = await runAlerts({ entries: [mk('non-stream', false), mk('unknown', undefined), mk('stream', true)], alertCfg, statePath, log: () => {} });
    assert.equal(r.perfAlerts, 1);
    assert.equal(r.alertItems[0].name, 'stream');
    assert.equal(messages.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
    await new Promise((r) => server.close(r));
  }
});
