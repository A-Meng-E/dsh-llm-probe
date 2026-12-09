import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  fitText,
  buildCard,
  validateDetailPath,
  normalizeRecipients,
  normalizeConfig,
  maskKey,
  loadApiKey,
  pushNotice,
  JingbanError,
  MAX_CONTENT,
  MAX_TITLE,
} from '../engine/jingban.mjs';

const BASE = 'http://ai.zwfwj.bj.cegn';

function cfg(over = {}) {
  return {
    enable: true,
    baseUrl: BASE,
    apiKey: 'test-key-1234',
    channel: 'BOTH',
    detailPath: '/portal/notices',
    recipients: { userIds: ['9001', '9002'] },
    dryRun: false,
    retryDelaysMs: [0, 0],
    ...over,
  };
}

function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

/** 记录调用并按路由返回的假 fetch */
function mockFetch(routes) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const path = u.pathname.replace('/api/v1/open/notices', '') || '/';
    const method = init.method || 'GET';
    let body = null;
    if (init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    calls.push({ path, method, body, headers: init.headers });
    const handler = routes[`${method} ${path}`] || routes['*'];
    if (!handler) throw new Error(`unexpected ${method} ${path}`);
    return handler({ path, method, body, calls });
  };
  return { fetchImpl, calls };
}

const ok = (data) => json(200, { code: '0000', message: 'SUCCESS', data });
const noop = () => {};

test('fitText 按字符截断并补省略号', () => {
  assert.equal(fitText('一二三四五', 5), '一二三四五');
  assert.equal(fitText('一二三四五六', 5), '一二三四…');
  assert.equal(fitText('😀😀😀😀😀😀', 3), '😀😀…');
  assert.equal(fitText('abc', 0), '');
});

test('buildCard 单模型告警：内置模板用列表（平台不支持表格）+ 服务状态', () => {
  const c = buildCard({ kind: 'alert', items: [{ name: 'autogen-x0zh', reason: '空后端' }], ok: 68, total: 69, runId: '18342' });
  assert.equal(c.title, '🔴 故障告警');
  assert.ok(Array.from(c.title).length <= MAX_TITLE);
  assert.ok(Array.from(c.content).length <= MAX_CONTENT);
  assert.match(c.content, /^## 故障告警/);
  assert.match(c.content, /- autogen-x0zh：空后端/);
  assert.match(c.content, /\*\*68\/69 正常\*\*/);
  // 多行正文不再追加轮次号
  assert.ok(!c.content.includes('#18342'));
  // CommonMark 会把连续「|」行并成一段，默认模板里不能再出现表格语法
  assert.ok(!/^\|.*\|$/m.test(c.content), '默认文案不应含 markdown 表格行');
});

test('buildCard 多模型：逐个进列表，不再「等」省略', () => {
  const items = [
    { name: 'a-model', reason: '超时' },
    { name: 'b-model', reason: '502' },
    { name: 'c-model', reason: '空后端' },
  ];
  const c3 = buildCard({ kind: 'alert', items, ok: 66, total: 69, runId: '1' });
  for (const it of items) assert.ok(c3.content.includes(`- ${it.name}：${it.reason}`));
  assert.ok(Array.from(c3.content).length <= MAX_CONTENT);

  const c5 = buildCard({
    kind: 'alert',
    items: [...items, { name: 'd-model', reason: '超时' }, { name: 'e-model', reason: '超时' }],
    ok: 64,
    total: 69,
    runId: '2',
  });
  assert.ok(c5.content.includes('- e-model：超时'));
  assert.ok(!c5.content.includes(' 等'));
  assert.ok(Array.from(c5.content).length <= MAX_CONTENT);
});

test('buildCard 恢复通知：列出恢复的模型与故障时长', () => {
  const c = buildCard({
    kind: 'recover',
    items: [{ name: 'a-model' }, { name: 'b-model' }],
    ok: 69,
    total: 69,
    runId: '9',
    extra: { down_minutes: '6 分钟', latency_ms: 120 },
  });
  assert.equal(c.title, '🟢 故障恢复');
  assert.match(c.content, /^## 故障恢复/);
  assert.match(c.content, /\*\*恢复模型数\*\*：2 个/);
  assert.match(c.content, /\*\*故障持续时长\*\*：6 分钟/);
  assert.match(c.content, /- a-model：/);
  assert.match(c.content, /- b-model：/);
  assert.ok(Array.from(c.content).length <= MAX_CONTENT);
});

test('超长模型名不会突破 2000 字上限', () => {
  const longName = 'very-long-model-name-' + 'x'.repeat(60);
  const c = buildCard({ kind: 'alert', items: [{ name: longName, reason: 'timeout-' + 'y'.repeat(40) }], ok: 1, total: 2, runId: '12345678' });
  assert.ok(Array.from(c.content).length <= MAX_CONTENT);
  assert.match(c.content, /very-long-model-name-/);
});

test('validateDetailPath 拒绝外链与穿越', () => {
  assert.equal(validateDetailPath('/portal/notices'), null);
  assert.match(validateDetailPath(''), /不能为空/);
  assert.match(validateDetailPath('portal/x'), /必须以 \/ 开头/);
  assert.match(validateDetailPath('//evil.com/x'), /协议相对/);
  assert.match(validateDetailPath('http://evil.com'), /scheme/);
  assert.match(validateDetailPath('javascript:alert(1)'), /scheme/);
  assert.match(validateDetailPath('/a/../b'), /\.\./);
  assert.match(validateDetailPath('/a\\b'), /反斜杠/);
  assert.match(validateDetailPath('/a\u0000b'), /控制字符/);
});

test('normalizeRecipients 丢弃 allFlag，normalizeConfig 校验配置', () => {
  const r = normalizeRecipients({ allFlag: true, userIds: ['9001'], roleCodes: [], deptIds: [] });
  assert.deepEqual(r, { roleCodes: [], deptIds: [], userIds: ['9001'], allFlag: false });

  assert.throws(() => normalizeConfig(cfg({ detailPath: '//x' })), /协议相对/);
  assert.throws(() => normalizeConfig(cfg({ channel: 'EMAIL' })), /channel/);
  assert.throws(() => normalizeConfig(cfg({ recipients: {} })), /接收人为空/);
  assert.throws(() => normalizeConfig(cfg({ recipients: { userIds: Array.from({ length: 51 }, (_, i) => String(i)) } })), /上限/);
});

test('maskKey 只露末四位', () => {
  assert.equal(maskKey('abcdefgh1234'), '****1234');
  assert.equal(maskKey(''), '(未配置)');
});

test('dryRun 只打日志、不发请求', async () => {
  const { fetchImpl, calls } = mockFetch({});
  const logs = [];
  const res = await pushNotice(cfg({ dryRun: true }), buildCard({ kind: 'alert', items: [{ name: 'a', reason: '超时' }], ok: 1, total: 2, runId: '5' }), {
    fetchImpl,
    log: (m) => logs.push(m),
  });
  assert.equal(res.dryRun, true);
  assert.equal(calls.length, 0);
  assert.ok(logs.some((l) => l.includes('DRY-RUN 标题=🔴 故障告警')));
});

test('正常流程：查重 → 创建 → 发送，接收人不含 allFlag', async () => {
  const { fetchImpl, calls } = mockFetch({
    'POST /page': () => ok({ rows: [], total: 0 }),
    'POST /': () => ok({ id: '7001', status: 'DRAFT' }),
    'POST /7001/send': () => ok({ id: '7001', status: 'SENDING' }),
  });
  const res = await pushNotice(cfg({ recipients: { allFlag: true, userIds: ['9001'] } }), buildCard({ kind: 'alert', items: [{ name: 'a', reason: '超时' }], ok: 68, total: 69, runId: '18342' }), {
    fetchImpl,
    sleep: noop,
    log: noop,
  });
  assert.equal(res.ok, true);
  assert.equal(res.noticeId, '7001');
  assert.equal(res.status, 'SENDING');
  assert.equal(calls.length, 3);

  const create = calls.find((c) => c.method === 'POST' && c.path === '/');
  assert.equal('allFlag' in create.body.recipientSpec, false);
  assert.deepEqual(create.body.recipientSpec.userIds, ['9001']);
  assert.equal(create.body.detailPath, '/portal/notices');
  assert.equal(create.body.contentFormat, 'MARKDOWN');
  assert.equal(create.body.channel, 'BOTH');
  assert.ok(create.headers['X-API-Key']);

  const page = calls.find((c) => c.path === '/page');
  assert.equal(page.body.senderUserId, '920000000000000012');
});

test('结构化请求日志：写入 dataDir/out/jingban.log，Key 只留掩码', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jb-log-'));
  try {
    const { fetchImpl } = mockFetch({
      'POST /page': () => ok({ rows: [], total: 0 }),
      'POST /': () => ok({ id: '7100', status: 'DRAFT' }),
      'POST /7100/send': () => ok({ id: '7100', status: 'SENT' }),
    });
    await pushNotice(
      cfg({ dataDir: dir }),
      buildCard({ kind: 'alert', items: [{ name: 'a', reason: '超时' }], ok: 0, total: 1, runId: 'r7100' }),
      { fetchImpl, sleep: noop, log: noop },
    );

    const text = await readFile(join(dir, 'out', 'jingban.log'), 'utf8');
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.action), ['page', 'create', 'send']);
    assert.ok(lines.every((l) => l.runId === 'r7100'));
    assert.ok(lines.every((l) => l.ok === true && typeof l.durationMs === 'number'));
    assert.equal(lines[1].noticeId, '7100');
    assert.equal(lines[2].noticeStatus, 'SENT');
    assert.ok(!text.includes('test-key-1234'));
    assert.ok(text.includes('****1234'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('查重命中：不重复创建，直接使用已有通知', async () => {  const { fetchImpl, calls } = mockFetch({
    'POST /page': () => ok({ rows: [{ id: '7002', content: '旧告警 #18342', status: 'SENT' }], total: 1 }),
  });
  const res = await pushNotice(cfg(), buildCard({ kind: 'alert', items: [{ name: 'a', reason: '超时' }], ok: 1, total: 2, runId: '18342' }), {
    fetchImpl,
    sleep: noop,
    log: noop,
  });
  assert.equal(res.deduped, true);
  assert.equal(res.noticeId, '7002');
  assert.equal(calls.length, 1);
});

test('401 归类 auth，不重试、不创建', async () => {
  const { fetchImpl, calls } = mockFetch({
    'POST /page': () => json(401, { code: 401, message: 'Invalid API Key' }),
  });
  await assert.rejects(
    pushNotice(cfg(), buildCard({ kind: 'alert', items: [{ name: 'a' }], ok: 0, total: 1, runId: '1' }), { fetchImpl, sleep: noop, log: noop }),
    (e) => e instanceof JingbanError && e.kind === 'auth' && e.httpStatus === 401,
  );
  assert.equal(calls.length, 1);
});

test('code 4000 归类 param，不重试', async () => {
  const { fetchImpl, calls } = mockFetch({
    'POST /page': () => ok({ rows: [], total: 0 }),
    'POST /': () => json(200, { code: '4000', message: '不支持全员广播' }),
  });
  await assert.rejects(
    pushNotice(cfg(), buildCard({ kind: 'alert', items: [{ name: 'a' }], ok: 0, total: 1, runId: '2' }), { fetchImpl, sleep: noop, log: noop }),
    (e) => e instanceof JingbanError && e.kind === 'business' && e.code === '4000' && !e.retryable,
  );
  assert.equal(calls.filter((c) => c.path === '/').length, 1);
});

test('「发布端口暂不可用」可重试，二次创建成功', async () => {
  let createCount = 0;
  const { fetchImpl, calls } = mockFetch({
    'POST /page': () => ok({ rows: [], total: 0 }),
    'POST /': () => {
      createCount++;
      if (createCount === 1) return json(200, { code: '5000', message: '通知发布端口暂不可用，发送失败，请稍后重试' });
      return ok({ id: '7003', status: 'DRAFT' });
    },
    'POST /7003/send': () => ok({ id: '7003', status: 'SENDING' }),
  });
  const res = await pushNotice(cfg(), buildCard({ kind: 'alert', items: [{ name: 'a' }], ok: 0, total: 1, runId: '3' }), {
    fetchImpl,
    sleep: noop,
    log: noop,
  });
  assert.equal(res.noticeId, '7003');
  assert.equal(createCount, 2);
  assert.ok(calls.filter((c) => c.path === '/page').length >= 2);
});

test('网络错误按退避重试，最终成功', async () => {
  let createCount = 0;
  const { fetchImpl } = mockFetch({
    'POST /page': () => ok({ rows: [], total: 0 }),
    'POST /': () => {
      createCount++;
      if (createCount === 1) throw new Error('ECONNRESET');
      return ok({ id: '7004', status: 'DRAFT' });
    },
    'POST /7004/send': () => ok({ id: '7004', status: 'SENDING' }),
  });
  const res = await pushNotice(cfg(), buildCard({ kind: 'alert', items: [{ name: 'a' }], ok: 0, total: 1, runId: '4' }), {
    fetchImpl,
    sleep: noop,
    log: noop,
  });
  assert.equal(res.noticeId, '7004');
  assert.equal(createCount, 2);
});

test('正文超过 2000 字直接拒绝', async () => {
  const { fetchImpl } = mockFetch({});
  await assert.rejects(
    pushNotice(cfg(), { title: 'x', content: '长'.repeat(2001), runId: '1' }, { fetchImpl, sleep: noop, log: noop }),
    (e) => e instanceof JingbanError && e.kind === 'param' && /正文超过 2000/.test(e.message),
  );
});

test('多行 markdown 正文不折叠空格也不追加轮次号', () => {
  const card = buildCard({
    kind: 'alert',
    items: [{ name: 'a', reason: 'b' }],
    ok: 1,
    total: 2,
    runId: '2026-12-04T01-55-14-520Z',
    templates: { alertTitle: 't', alertBody: '# 标题\n\n- x\n{{models_table}}' },
  });
  assert.ok(card.content.includes('\n'), '保留换行');
  assert.ok(card.content.includes('| a | b |'), '表格行');
  assert.ok(!card.content.includes('#-14-520Z'), '多行正文不追加轮次号');
});

test('loadApiKey 从数据目录读取独立 Key 文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'jb-'));
  try {
    await writeFile(join(dir, 'jingban.key'), '  abc12345\n', 'utf8');
    assert.equal(await loadApiKey({ dataDir: dir }), 'abc12345');
    assert.equal(await loadApiKey({ dataDir: dir, apiKeyFile: 'missing.key' }), '');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('pushRoundNotices：通道禁用时跳过', async () => {
  const { pushRoundNotices } = await import('../engine/alert.mjs');
  const r = await pushRoundNotices({ jingbanCfg: { enable: false }, alertNames: ['a'], ok: 0, total: 1, runId: '1' });
  assert.equal(r.skipped, 'disabled');
});

test('pushRoundNotices：dryRun 汇总告警与恢复卡片', async () => {
  const { pushRoundNotices } = await import('../engine/alert.mjs');
  const logs = [];
  const cfg = {
    enable: true,
    dryRun: true,
    channel: 'IN_SITE',
    detailPath: '/portal/notices',
    recipients: { userIds: ['9001'] },
  };
  const r = await pushRoundNotices({
    jingbanCfg: cfg,
    alertNames: ['模型A', '模型B', '模型C', '模型D', '模型E', '模型F'],
    recoverNames: ['模型G'],
    ok: 63,
    total: 69,
    runId: 'round-1',
    log: (s) => logs.push(s),
  });
  assert.deepEqual(r, { pushed: 2, failed: 0 });
  assert.ok(logs.some((s) => /DRY-RUN 标题=🔴 故障告警/.test(s)));
  assert.ok(logs.some((s) => /DRY-RUN 标题=🟢 故障恢复/.test(s)));
});
