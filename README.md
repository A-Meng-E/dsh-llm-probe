# dsh-llm-probe — 巡检看板 · DeepSeek Harness 插件

把本地「大模型接口可用性巡检」搬进 DSH：侧边栏一个「巡检看板」入口（带状态角标），主区一个全幅面板（原生工具条 + 同源 iframe 看板），并给 agent 提供 4 个巡检工具。看板本身是 9 个独立页面：总览 / 模型详情 / 运行日志 / 巡检设置 / 告警与通知 / 文案模板 / 模型清单 / 密钥管理 / 高级。

- **装上即用，不需要你另外准备巡检脚本**：引擎（`probe.mjs` / `server.mjs` / `dashboard.html` / `mailer.mjs` / `alert.mjs`）已经内置在 `engine/` 里。
- 首次启动会在 `~/.dsh/llm-probe/` 自动建好数据目录并铺一份模板配置（2 个公开模型 + 空密钥），你只需要填一个 API Key 就能开始巡检；换模型、加密钥、看历史都在看板里做。
- 插件只做三件事：**托管**（拉起 `engine/server.mjs`）、**代理**（`/plugins/llm-probe/dashboard/*` 同源反代）、**暴露**（`llmProbe` 服务 + 4 个工具）。

### 版本（v1.8.0，2026-12）

- 新增 **TTFT / TPOT 性能告警**：告警阈值区多两项（默认 TTFT 3000ms、TPOT 200ms/token，填 0 关闭），超阈值发「性能告警」、回落连续正常后发「性能恢复」，并同步进京办推送卡片。详见下文「TTFT / TPOT 性能告警」。
- 顺手修掉 `dashboard.html` 里重复声明的 `joinArr`（严格模式下会让整段看板脚本解析失败）。

- 看板重做：9 个独立页面（原单页长滚动），底部统一草稿条「保存 / 放弃」，模型清单不再分页、按机房子页浏览。
- 文案模板：统一变量面板（分组 + 悬浮说明 + 点击插入）、京办正文 2000 字 markdown、邮件 HTML 正文可配、告警/恢复各一组。
- 京办默认文案与邮件同构：`🔴 故障告警` / `🟢 故障恢复` + 逐模型列表 + 恢复时长/延迟。（平台正文按 CommonMark 渲染，**不支持 GFM 表格**，默认模板因此用列表。）
- 新增运行日志页（`GET /api/logs` 只读路由，3 秒增量轮询）。
- 收件人/接收人改列表：备注 + 逐条开关；机房显示名可改（`settings.sheetLabels`）。

---

## 1. 安装

没有前置依赖：只要 DSH 支持 bundle 插件，装完就能用。

```powershell
git clone https://github.com/<you>/dsh-llm-probe.git "<任意目录>\dsh-llm-probe"
# 然后让 agent 调用 plugin_manager install_bundle，target 传本插件的绝对路径
#   D:\path\to\dsh-llm-probe
```

装好后打开侧边栏的「巡检看板」，第一次会看到一条提示「还没填 API Key」：

1. 点工具条右侧的「打开 Web UI」（或直接点面板里的看板）→ 切到「密钥」页；
2. 在任意子表填一个能用的 Key（模板已带 `DeepSeek 官方`，`https://api.deepseek.com`）；
3. 看板顶部点「⚡ 立即测试」触发第一轮；跑完角标和首页就有数据了。

想换成自己的模型清单：看板「模型」页支持新增/编辑/导入，也可以直接改数据目录里的 `catalog.json`。

模型清单第一列就是纳入开关：**勾选＝纳入巡检，取消勾选＝排除**（即时写入 `overrides.json`，勾掉的行会变灰并标「已排除」）。表头勾选框是整页纳入/整页排除；不需要额外的「批量纳入/排除」按钮。

### 音频类模型（multipart）要准备素材

有些模型（比如 `qwen2-audio-7b-instruct`）的探测方式不是纯文本，而是 **multipart 上传一段音频**。这类条目在模型页里要配两样东西：

1. `requestType: multipart` + `fileField`（服务端要求的字段名，常见是 `file`）；
2. `uploadedFile`：在模型页点「上传音频」选文件，看板会把它存进 `<数据目录>/media/`，并写回一个相对路径（形如 `media/1750000000000-test.wav`）。

仓库自带一段 8KB 样例音频（`engine/media/sample-audio.wav`），首次启动会被铺到 `<数据目录>/media/sample-audio.wav`，可以直接拿它去配条目、当场试一次，不用先自己录。铺种子只补缺失文件，不会覆盖你已有的素材。

`probe.mjs` 解析这个相对路径时以**数据目录**为根（`PROBE_DATA_DIR`），所以音频文件和配置永远待在一起：

- 迁移到新机器：把 `media/` 一起带走，路径不用改；
- 想换一段音频：重新上传即可，旧文件留在 `media/` 里可以手动删；
- 报错 `音频文件不存在: media/xxx.wav`：说明 `media/` 里没有这个文件（上传失败、或只复制了 json 没复制 `media/`）。

装完你会得到：

| 位置 | 内容 |
| --- | --- |
| 侧边栏 | 「巡检看板」图标（自绘 SVG），右上角状态角标 |
| 主区 | 全幅面板：46px 工具条 + 看板 iframe |
| 工具 | `llm_probe_status`、`llm_probe_run`、`llm_probe_model_detail`、`llm_probe_logs` |
| 服务 | `llmProbe`（`getStatus` / `getModels` / `getModelDetail` / `runProbe` / `getLogs`） |

### 数据放在哪

插件自己不存数据，全部落在 **数据目录**（默认 `~/.dsh/llm-probe/`，Windows 是 `C:\Users\<你>\.dsh\llm-probe\`）：

```
~/.dsh/llm-probe/
├── catalog.json        模型清单（模板：1 个 sheet + 2 个模型）
├── keys.json           各子表的 API Key
├── overrides.json      纳入/排除规则、自定义模型、告警配置、京办推送配置、外观偏好
├── jingban.key         京办通知 Key（与 overrides.json 二选一，文件优先）
├── out/                巡检结果（status.json / rounds.jsonl / probes.jsonl / probe.log / jingban.log）
└── media/              你上传的音频等测试素材
```

数据目录的解析顺序（**不含任何写死的本机路径**）：

1. `config.dataDir`；
2. 环境变量 `LLM_PROBE_DATA`；
3. `$DSH_HOME/llm-probe`（默认 `~/.dsh/llm-probe`）。

首次启动时 `ensureDataDir()` 只补齐**缺失**的文件：已有 `catalog.json` / `keys.json` / `overrides.json` 就原样保留，绝不覆盖你填过的内容。

配置走 `cordis.patch.yml` 的 `config`，三个键都有默认值：

```yaml
- insert:
    - id: llm-probe
      name: 'dsh-llm-probe'
      config:
        dataDir: ''      # 数据目录；留空时按上面三级解析
        port: 8787       # 内置引擎的端口
        autoStart: true  # 没有健康实例时是否自动拉起
        schedule: auto   # auto=DSH 运行期间自动定期巡检；off=只手动
```

> 端口被别的程序占用时，`autoStart` 也拉不起来：面板会显示「巡检服务未连接」并提供重试。改 `port` 后记得同步 `config.port`。
>
> 想沿用旧的一套巡检数据：把旧目录里的 `catalog.json` / `keys.json` / `overrides.json` 和 `out/`、`media/` 复制进数据目录即可（本插件 1.1.0 就是这么迁移的）。

### 京办 / 统一门户推送（可选）

看板「告警与通知」页的「京办 / 统一门户」卡片负责配置，保存后写入 `overrides.json` 的 `settings.jingban`：

```json
{
  "enable": true,
  "dryRun": false,
  "channel": "BOTH",
  "baseUrl": "http://ai.zwfwj.bj.cegn",
  "detailPath": "/portal/notices",
  "apiKeyFile": "jingban.key",
  "recipients": { "userIds": [], "roleCodes": [], "deptIds": [], "maxRecipients": 50 },
  "retryDelaysMs": [60000, 120000, 240000],
  "templates": {
    "alertTitle": "大模型接口告警",
    "alertBody": "{{count}} 个模型异常：{{names}}，{{ok}}/{{total}} 正常",
    "recoverTitle": "大模型接口恢复",
    "recoverBody": "已恢复 {{count}} 个：{{names}}，{{ok}}/{{total}} 正常"
  }
}
```

- 创建通知的请求体固定带 `"contentFormat": "MARKDOWN"`，平台才会按 markdown 渲染卡片正文（标题/表格/引用）；不带则 `##`、`|` 会按纯文本原样显示。
- `channel` 只接受三个值：`IN_SITE`（统一门户站内信）、`JINGBAN`（京办卡片）、`BOTH`（两者都发）。看板上的「推送渠道」显示为「统一门户 / 京办 / 两者都发」，存的仍是这三个 API 值。
- 通知 Key 的优先级：`settings.jingban.apiKey`（内联，一般不填）→ `apiKeyFile` 指向的文件（默认数据目录下 `jingban.key`）。
- `detailPath` 必须是站内相对路径（禁止 `//`、`..`、`?`、`#`），用于消息点开后的落地页。
- 接收人三选一或组合，全空会在发送前报 `config` 错误；超过 `maxRecipients`（默认 50）同样拒绝。
- 发送结果写 `out/jingban.log`：每行一条 JSON（action / status / apiCode / durationMs / runId），Key 只显示末四位。
- 触发时机：一轮巡检判定出「连续失败达到阈值」或「连续成功判定恢复」后，由 `alert.mjs` 调用 `pushRoundNotices()`，与邮件告警同批判定、互不影响。

### 文案模板（看板「文案模板」页）

京办标题/正文、邮件主题/标题行都可以在**看板「文案模板」页**里改，落到 `settings.jingban.templates` 与 `settings.alert.templates`：

| 键 | 作用 | 上限 |
|---|---|---|
| `jingban.templates.alertTitle` / `recoverTitle` | 统一门户/京办卡片标题 | 12 字（平台硬限制） |
| `jingban.templates.alertBody` / `recoverBody` | 卡片正文，**markdown**，支持多行；平台按 CommonMark 渲染，**不要用 `|` 表格**（会被并成一段） | 2000 字 |
| `alert.templates.subjectAlert` / `subjectRecover` | 邮件主题（告警/恢复） | 200 字 |
| `alert.templates.bodyAlert` / `bodyRecover` | 邮件正文，**HTML**，支持内联样式与表格 | 20000 字 |

变量在「文案模板」页每张卡底部的**「可用变量」面板**里：按「轮次信息 / 模型列表 / 恢复专用别名 / 单模型」分组，鼠标悬停看含义，**点一下插入到正在编辑的框**。

### 轮次信息（京办 + 邮件通用）

| 变量 | 含义 |
|---|---|
| `{{scene}}` | 场景：告警模板输出「告警」，恢复模板输出「恢复」 |
| `{{time}}` | 本轮时间（本地时区 `YYYY-MM-DD HH:mm:ss`） |
| `{{count}}` | 本轮模型数：告警=失败数，恢复=已恢复数 |
| `{{total}}` / `{{ok_count}}` / `{{ok_ratio}}` | 参与巡检总数 / 正常数 / `114/117` |
| `{{run_id}}` | 轮次号（平台按它查重） |
| `{{threshold}}` | 当前连续失败阈值 |
| `{{gateway}}` | 上游网关地址（可选用） |

### 模型列表（随场景＝失败模型 / 已恢复模型）

| 变量 | 展开成 |
|---|---|
| `{{models_md_bullets}}` | 多行 `- 模型名`（无序列表，只有名称） |
| `{{models_md_list}}` | 多行 `- 模型名：原因` |
| `{{models_md_table}}` | 多行 `| 模型 | 原因 |`（仅少数支持 GFM 表格的渲染端可用；平台详情页不支持，优先 `{{models_md_list}}`） |
| `{{models_inline}}` | 一行 `模型(原因)、模型(原因)` |

恢复模板可写**语义别名**（同值，名字更直白）：`{{recovered_md_bullets}}` `{{recovered_md_list}}` `{{recovered_md_table}}` `{{recovered_inline}}`。

### 单模型（邮件主体；京办取本轮第一个）

| 变量 | 含义 |
|---|---|
| `{{model}}` | 当前模型名（服务名，如 `DeepSeek-V4.1-Flash`）——**邮件主题就用它**；原 `{{name}}` 等值保留 |
| `{{model_id}}` | 清单里的原始模型 ID（如 `deepseek-v4-flash`） |
| `{{model_reason}}` | 该模型的简短原因（HTTP 502 / 请求超时 / 空响应） |
| `{{model_url}}` / `{{model_status}}` / `{{model_error}}` | 端点、状态码、完整错误（≤200 字） |
| `{{fail_streak}}` / `{{latency_ms}}` / `{{down_minutes}}` | 连续失败次数、延迟毫秒、故障时长（如 `6 分钟`） |
| `{{models_html_rows}}` | 多行 `<tr>`，塞进邮件模板的 `<table>` 里（仅邮件正文） |

**兼容**：旧名 `{{name}} {{names}} {{reason}} {{ok}} {{okRatio}} {{runId}} {{url}} {{status}} {{error}} {{failStreak}} {{latencyMs}} {{duration}} {{models_table}} {{models_list}} {{models_bullets}} {{models_rows}}` 全部仍然可用（老模板不会失效），但新模板请用上面的新名——`{{name}}` 只代表「当前这一个模型」，要列全部请用列表类变量。

- **未配置 = 用内置默认文案**（看板表单会直接把内置内容填进输入框，改一行即另存为自定义；原样保存仍按「未配置」落盘，默认随版本升级）。默认标题 `🔴 故障告警` / `🟢 故障恢复`，正文为 `## 故障告警` / `### 异常模型详情`（**逐模型列表**，因为平台按 CommonMark 渲染、不支持表格）/ `### 服务状态` + 处置提示；恢复通知额外给出「恢复模型数 / 故障持续时长 / 当前响应延迟」和已恢复模型列表。保存时超长直接拒绝（不会等到发送时才被平台截断）。
- 时长类变量：`{{down_minutes}}`（首次失败→恢复的分钟数，形如 `6 分钟`）、`{{latency_ms}}`（恢复时的平均延迟）、`{{fail_streak}}`（连续失败次数）。
- 单行正文仍会走 `fitText()` 兜底并保留 `#runId` 末 8 位；**多行（markdown）正文不再自动追加轮次号**，需要就写 `{{run_id}}`。
- 看板「文案模板」页右侧有 4 个实时预览：统一门户告警/恢复（markdown 渲染）、邮件告警/恢复（HTML 渲染）。未自定义时左侧输入框直接显示内置默认（京办 markdown / 邮件 HTML），不再只显示「留空」占位；「填入示例模板」是另一套精简示例，「恢复内置默认」清空草稿并重新显示内置内容。

### TTFT / TPOT 性能告警（可选）

除「连续失败/恢复」外，看板「告警与通知 → 告警阈值」多了两项**性能阈值**，存 `settings.alert.threshold`：

| 键 | 含义 | 默认 | 关闭 |
|---|---|---|---|
| `ttftMs` | 首 token 响应时间超过该值告警 | `3000`（ms） | 填 `0` |
| `tpotMs` | 每 token 平均耗时超过该值告警 | `200`（ms/token，即 5 token/s 以下） | 填 `0` |

- **只对 `chat` 模型生效**：只有 chat 走流式探测、能测到 TTFT/TPOT；embeddings / rerank 等不参与。
- 判定与邮件文案由 `alert.mjs` 的 `evalPerf` / `buildPerfMail` 完成，与失败告警**各自独立**（同一模型可以「失败恢复」与「变慢恢复」分开通知），也复用同一套收件人、SMTP 和 `alert-state.json`。
- 触发：某轮指标超阈值 → 立即发一条「⚠️ 性能告警」邮件（同一模型同一指标在恢复前不重复发）；回落到阈值内并连续成功 `recoverTimes` 轮 → 发「🟢 性能恢复」。
- 京办/统一门户推送同步带上这些条目：告警卡片正文会出现「TTFT 3,456ms 超阈值 3,000ms」这类行，恢复卡片列出回落的指标与当前值。
- 非流式响应（`streamed: false`）时 `ttftMs` 等于整体耗时，同样会被判定——若某模型不支持流式，它的「TTFT」其实是最长等待时间，按需调高阈值或关闭。

### 机房显示名（可选）

`settings.sheetLabels` 是「子表名 → 显示名」的映射，看板「模型清单 → ⚙ 机房设置」里点着改：

```json
{ "sheetLabels": { "电信机房部署": "电信机房（一期）" }, "sheetOrder": ["电信机房部署", "裸机部署"] }
```

只影响看板显示，**不动** `catalog.json` / `keys.json` / 历史记录里的原始表名——改名不会割裂历史数据。

### 运行日志页

看板左侧「看板 → 运行日志」可直接翻引擎日志，底层是新增的只读接口：

```
GET /api/logs?source=engine|engine.1|rounds|jingban&lines=200&before=<字节偏移>&level=ERROR|WARN&q=<关键字>
```

- 只读、按字节偏移从尾部读，不整文件载入；单行超 500 字截断，`sk-`/`X-API-Key`/`apiKey`/`password` 自动打码。
- `before` 传上一批返回的 `start` 即可「加载更早」，`more=false` 表示已到文件开头。
- 另有 `POST /api/alert/reset` 清空 `out/alert-state.json`（看板「高级 → 清空告警状态」用的就是它），不删任何历史巡检记录。

## 2. 定时巡检（自动跑）

**不需要 Windows 计划任务。** 插件 Host 半部自带调度器：

- 启用后每 **60 秒**评估一次「距上一轮巡检是否已过一个 `probeInterval`」，到点才真正触发，不会早跑也不会重复跑；
- 已有一轮在跑（`out/probe.state.json` 里 pid 存活）时跳过；
- 上一轮数据已经过期（比如 DSH 关了 12 小时再打开），启动约 20 秒后立刻补跑一轮，不用手点；
- 巡检间隔读 `overrides.json` 的 `settings.probeInterval`（看板「设置」页改的就是它，默认 10 分钟）；
- 想彻底关掉自动巡检：`config.schedule: off`，之后只在看板里点「⚡ 立即测试」。

> 代价是 **DSH 得开着**。插件随 DSH 退出而卸载，定时器也随之消失——如果你需要「DSH 关了也照跑」，才用下面的计划任务方案。

自查与手动触发（同源接口）：

```powershell
# 看下一轮什么时候到（含历史计划任务是否存在）
curl http://127.0.0.1:<GUI端口>/plugins/llm-probe/schedule
# 立刻评估一次（正常返回 not_due / started）
curl -X POST -H "Content-Type: application/json" -d '{\"action\":\"tick\"}' http://127.0.0.1:<GUI端口>/plugins/llm-probe/schedule
```

### 可选：用 Windows 计划任务（DSH 关闭时也巡检）

引擎仍保留这条路径，但默认关闭，避免「装了插件又多出一个重复任务」：

1. 设置环境变量 `PROBE_MANAGE_TASK=1`（给 DSH 进程），重新启用插件；
2. 看板「设置」页保存一次巡检间隔——此时引擎才执行 `schtasks /Create /TN DSH-Probe`；
3. 启动器由插件生成在数据目录 `run-probe-hidden.vbs`（路径已指向数据目录，不依赖工具目录）。

装过旧版「大模型可用性巡检」工具的机器上可能残留一个 `DSH-Probe` 任务，且它指向不存在的 vbs（`lastResult: 1`，静默失败）。插件启动时会在日志里提示，一条命令删掉：

```powershell
curl -X POST -H "Content-Type: application/json" -d '{\"action\":\"remove-task\"}' http://127.0.0.1:<GUI端口>/plugins/llm-probe/schedule
```

## 3. 开发迭代

- **client 半（`lib/client.js`）**：改完保存即可，DSH 的客户端 bundle 走 HMR，Web 端会重载该插件；若没变化，刷新页面。
- **host 半（`lib/index.js`）**：不会被 HMR 接管，需要「禁用 → 启用」该插件（插件管理器里操作，或让 agent 调 `plugin_manager set_plugin`）让 fiber 重新执行 `apply()`。
- 语法自检：`node --check lib/index.js; node --check lib/client.js`。
- **引擎副本**：`engine/` 下是从「大模型可用性巡检」上游同步来的副本，打了三处补丁——`server.mjs` 支持 `--data <dir>`（数据目录外置）、`server.mjs` 的计划任务同步加了 `PROBE_MANAGE_TASK=1` 开关（定时改由插件调度）、`probe.mjs` 的 `resolveMediaPath()` 认 `PROBE_DATA_DIR`；`dashboard.html` 里关于「同步到计划任务」的文案也同步改了。上游脚本改了之后，用新版本覆盖 `engine/` 里的同名文件，再把这几处补丁重打一遍即可（补丁位置：`server.mjs` 顶部 `DATA` 常量与 `OUTDIR/CATALOG/OVERRIDES/KEYS` 默认值、`runProbeNow()` 的 argv、`listen` 前的 `mkdir`、`/api/config` 的 `manageTask`；`probe.mjs` 的 `resolveMediaPath`）。
- 调试接口（同源，浏览器里直接开）：

```
/plugins/llm-probe/info          连接状态、端口、数据目录、密钥是否已填、模型数
/plugins/llm-probe/stats         透传引擎的 /api/stats（角标与看板首页同一份）
/plugins/llm-probe/health        健康检查（503 = 上游不可达）
/plugins/llm-probe/appearance    外观跟随模式（GET / POST {mode})
/plugins/llm-probe/schedule     定时巡检状态（GET）；POST {action:"tick"} 立刻评估一次；POST {action:"remove-task"} 删历史任务
/plugins/llm-probe/dashboard/    看板本体（iframe 用）
```

- 反代会把 HTML 里的 `/api/`、`/media/` 改写到前缀下（`/plugins/llm-probe/dashboard/api/...`），**不要在 `dashboard.html` 里写死插件前缀**，它必须保持能独立打开。
- Host 日志：`ctx.logger`，前缀 `[llm-probe]`（启动、spawn、健康等待、白名单拒绝都会记）。

## 4. 卸载

插件管理器移除 `dsh-llm-probe`（或 `plugin_manager remove_bundle`）。卸载时：

1. `ctx.effect` 的清理函数会 `taskkill /pid <pid> /T /F` 回收**本插件拉起**的 `engine/server.mjs`；
2. 如果 8787 上原本就有一个不由插件托管的实例，插件会复用它、不会去杀它；
3. 侧边栏入口、面板、工具、`<style data-plugin="dsh-llm-probe">` 一并移除。

数据目录（`~/.dsh/llm-probe/`：`catalog.json`、`keys.json`、`overrides.json`、`out/`、`media/`）**不会**被删除——卸载只是拿掉插件，你的模型清单和巡检历史还在，重装后自动接着用。要彻底清空就手动删这个目录。

## 5. 新增皮肤画像

客户端把「皮肤适配」分四层，加一个新皮肤只需要动第 3 层：

1. **令牌采样桥**（`TOKEN_MAP`）：宿主主题令牌 → 面板变量 `--p-*`。新增令牌在这里加一行。
2. **皮肤身份热切换**（`detectSkin`）：识别顺序是
   `data-dsh-maid-atelier` → `data-dsh-orca-link` → `theme.getTheme().id/name` → `documentElement.dataset.skin` → `unknown`。
   新皮肤如果只换主题、不改宿主 DOM，走 `theme.getTheme().id`，无需改代码；如果它像 maid-atelier 那样在 DOM 上打标记，加一条 `hasAttr(...)` 判断。
3. **画像 registry**（`SKIN_PROFILES`）：在 `lib/client.js` 里加一个条目即可：

```js
const SKIN_PROFILES = {
  // ...
  'my-skin': {
    accent: '#7c5cff',       // 品牌色：按钮、选中态、卡片描边
    surfaceAlpha: 0.86,      // 卡片不透明度；有它才会做「半透明 + 背景透出」
    backdropBlur: 8,         // 背景模糊半径（px）
    borderStyle: '1px solid rgba(124,92,255,.3)',
    titleFont: 'serif',      // 可选：看板标题字体
    radius: 10,              // 圆角（px）
    decorations: 'minimal',  // 语义标记，方便后续分流
  },
}
```

4. **透明画布透出**（`buildFrameCss`）：`surfaceAlpha` 存在时会输出 `body{background:transparent}`、卡片 `backdrop-filter` 与 `color-mix(...)`，让宿主背景透进 iframe；圆角统一走 `--p-radius`。

状态语义色（`STATE_COLORS`）**故意不跟皮肤**：深色用 `#3ddc97 / #ff6b6b / #f5c451`，浅色用 `#0f7b4f / #c92a2a / #8a5a00`，保证红绿可用/不可用在任何皮肤下都能分辨、正文对比度 ≥ 4.5:1。

工具条/按钮这层「外壳」不盲信宿主令牌，而是**采样 → 算对比度 → 不达标就换兜底**（`sampleChrome()` + `pickReadable()`）：

- 先按宿主真实底色 `--p-bg-base` 的亮度判定亮/暗（判定不出来才退回 `mode`），再取 `CHROME_FALLBACK.dark|light` 作为基线；
- 每个颜色候选都要过 `contrastRatio(前景, 工具条底色) ≥ 4.5`（描边类 1.15、强调色 1.3），不达标或解析失败（`transparent` / `var()` / alpha<0.6）就用基线色；
- 结果以 `--lp-panel-bg / --lp-bar / --lp-fg / --lp-fg-muted / --lp-border / --lp-border-strong / --lp-accent / --lp-accent-fg` 内联到面板根节点，CSS 里再 `var(--lp-fg, #eceef2)` 兜一层；
- 宿主切换亮暗/皮肤时，`Panel` 里的 MutationObserver 会让配色重算一次，不用刷新。

所以某个第三方皮肤把文字和底色做成一个颜色时，工具条会自己退回深色或浅色基线而不会糊掉。要给它更贴皮肤的颜色，就改 `CHROME_FALLBACK` 里对应的一条（或者让 `sampleChrome()` 采样新令牌）。

面板工具条上的「外观」按钮在两种模式间循环，并持久化到 `overrides.json` 的 `appearance.mode`：

| 模式 | 行为 |
| --- | --- |
| `auto`（默认） | 令牌 + 皮肤画像全量跟随，透明画布透出宿主背景 |
| `classic` | 不注入任何变量，完全是看板本来的样子（看板自带样式是浅色） |

> 早期版本还有 `light`（固定浅色）与 `dsn`（只跟亮暗）两种模式：仍能被识别和写入（`POST /plugins/llm-probe/appearance {"mode":"light"}`），但按钮循环里已移除。
>
> 看板自带样式（`classic` 与独立打开 8787）是浅色，`:root` 默认值在 `engine/dashboard.html`；工具条配色的浅色基线在 `lib/client.js` 的 `CHROME_FALLBACK.light`。

## 5.1 清单「最后更新」怎么算

看板首页「清单更新」卡片的天数取下面两者中**较新**的一个：

| 来源 | 时间戳 | 什么时候更新 |
| --- | --- | --- |
| `import` | `catalog.json` 的 `generatedAt` | 从 Excel 重新导入清单 |
| `models` | `overrides.json` 的 `modelUpdatedAt` | 面板里改过模型配置：纳入/排除、添加、编辑、删除、恢复 |

也就是说，只要动过模型配置，就算清单“更新过”，不再要求必须重新导入 Excel。卡片副标题会直接写「模型配置已更新」或「Excel 清单已导入」；超过 7 天才提示复核清单。

## 6. 工具清单与权限说明

| 工具 | 副作用 | 权限 | 何时用 |
| --- | --- | --- | --- |
| `llm_probe_status` | 无（只读 `out/status.json`） | 无需审批 | 「现在哪些模型不可用」「巡检结果怎么样」 |
| `llm_probe_run` | **有**：向所有纳入模型发真实请求，产生调用开销 | **必须审批**（`ctx.get('approval').request`，只有 `allowed-once` 才执行） | 用户明确说「跑一轮巡检」 |
| `llm_probe_model_detail` | 无 | 无需审批 | 「某个模型最近延迟怎么样 / 为什么失败」 |
| `llm_probe_logs` | 无 | 无需审批 | 排查失败原因 |

约束与脱敏：

- `llm_probe_run` 幂等：已有巡检在跑时返回 `running=true` 不重复启动；1 分钟内重复触发被节流（`RUN_THROTTLE_MS = 60000`）。审批被拒/取消/不可用时**不执行**，直接返回结果说明。
- 所有错误文本经 `mask()`：`sk-...` 只留后 4 位，`Bearer <token>` 同样打码；单行截断 300 字符（日志 500）。
- 工具结果**不返回** `history` 数组（每轮一条，太长），只给趋势统计（近 30 轮延迟 min/avg/max、TPS 均值）。
- 「打开 Web UI」走 host 白名单：只允许 `http://127.0.0.1:<port>` / `http://localhost:<port>`，其它一律 403 `forbidden_url`；本机用系统默认浏览器打开，不经过插件进程的渲染。

## 7. 常见问题

**面板提示「端口 8787 已被其它巡检服务占用」**
说明这台机器上还有旧的独立巡检工具在跑（`start-dashboard-autostart.vbs` 开机自启那套，同样是 node，同样占 8787）。插件从 v1.4.1 起用 `GET /__identity` 校验引擎身份与数据目录，碰到旧服务会直接报冲突并暂停自动巡检；旧版本没有这层校验，会误判成自己的引擎，于是看板读到旧数据、自己的 `status.json` 永不更新，调度器每 60 秒触发一轮 —— 这就是「间隔看起来不到 10 分钟」的原因。

退役旧服务（插件已完全替代它，旧数据不删）：

```powershell
netstat -ano | findstr :8787      # 取最后一列的 PID
taskkill /PID <PID> /T /F
# 删开机自启（注册表 + 启动文件夹）
Remove-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run" -Name DSH-Dashboard
Remove-Item "$env:APPDATA\Microsoft\Windows\Start Menu\Programs\Startup\start-dashboard-autostart.vbs"
```

或者给插件换端口：`cordis.patch.yml` 里写 `port: 8788`。

**面板显示「巡检服务未连接」**
8787 上没有健康实例，且自动拉起失败了。先单独跑 `node "<插件目录>\engine\server.mjs" --port 8787 --data "<数据目录>"` 看报错；端口被占时改 `config.port`。面板上的「重试」会重新探测并再次尝试拉起。

**面板提示「还没填 API Key」**
数据目录里 `keys.json` 的子表都是空的。点「打开 Web UI」→「密钥」页填一个，或直接编辑 `keys.json`（键名要和 `catalog.json` 里的 `sheet` 对上）。填完角标会在 30 秒内自己变过来。

**换了台机器，怎么把巡检数据带过去**
复制整个数据目录（默认 `~/.dsh/llm-probe/`，含 `catalog.json` / `keys.json` / `overrides.json` / `out/` / `media/`）到新机器的同一位置，再装插件即可。或者设 `LLM_PROBE_DATA` 指向你放数据的地方。**`media/` 一定要一起复制**——音频类模型的条目里存的是 `media/xxx.wav` 这种相对路径，少这个目录那些模型会报「音频文件不存在」。

**音频类模型报「音频文件不存在: media/xxx.wav」**
看板「模型」页重新上传一次音频（会落到 `<数据目录>/media/`），或把文件手工放进 `media/` 并保证文件名和条目里配的一致。

**iframe 里看板是空白/数据不动**
先直接访问 `http://127.0.0.1:8787` 确认看板本身正常；再看 `/plugins/llm-probe/health`。若只有面板里空白，多半是反代没生效（host 半改动需要「禁用 → 启用」插件才生效）。

**定时巡检不跑／只有手动点了才更新**
按顺序查：① `/plugins/llm-probe/schedule` 的 `mode` 是不是 `off`（`config.schedule` 关了自动巡检）；② `lastRoundAgeMinutes` 是不是超过 `intervalMinutes`——超过了却还不动，说明 DSH 被关掉过（定时器随 DSH 退出，见第 2 节）；③ `running: true` 卡住不落盘，说明某轮巡检卡在超时，看 `out/probe.log` 尾部；④ `nextDueInMinutes` 正常但数据旧，检查 `overrides.json` 的 `settings.probeInterval` 是不是被设成了很大值。要马上补一轮就 `POST {"action":"tick"}`。

**日志里出现「发现历史计划任务 DSH-Probe」**
旧版工具或旧配置留下的 Windows 计划任务，它指向的 vbs 可能已经不存在（`lastResult: 1` 静默失败）。插件内定时器已经接管，删掉它即可：`POST /plugins/llm-probe/schedule {"action":"remove-task"}`。

**角标一直不显示**
`ok` 状态本来就不显示数字（设计如此）。角标只在：不可用（红底数字）、巡检中（脉冲点）、数据过期（灰点）、服务离线（空心点）时出现。鼠标悬停有说明文案。

**角标数字和看板首页对不上**
两边都取 `/api/stats` 的 `unavailable`，同一份数据、同一时刻。角标 30s 刷新（页面隐藏时降到 300s），看板 iframe 有自己的刷新节奏，允许几十秒差。

**工具条文字看不清 / 和底色一个颜色**
工具条颜色不是直接拿宿主令牌，而是采样后做对比度校验，不达标自动退回 `CHROME_FALLBACK` 的深/浅基线（见第 4 节）。若某个皮肤下仍然偏弱，调 `lib/client.js` 里 `CHROME_FALLBACK.dark|light` 的 `barBg`/`fg`/`fgMuted`，或提高 `sampleChrome()` 里 `pickReadable(...)` 的最小比值。

**改了 `lib/client.js` 没反应**
确认 Web 端 HMR 已重载该插件；不行就刷新页面。改了 `lib/index.js`（host）必须「禁用 → 启用」。

**卸载后 8787 还在跑**
说明那个实例不是插件拉起的（插件只回收自己 spawn 的子进程）。

**能不能删掉 `out/` 目录？**
可以，但状态、角标、工具都会回到「无数据」。删之前建议先跑一轮。
