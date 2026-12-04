import test from 'node:test';
import assert from 'node:assert/strict';

import { renderTemplate, buildCard, MAX_CONTENT, MAX_TITLE } from '../engine/jingban.mjs';
import { buildAlertMail, buildRecoverMail } from '../engine/alert.mjs';

const len = (s) => Array.from(String(s)).length;

test('renderTemplate：替换已知变量，未知占位符原样保留', () => {
  const out = renderTemplate('{{a}}-{{ b }}-{{c}}', { a: 'x', b: 'y' });
  assert.equal(out, 'x-y-{{c}}');
  assert.equal(renderTemplate('{{n}}', { n: 0 }), '0');
  assert.equal(renderTemplate('', {}), '');
});

test('buildCard：未配置模板时与旧行为一致（不传 templates）', () => {
  const a = buildCard({ kind: 'alert', items: [{ name: 'm1', reason: '超时' }], ok: 9, total: 10, runId: 'r1' });
  const b = buildCard({ kind: 'alert', items: [{ name: 'm1', reason: '超时' }], ok: 9, total: 10, runId: 'r1', templates: null });
  assert.deepEqual(a, b);
  assert.equal(a.title, '大模型接口告警');
});

test('buildCard：配置模板后按变量渲染，并保留轮次号', () => {
  const card = buildCard({
    kind: 'alert',
    items: [{ name: 'qwen', reason: '503' }, { name: 'glm' }],
    ok: 112,
    total: 117,
    runId: '2026-12-04T03-38-21-185Z',
    templates: {
      alertTitle: '巡检发现异常',
      alertBody: '{{count}} 个模型挂了：{{names}}（{{ok}}/{{total}}）',
    },
  });
  assert.equal(card.title, '巡检发现异常');
  assert.match(card.content, /^2 个模型挂了：qwen\(503\)、glm（112\/117）/);
  assert.match(card.content, /#-21-185Z$/);
});

test('buildCard：模板渲染后仍受 12/75 字上限约束', () => {
  const card = buildCard({
    kind: 'recover',
    items: Array.from({ length: 30 }, (_, i) => ({ name: 'model-' + i })),
    ok: 1,
    total: 1,
    runId: 'abcdefgh',
    templates: { recoverTitle: '这是一条明显超过十二个字的恢复标题', recoverBody: '恢复了很多：{{names}}' },
  });
  assert.ok(len(card.title) <= MAX_TITLE, 'title 超限');
  assert.ok(len(card.content) <= MAX_CONTENT, 'content 超限');
});

test('buildAlertMail：配置 subjectAlert 后使用模板，未配置用默认', () => {
  const entry = { service: 'qwen36', status: 503, error: 'upstream error', url: 'http://x/v1' };
  const m = { failStreak: 3 };

  const def = buildAlertMail({ entry, m });
  assert.equal(def.subject, '【大模型接口告警】qwen36 检测异常');

  const custom = buildAlertMail({ entry, m, templates: { subjectAlert: '[巡检]{{name}} 挂了({{status}})' } });
  assert.equal(custom.subject, '[巡检]qwen36 挂了(503)');
});

test('buildRecoverMail：配置 subjectRecover 后使用模板', () => {
  const entry = { service: 'glm', status: 200, latencyMs: 812 };
  const m = { failStreak: 0 };
  assert.equal(buildRecoverMail({ entry, m }).subject, '【大模型接口恢复】glm 已恢复正常');
  const custom = buildRecoverMail({ entry, m, templates: { subjectRecover: '[恢复]{{name}} 恢复，{{latencyMs}}ms' } });
  assert.equal(custom.subject, '[恢复]glm 恢复，812ms');
});

test('buildCard：models_bullets 只列名称，models_list 带原因', () => {
  const items = [
    { name: 'deepseek-v3', reason: 'HTTP 502' },
    { name: 'glm-4-air', reason: '空响应' },
    { name: 'qwen3-27b' },
  ];
  const tpl = {
    alertTitle: '模型不可用',
    alertBody: '### 异常模型\n\n{{models_bullets}}\n\n合计 {{count}} 个',
    recoverTitle: '模型已恢复',
    recoverBody: '{{models_list}}',
  };
  const card = buildCard({ kind: 'alert', items, ok: 10, total: 13, runId: '2026-12-04T01-55-14-520Z', templates: tpl });
  assert.match(card.content, /- deepseek-v3$/m);
  assert.match(card.content, /- glm-4-air$/m);
  assert.match(card.content, /- qwen3-27b$/m);
  assert.doesNotMatch(card.content, /- deepseek-v3：/m);
  assert.match(card.content, /合计 3 个/);

  const recover = buildCard({ kind: 'recover', items, ok: 13, total: 13, runId: 'x', templates: tpl });
  assert.match(recover.content, /- deepseek-v3：HTTP 502/);
  assert.match(recover.content, /- qwen3-27b：异常/);
});
