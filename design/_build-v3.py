# 生成 v3：在 v2 基础上新增「运行日志」页
import io

src = 'ui-mockup-v2.html'
dst = 'ui-mockup-v3.html'
s = io.open(src, encoding='utf-8').read()

# 1) 新增 radio
s = s.replace(
    '<input class="rg" type="radio" name="nav" id="rg-adv">',
    '<input class="rg" type="radio" name="nav" id="rg-adv">\n<input class="rg" type="radio" name="nav" id="rg-logs">',
    1)

# 2) 页面显隐 + 导航高亮
s = s.replace(
    '  #rg-adv:checked    ~ .wrap #pg-adv{display:block}',
    '  #rg-adv:checked    ~ .wrap #pg-adv,\n  #rg-logs:checked   ~ .wrap #pg-logs{display:block}',
    1)
s = s.replace(
    '  #rg-adv:checked    ~ .wrap label[for="rg-adv"]{',
    '  #rg-logs:checked   ~ .wrap label[for="rg-logs"],\n  #rg-adv:checked    ~ .wrap label[for="rg-adv"]{',
    1)

# 3) 左栏入口（看板类，放在「模型详情」之后）
s = s.replace(
    '    <label for="rg-detail"><span class="ico">\U0001F4CB</span>模型详情</label>',
    '    <label for="rg-detail"><span class="ico">\U0001F4CB</span>模型详情</label>\n'
    '    <label for="rg-logs"><span class="ico">\U0001F4DC</span>运行日志<span class="cnt">3</span></label>',
    1)

# 4) 日志专用 CSS（插在说明区块规则前）
logcss = '''  /* ── 运行日志 ───────────────────────────────────────────── */
  .kpis{display:grid;grid-template-columns:repeat(4,1fr);gap:12px;padding:14px 0 4px}
  .kpi{border:1px solid var(--line);border-radius:var(--r);padding:12px 14px;background:#fff;min-width:0}
  .kpi .k{font-size:11.5px;color:var(--txt-3);display:flex;align-items:center;gap:6px}
  .kpi .v{font-size:20px;font-weight:700;margin-top:4px;letter-spacing:.3px}
  .kpi .v small{font-size:11.5px;font-weight:400;color:var(--txt-3);margin-left:3px}
  .kpi .d{font-size:11px;color:var(--txt-3);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  .kpi.bad .v{color:var(--bad)} .kpi.warn .v{color:var(--warn)}

  .logbar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:12px 18px;border-bottom:1px solid var(--line-soft)}
  .logbar .sp{flex:1}
  .logview{background:#0f172a;color:#cbd5e1;font-family:Consolas,"SF Mono",Monaco,monospace;
    font-size:12px;line-height:1.85;max-height:470px;overflow:auto;padding:7px 0}
  .lg{display:grid;grid-template-columns:46px 74px 52px minmax(0,1fr);gap:10px;padding:1px 16px;
    white-space:pre-wrap;word-break:break-word}
  .lg:hover{background:rgba(148,163,184,.08)}
  .lg .no{color:#475569;text-align:right;font-size:11px}
  .lg .ts{color:#64748b}
  .lg .lv{font-weight:700;font-size:11px;letter-spacing:.04em;letter-spacing:0}
  .lv.INFO{color:#60a5fa} .lv.WARN{color:#fbbf24} .lv.ERROR{color:#f87171} .lv.DEBUG{color:#94a3b8}
  .lg.err{background:rgba(248,113,113,.10);box-shadow:inset 3px 0 0 #f87171}
  .lg.wrn{box-shadow:inset 3px 0 0 #fbbf24}
  .lg .src{color:#a78bfa}
  .mark{background:#fde68a;color:#78350f;border-radius:3px;padding:0 2px}
  .logfoot{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:11px 18px;
    border-top:1px solid var(--line-soft);background:#fcfcfd;font-size:11.5px;color:var(--txt-3);flex-wrap:wrap}
  .errrow{display:grid;grid-template-columns:74px 66px minmax(0,1fr) 96px;gap:10px;align-items:center;
    padding:9px 0;border-bottom:1px dashed var(--line-soft);font-size:12px}
  .errrow:last-child{border-bottom:0}
  .errrow .m{font-family:Consolas,Monaco,monospace;font-size:11.5px;color:#b91c1c;
    overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .errrow .lnk{color:var(--primary);cursor:pointer;font-size:11.5px;text-align:right}

'''
anchor_css = '  /* ── 说明区块（示意图专用） ─────────────────────────────── */'
assert anchor_css in s
s = s.replace(anchor_css, logcss + anchor_css, 1)

page = '''    <!-- ═════════ 页面：运行日志 ═════════ -->
    <div class="page" id="pg-logs">
      <div class="phead">
        <div><h1>运行日志</h1><p>引擎输出、轮次记录、推送日志集中查看；默认跟随最新，可暂停后往上翻。</p></div>
        <div class="sp"></div>
        <span class="tag new">新增页面</span>
      </div>

      <section class="card" style="margin-bottom:14px">
        <div class="bd" style="padding-bottom:14px">
          <div class="kpis">
            <div class="kpi bad"><div class="k">\U0001F534 今日 ERROR</div><div class="v">3</div>
              <div class="d">最近 11:42:01 SMTP 认证失败</div></div>
            <div class="kpi warn"><div class="k">\U0001F7E1 今日 WARN</div><div class="v">12</div>
              <div class="d">其中 5 条为请求超时</div></div>
            <div class="kpi"><div class="k">\U0001F4C4 日志体积</div><div class="v">20.1<small>MB</small></div>
              <div class="d">probe.log.1 另有 21.0 MB（11-28 起）</div></div>
            <div class="kpi"><div class="k">\u27F3 采集方式</div><div class="v" style="font-size:14px;margin-top:7px">3 秒增量轮询</div>
              <div class="d">按字节偏移读取，不整文件重载</div></div>
          </div>
        </div>
      </section>

      <section class="card">
        <div class="hd">
          <h2>日志流</h2>
          <div class="sp"></div>
          <span class="sub">sk- 开头的密钥在服务端自动打码，单行最多 500 字</span>
        </div>

        <div class="logbar">
          <div class="seg"><b class="on">引擎日志</b><b>巡检轮次</b><b>京办推送</b><b>探测明细</b></div>
          <div class="fchips"><b class="on">全部</b><b>INFO</b><b>WARN</b><b>ERROR</b></div>
          <input type="text" class="w-m" value="smtp" placeholder="搜索：runId / 模型名 / 关键字">
          <select class="w-s" style="width:120px"><option>最近 1 小时</option><option>最近 15 分钟</option><option>今日</option></select>
          <div class="sp"></div>
          <button class="btn sm">\u23F8 暂停</button>
          <button class="btn sm ghost">\u2193 滚到底</button>
        </div>

        <div class="logview">
          <div class="lg"><span class="no">1288</span><span class="ts">11:41:58</span><span class="lv INFO">INFO</span><span><span class="src">[round]</span> start runId=2026-12-04T03-41-58-102Z targets=117 concurrency=8</span></div>
          <div class="lg"><span class="no">1289</span><span class="ts">11:41:59</span><span class="lv INFO">INFO</span><span><span class="src">[probe]</span> qwen36-27b-18 \u2192 200 ok 4213ms sheet=\u7535\u4fe1\u673a\u623f\u90e8\u7f72</span></div>
          <div class="lg wrn"><span class="no">1290</span><span class="ts">11:42:00</span><span class="lv WARN">WARN</span><span><span class="src">[probe]</span> sensevoice-small timeout after 120000ms url=172.26.154.80:8030/asr</span></div>
          <div class="lg"><span class="no">1291</span><span class="ts">11:42:00</span><span class="lv INFO">INFO</span><span><span class="src">[probe]</span> done ok=112 fail=5 skipped=0 duration=9812ms</span></div>
          <div class="lg err"><span class="no">1292</span><span class="ts">11:42:01</span><span class="lv ERROR">ERROR</span><span><span class="src">[alert]</span> <span class="mark">smtp</span> send failed: 535 authentication failed (alert@company.com)</span></div>
          <div class="lg"><span class="no">1293</span><span class="ts">11:42:02</span><span class="lv INFO">INFO</span><span><span class="src">[jingban]</span> notice sent channel=BOTH recipients=3 noticeId=8f2a91c4</span></div>
          <div class="lg wrn"><span class="no">1294</span><span class="ts">11:42:02</span><span class="lv WARN">WARN</span><span><span class="src">[alert]</span> \u8fde\u7eed\u5931\u8d25 2/3 \u672a\u8fbe\u9608\u503c\uff0c\u4e0d\u544a\u8b66 model=qwen36-27b-18</span></div>
          <div class="lg"><span class="no">1295</span><span class="ts">11:42:03</span><span class="lv INFO">INFO</span><span><span class="src">[status]</span> wrote status.json entries=117 generation=2026-12-04T03-42-03Z</span></div>
          <div class="lg"><span class="no">1296</span><span class="ts">11:42:03</span><span class="lv DEBUG">DEBUG</span><span><span class="src">[sched]</span> next tick in 60s, nextRoundAt=11:48:24</span></div>
        </div>

        <div class="logfoot">
          <span>\u5df2\u663e\u793a 200 \u884c\uff08\u6587\u4ef6\u5c3e\u90e8\uff09\u00b7 \u6700\u540e\u5237\u65b0 11:42:03 \u00b7 \u843d\u540e\u6587\u4ef6\u672b\u5c3e 0 \u5b57\u8282</span>
          <span style="display:flex;gap:8px;align-items:center">
            <button class="btn sm ghost">\u590d\u5236</button>
            <button class="btn sm ghost">\u4e0b\u8f7d</button>
            <button class="btn sm ghost">\u6253\u5f00\u76ee\u5f55</button>
            <button class="btn sm">\u52a0\u8f7d\u66f4\u65e9 200 \u884c</button>
          </span>
        </div>
      </section>

      <section class="card">
        <div class="hd"><h2>\u6700\u8fd1\u9519\u8bef</h2><div class="sp"></div><span class="sub">\u70b9\u53f3\u4fa7\u5b9a\u4f4d\u5230\u65e5\u5fd7\u6d41\u5bf9\u5e94\u884c</span></div>
        <div class="bd">
          <div class="errrow">
            <span class="dim">11:42:01</span><span class="tag bad">ERROR</span>
            <span class="m">[alert] smtp send failed: 535 authentication failed</span>
            <span class="lnk">\u5b9a\u4f4d \u203a</span>
          </div>
          <div class="errrow">
            <span class="dim">09:12:44</span><span class="tag bad">ERROR</span>
            <span class="m">[jingban] push failed status=401 invalid X-API-Key</span>
            <span class="lnk">\u5b9a\u4f4d \u203a</span>
          </div>
          <div class="errrow">
            <span class="dim">08:31:07</span><span class="tag bad">ERROR</span>
            <span class="m">[probe] fatal: catalog.json missing field entries</span>
            <span class="lnk">\u5b9a\u4f4d \u203a</span>
          </div>
          <div class="hintline" style="margin-top:12px">
            \u8fd9\u4e09\u6761\u540c\u65f6\u4f1a\u8fdb\u5165\u300c\u544a\u8b66\u4e0e\u901a\u77e5\u300d\u7684\u90ae\u4ef6\u6b63\u6587\uff1b\u65e5\u5fd7\u9875\u53ea\u662f\u540c\u4e00\u6570\u636e\u6e90\u7684\u53e6\u4e00\u4e2a\u89c6\u56fe\u3002
          </div>
        </div>
      </section>

      <section class="card">
        <div class="hd"><h2>\u6570\u636e\u6e90\u4e0e\u4fdd\u7559</h2></div>
        <div class="bd">
          <div class="row">
            <div class="lab"><b>\u5f15\u64ce\u65e5\u5fd7</b><span>probe.log / probe.log.1</span></div>
            <div class="fld">
              <span class="tag ro">\u5355\u6587\u4ef6\u7ea6 20 MB \u8f6e\u8f6c</span>
              <span class="tag ro">\u5f53\u524d 20.1 MB \u00b7 \u5907\u4efd 21.0 MB</span>
              <span class="hintline">stdout + stderr\uff0c\u542b [round] [probe] [alert] [jingban] [sched] \u524d\u7f00\u3002</span>
            </div>
          </div>
          <div class="row">
            <div class="lab"><b>\u8f6e\u6b21\u8bb0\u5f55</b><span>rounds.jsonl</span></div>
            <div class="fld">
              <span class="tag ro">\u6bcf\u8f6e\u4e00\u884c JSON</span>
              <span class="tag ro">\u53ef\u7528 runId \u53cd\u67e5</span>
            </div>
          </div>
          <div class="row">
            <div class="lab"><b>\u63a8\u9001\u65e5\u5fd7</b><span>jingban.log</span></div>
            <div class="fld">
              <span class="tag ro">\u542b SENT / FAILED / DRY-RUN</span>
              <span class="hintline">\u5bf9\u5e94\u300c\u544a\u8b66\u4e0e\u901a\u77e5 \u203a \u67e5\u770b\u6700\u8fd1\u901a\u77e5\u300d\u3002</span>
            </div>
          </div>
          <div class="row" style="border-bottom:0">
            <div class="lab"><b>\u63a2\u6d4b\u660e\u7ec6</b><span>probes.jsonl</span></div>
            <div class="fld">
              <span class="tag warn">\u4f53\u79ef\u5927\uff0c\u9ed8\u8ba4\u4e0d\u52a0\u8f7d</span>
              <span class="hintline">\u5207\u5230\u8be5\u6e90\u65f6\u53ea\u8bfb\u6700\u8fd1 N \u884c\uff0c\u5e76\u6309\u5f53\u524d\u673a\u623f\u5b50\u9875\u81ea\u52a8\u8fc7\u6ee4\u3002</span>
            </div>
          </div>
        </div>
      </section>
    </div>

'''
anchor_page = '    <!-- ═════════ 示意图说明（非正式 UI） ═════════ -->'
assert anchor_page in s
s = s.replace(anchor_page, page + anchor_page, 1)

# 5) 说明清单补一条
old_li = '        <li><b>其余保持</b>'
assert old_li in s
s = s.replace(old_li,
    '        <li><b>\u65b0\u589e\u300c\u8fd0\u884c\u65e5\u5fd7\u300d\u9875</b>\uff1a\u4e09\u8def\u65e5\u5fd7\uff08\u5f15\u64ce / \u8f6e\u6b21 / \u63a8\u9001\uff09\u7edf\u4e00\u67e5\u770b\uff0c'
    'KPI \u6761 + \u6df1\u8272\u65e5\u5fd7\u6d41 + \u9519\u8bef\u6458\u8981\uff0c\u652f\u6301\u6682\u505c\u3001\u641c\u7d22\u3001\u6309\u7ea7\u522b\u8fc7\u6ee4\u3001'
    '\u52a0\u8f7d\u66f4\u65e9\u3002\u9700\u65b0\u589e\u4e00\u6761\u53ea\u8bfb\u63a5\u53e3\u3002</li>\n' + old_li, 1)

io.open(dst, 'w', encoding='utf-8').write(s)
print('written', dst, 'lines', s.count('\n') + 1)
print('pg-logs', s.count('id="pg-logs"'), 'nav', s.count('rg-logs'), 'rows', s.count('class="lg'))
