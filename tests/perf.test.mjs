import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalPerf, perfLimitOf, perfLimitForEntry, DEFAULT_PERF_LIMITS, buildPerfMail } from '../engine/alert.mjs';

test('perfLimitOf：未配置用默认（TTFT 3000 / TPOT 200），显式 0 关闭', () => {
  assert.equal(DEFAULT_PERF_LIMITS.ttftMs, 3000);
  assert.equal(perfLimitOf({}, 'ttft'), 3000);
  assert.equal(perfLimitOf({ threshold: {} }, 'tpot'), 200);
  assert.equal(perfLimitOf({ threshold: { ttftMs: 5000 } }, 'ttft'), 5000);
  assert.equal(perfLimitOf({ threshold: { ttftMs: 0 } }, 'ttft'), 0);
  assert.equal(perfLimitOf({ threshold: { ttftMs: '' } }, 'ttft'), 3000);
  assert.equal(perfLimitOf({ threshold: { ttftMs: -1 } }, 'ttft'), 0);
});

test('evalPerf：超阈值立即告警一次，不重复；回落 recoverTimes 轮后恢复', () => {
  let st = null;
  // 首轮超阈值 → alert
  let r = evalPerf(st, 3500, 3000, 3);
  assert.equal(r.action, 'alert');
  st = r.next;
  assert.equal(st.alerted, true);
  // 继续超阈值 → 不再重复告警
  r = evalPerf(st, 4200, 3000, 3);
  assert.equal(r.action, null);
  st = r.next;
  // 回落到阈值内：第 1、2 轮不发恢复
  r = evalPerf(st, 900, 3000, 3);
  assert.equal(r.action, null);
  st = r.next;
  r = evalPerf(st, 800, 3000, 3);
  assert.equal(r.action, null);
  st = r.next;
  // 第 3 轮 → recover
  r = evalPerf(st, 700, 3000, 3);
  assert.equal(r.action, 'recover');
  assert.equal(r.next.alerted, false);
});

test('evalPerf：阈值 0/缺失值/非数字不告警，也不会把已告警状态误清成恢复', () => {
  assert.equal(evalPerf(null, 9999, 0, 3).action, null);
  assert.equal(evalPerf(null, null, 3000, 3).action, null);
  assert.equal(evalPerf(null, undefined, 3000, 3).next.last, null);
  // 已在告警中，指标缺失时保持原态
  const r = evalPerf({ slow: 1, ok: 0, alerted: true, last: 3100 }, null, 3000, 3);
  assert.equal(r.action, null);
  assert.equal(r.next.alerted, true);
});

test('buildPerfMail：主题与正文带上指标、当前值与阈值', () => {
  const entry = { name: 'deepseek-v4', service: 'DeepSeek', url: 'http://x/v1', at: '2026-12-14T03:00:00.000Z', ttftMs: 3456, tpotMs: 88 };
  const a = buildPerfMail({ entry, metric: 'ttft', value: 3456, limit: 3000, phase: 'alert' });
  assert.match(a.subject, /性能告警/);
  assert.match(a.subject, /TTFT/);
  assert.match(a.subject, /3,456ms/);
  assert.match(a.subject, /3,000ms/);
  assert.match(a.html, /首 token 响应时间/);

  const r = buildPerfMail({ entry, metric: 'tpot', value: 88, limit: 200, phase: 'recover', recoverTimes: 3 });
  assert.match(r.subject, /性能恢复/);
  assert.match(r.subject, /TPOT/);
  assert.match(r.html, /连续 3 轮低于阈值/);
});

test('perfLimitForEntry：单模型 > 模型名 > 全局 > 默认；显式 0 真的关闭', () => {
  const cfg = {
    threshold: {
      ttftMs: 3000,
      perModel: {
        'a|1': { ttftMs: 6000 },
        'name-only': { tpotMs: 50 },
        'a|off': { ttftMs: 0 },
        'a|blank': { ttftMs: '' },
      },
    },
  };
  assert.equal(perfLimitForEntry(cfg, 'ttft', { id: 'a|1', name: 'x' }), 6000);
  assert.equal(perfLimitForEntry(cfg, 'tpot', { id: 'a|1', name: 'x' }), 200); // 未覆盖 → 全局默认 200
  assert.equal(perfLimitForEntry(cfg, 'tpot', { id: 'zz', name: 'name-only' }), 50); // 名字命中
  assert.equal(perfLimitForEntry(cfg, 'ttft', { id: 'a|off', name: 'x' }), 0); // 显式 0 关闭，不回退
  assert.equal(perfLimitForEntry(cfg, 'ttft', { id: 'a|blank', name: 'x' }), 3000); // 空串 → 回退全局
  assert.equal(perfLimitForEntry(cfg, 'ttft', { id: 'a|none' }), 3000);
  assert.equal(perfLimitForEntry({}, 'ttft', { id: 'a|none' }), 3000);
  assert.equal(perfLimitForEntry({ threshold: { tpotMs: 0 } }, 'tpot', { id: 'a' }), 0);
});
