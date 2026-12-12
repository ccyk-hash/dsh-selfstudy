# 一期工程总结（M0–M4.3 PC 端）

> **版本基准**：Git Tag `m4`（annotated tag 对象 `4d18d36`，指向提交 `00a9745`）
> **提交时间**：2026-12-11 17:06:29 +0800
> **仓库**：`https://github.com/ccyk-hash/dsh-selfstudy.git`（分支 `main` = `00a9745`）
> **面向读者**：接手本项目的 AI / 工程师。本文件只陈述可回溯的事实，所有结论都能落到
> 代码路径、验收脚本输出或 Git 提交上。
> **本文件不包含**：任何个人学习数据、数据库内容、密钥。

---

## 0. 项目定位与运行形态

`dsh-selfstudy` 是 **DeepSeek Harness（DSH）插件**，不是独立 Web 应用。它把「分科学习金库」
挂进 DSH 侧栏，提供：题库 + FSRS-5 复习、资料导入（PDF/PPT/DOCX/HTML）、阶段考纲权重、
AI 自学闭环、错题本、加权考前出卷、统计诊断、全文检索、四格式数据导出。

| 项 | 值 |
| --- | --- |
| 包名 / 版本 | `dsh-selfstudy` / `0.1.0`（`private: true`，`type: module`） |
| 宿主契约 | `peerDependencies`: `@deepseek-ai/cordis ^4.0.1`、`@deepseek-ai/dsh >=0.2.2-rc.2 <0.3.0-0` |
| 唯一运行时依赖 | `pdfjs-dist ^4.0.0`（实测安装版本 `4.10.38`） |
| Node 版本 | `>= 24.20.0`（依赖内置 `node:sqlite` 的 `DatabaseSync`） |
| 前端形态 | 单文件 `web/index.html`（4092 行），经同源 `<iframe>` 加载，天然 CSS 隔离 |
| 离线渲染包 | KaTeX `0.16.11` + `contrib/mhchem.min.js`、SmilesDrawer `2.4.2`（均在 `assets/`，零 CDN） |
| 数据落盘 | `DATA_DIR`（本机 `D:/dsh/selfstudy/data`），C 盘只留 `< 1 KB` 指针 `~/.dsh/dsh-study/config.json` |
| 指针文件内容 | `{ "dataDir": "D:/dsh/selfstudy/data", "mineruPath": "D:/dsh/selfstudy/mineru/.venv/Scripts/mineru-kit.exe" }` |
| 代码规模 | `lib/` + `web/` + `scripts/` 合计 **23,820 行** |

### 0.1 双半架构

| 半 | 文件 | 职责 |
| --- | --- | --- |
| Host 半 | `lib/index.js`（1507 行） | Cordis `apply(ctx)`、`DATA_DIR` 解析、`ctx.inject(['webServer'])` 挂 `/selfstudy`、`connection.requestRejection(req)` 同源 403 栅栏、**65 条唯一 HTTP 路由**、dsh-tools 注册、`/study` 命令族 |
| Client 半 | `lib/client.js`（142 行） | `__ModuleLoader__.load` 闭包壳、侧栏「自学」入口、32px 图标、iframe 主面板、顶栏 `paddingTop` 补偿 |

**硬边界**：Client 半不 import Host 模块、不碰 `node:sqlite`、不发跨源请求；Host 半不注入
浏览器全局。两侧只通过 `/selfstudy/api/*` 通信。

### 0.2 数据库

| 库 | 表 | 性质 |
| --- | --- | --- |
| `study.db` | 10 张：`subjects`、`resources`、`resource_units`、`topic_weights`、`cards`（+6 扩展列）、`review_log`、`mistakes`、`study_courses`、`study_lessons`、`study_exams` | 唯一真实状态，**不可重建** |
| `search_index.db` | 2 张（`doc`、`post`）+ 自建 `idx_meta` | **可重建**，删库一键重建 |

DDL 全文见 `dsh_selfstudy_v16.md` §2.2。两条不能动的历史约束：

1. `cards` / `review_log` 的 legacy DDL 由 `lib/db.js` 的 `CARDS_LEGACY_DDL` / `LOG_LEGACY_DDL`
   逐字复刻，**不许增删列**——legacy `study.py` 用位置插入。
2. `search_index.db` 的 `doc` / `post` 形状是对 legacy 索引的兼容承诺，也不能改；索引版本号
   另开 `idx_meta` 表存（当前 `INDEX_VERSION = 4`）。

---

## 1. 已完成部分

### 1.1 阶段与提交对照

| 阶段 | Tag | 提交 | 交付摘要 |
| --- | --- | --- | --- |
| 阶段 0 | `stage-0` | `fec464f`、`23b811b`、`0f41586` | DSH 合规双半空壳、同源栅栏、离线渲染包、`mineruPath` 指针扩展 |
| M1 | `m1` | `fe39316`（merge `92ec5c3`，Tag 打在 merge 提交上） | D 盘金库底座、FSRS-5 复刻门禁、审核/复习流 |
| M2 | `m2` | `9c1d1f6`、`a5ec011`、`853bd41`（merge `fbcb5cf`） | 四类资料导入、AI 流式代理、考纲权重、自学闭环 |
| M3 | `m3` | `4b279b7`（merge `a765611`） | 阶段过滤复习、题库双向写、贴图、备份、错题本、加权出卷、DOCX 与 Agent 工具 |
| M4 | `m4` | `965f416`、`d7961aa`、`bb11b47`、`b49f82e`（merge `00a9745`） | 跨科总览/单科诊断、可重建全文检索、数据逃生舱（PC 端） |

分支全部保留：`feat/stage-0`、`feat/m1`、`feat/m2`、`feat/m3`、`feat/m4`。

### 1.2 按模块的交付清单

#### 模块 A · 基础与迁移（M1.1）

- `lib/db.js`（257 行）：`node:sqlite` 单连接 + `tune()`（WAL、`busy_timeout=5000`、
  `synchronous=NORMAL`、`foreign_keys=ON`）；`CARDS_EXTRA_COLUMNS` 六列扩展；
  `PLAN_DDL`（十表）、`SEARCH_DDL`。
- `scripts/migrate-legacy.mjs`（480 行）：一次性迁移 916 张卡、`tag` → `difficulty`/`tags` 分流、
  `audit='pending'`、学科归一；`outputs/` 纯 HTML 迁入 `vault/<subject_id>/notes/` 并登记
  `resources` 与 `resource_units`（`canonical` / `archived` 分级）。
- 迁移后真实库状态（`m4` 时刻）：9 学科 / 916 卡 / 244 资料 / 288 切片 / **916 张 `audit='pending'`**。

#### 模块 B · FSRS-5 调度（M1.2）

- `lib/fsrs.js`：19 权重 + 状态机纯 JS 复刻，与 legacy `study.py` 逐位对齐。
- `MASTERY_S_DAYS = 21` 是「掌握」阈值，全站共用（统计、进度卡、导出）。
- 门禁：`verify-fsrs.mjs` 12 项，916 卡 × 4 评分 × 3 轮，`s/d/due` 差值 `< 1e-12`。

#### 模块 C · 审核与复习流（M1.3）

- `lib/study.js`（634 行）：`subjectDashboard`、`auditQueue`、`reviewQueueDetailed`、`applyAudit`、
  `gradeCard`、`undoReview`、`listCards`、`createCard`、`updateCard`、`deleteCard`、
  `reviewStreak`、`setStudyPhase`、`setSubjectStatus`。
- 两条不变量：
  1. 复习写入必须事务 + `review_snapshot` 快照（`review_log` 单独无法还原
     `s/d/state/reps/lapses/last/due/last_grade`）；
  2. `review_queue` 只返回 `audit='ok'`——**审核闸门是卡片可复习的前提**。
- 键盘流：审核 `A/X/E`，复习 `空格/1-4/u`（`u` 撤销）。

#### 模块 D · 资料导入（M2.1）

- `lib/importer.js`（1314 行）：`planImport` / `commitImport` / `repairVaultPointers` /
  `listResources` / `listResourceUnits` / `ensureSubject`；常量 `DOC_ROLES =
  ['textbook','slides','notes','exam_sample']`、`CONFLICT_ACTIONS`。
- 四类来源：`pdf_mineru`（本机 MinerU 4.4.0，`50 页切片` + `middle_json` 三段胶水）、
  `pdf_text`（`pdfjs-dist`）、`mineru_zip`、`html` / `md` / `docx`。
- 治理：同名冲突必须人决定 `skip / overwrite / version`；`file_hash` 防重；
  断链指针按 `file_hash` 批量自愈。
- `lib/docx.js`（453 行）：DOCX 解析（段落 + 表格 + 标题层级）。

#### 模块 E · AI 接入（M2.2）

- `lib/ai.js`（762 行）：`ctx.get('llm')`（**不 import `dsh-llm`**）、`aiStatus`、`streamText`、
  `resolveAiRoute`；`/selfstudy/api/ai/stream` 透传 `text/event-stream` 且不缓冲。
- 降级契约：模型不可用时**不抛错**，返回 `{ available:false, reason }`，调用方各自退化：
  讲义 → 原文摘录（`source:'excerpt'`，头 70% + 尾 30%，`clip(raw, 4000)`）、出卡 → 手动通道、
  费曼 → 自评。
- 输出约定：`\ce{}`（mhchem）、` ```smiles ` 围栏（SmilesDrawer）、`$..$`（KaTeX）。

#### 模块 F · 考纲权重（M2.2）

- `extractTopicWeights`（从 PPT 大纲）/ `draftWeightsFromOutline`（文本考纲粘贴）/
  `upsertTopicWeights` / `deleteTopicWeights`。
- 四档 `weight ∈ {0,1,2,3}`，`CHECK(weight BETWEEN 0 AND 3)`；越界拒绝。
- **真实库当前 `topic_weights = 0 行`**（尚未录入考纲，见 §4 建议 7）。

#### 模块 G · 自学闭环（M2.3）

- `lib/course.js`（917 行）：`buildStudyTree` / `ensureCourse` / `listCourse` / `getLesson` /
  `teachLesson` / `explainFurther` / `extractLessonCards` / `addManualCard` / `gradeFeynman` /
  `completeLesson`；常量 `WEIGHT_PHASES`、`DEPTH_BY_WEIGHT`、`CARD_BAND`、`DEPTH_LABEL`、
  `FEYNMAN_LABEL`。
- 权重语义：`weight=0` 跳过、`3` 深挖出 6–8 张 `pending` 卡、`1` 速览出 1–2 张。
- `lib/text.js`：`toPlainText(html)` + `clip(text, budget)`，**建索引与讲义共用同一套
  HTML→纯文本规则**（M4.2 从 `course.js` 抽出）。

#### 模块 H · 阶段过滤 / 备份 / 贴图 / 题库双向写（M3.1）

- `lib/phase.js`（163 行）：`phasePolicy(db, subjectId, phaseOverride)` →
  `{ phase, retention, weighted, weightRows, notice, weightOfCard }`；`inScope(policy, card)`；
  `SPRINT_RETENTION = 0.95`（`RETENTION_PHASES = ['final']`），平时 `0.9`；`DEFAULT_WEIGHT = 2`。
- `lib/backup.js`：`ensureDailyBackup` / `listBackups` / `pruneBackups`，`BACKUP_KEEP = 7`，
  同日幂等。
- `lib/images.js`：`saveUserImage` / `resolveUserImage`，`IMAGE_DIR='user_images'`、
  `IMAGE_MAX_BYTES = 12 MB`；同图去重、拒 SVG、拒路径穿越。
- 题库双向写：新建进 `pending`、编辑不碰 FSRS 字段、可退回待审、删除连带清 `review_log`。

#### 模块 I · 错题本（M3.2）

- `lib/mistakes.js`（377 行）：`ERR_TYPES = ['知识缺口','记忆错误','计算失误','审题失误']`
  （与库内 `CHECK` 逐字对齐）、`CHAP_ALERT_THRESHOLD = 3`、`createMistake` / `updateMistake` /
  `deleteMistake` / `listMistakes` / `explainMistake` / `setMistakeNote` / `mistakeToCard`。
- `ai_note` 是**缓存不是日志**：模型不可用返回 `AI_UNAVAILABLE`，绝不写空串；改题干才作废，
  只改错因保留。
- 同章 ≥ 3 题提醒按**全科**统计，不被列表筛选吃掉。

#### 模块 J · 加权出卷与打印（M3.3）

- `lib/exam.js`（799 行）：`buildBlueprint`（`考纲权重 × (1 + 错题系数)`，`MISTAKE_FACTOR_CAP = 2`）/
  `createExam` / `listExams` / `getExam` / `deleteExam` / `addExamMistake` / `examForPrint` /
  `toLatex` / `toMarkdown` / `escapeTexKeepMath` / `readSampleHtml` / `allocateCounts`。
- 常量：`DEFAULT_TOTAL = { midterm: 20, final: 30, normal: 20 }`、
  `TYPE_ORDER = ['名词解释','简答','计算']`、`TYPE_RATIO = { 0.3, 0.45, 0.25 }`。
- 缺题兜底：库存不足按到期顺序从本章其余卡补齐——**宁可比例失真也不掉题量**。
- 打印页：独立窗口 `/selfstudy/exam/<id>/print`，A4、`.q` 断页保护、打印媒体隐藏工具条；
  答案页每题一个「记入错题」按钮回流 `mistakes`。

#### 模块 K · Agent 工具（M3.4）

- `lib/agent.js`（570 行）：四个 dsh-tools `study_due` / `study_search` / `study_card_add` /
  `study_mistake_add`（支持 `subject` 与 `phase` 过滤），`/study` 命令族
  （`due` / `search` / `card` / `mistake` / `subjects` / `help`）。
- `runSearch` 双通道：卡片走 `searchCards`（LIKE 正/背面），单元走 `searchDocs`（BM25 索引），
  索引缺席或版本过期退化为 `searchUnitTitles`（LIKE 标题）+ `notice`。

#### 模块 L · 统计诊断（M4.1）

- `lib/stats.js`（521 行）：`reviewTrend`（14 天）、`auditMix`、`masteryBuckets`、`mistakeTypes`、
  `chapterMistakes`、`weightMix`、`subjectDiagnosis`、`statsOverview`、`buildStats`。
- 四张图全部由前端**纯 SVG** 绘制，零第三方图表库。
- 口径四条：掌握阈值 `MASTERY_S_DAYS = 21`；掌握率分母是**已通过**卡（待审卡不稀释）；
  趋势只数 `undone = 0`；到期数走 `phasePolicy` + `inScope`，与「今日」页角标同源。
- `verdict` 是规则拼的、不依赖 LLM，`headline` 由**触发原因**决定而非按 `level` 反查。

#### 模块 M · 全文检索（M4.2）

- `lib/search.js`（439 行）：`BM25_K1 = 1.2`、`BM25_B = 0.6`、`INDEX_VERSION = 4`、
  `INDEXED_STATUS = ['canonical','supplement']`、`normalize` / `tokenize` / `termFreq` /
  `indexStatus` / `buildIndex` / `searchDocs` / `searchOnce`。
- 切词：NFKD → 去组合记号（`\p{M}`）→ NFKC → 小写；CJK 滑窗 bigram（单字保留单字）；拉丁/数字整词 + bigram。
- 增量：按 `mtime + chars` 指纹跳过未改文件；`force` 全量清空重来；文件读不到只计 `missing`
  并**保留**旧 `doc`，不因一次 IO 抖动销毁索引。
- 路径键：`doc.path = ${subject_id}/${file_rel_path}`（绕开 `doc.path` UNIQUE 与跨科重名，
  见 KI-6）。
- 真实库实测（2026-12-11 复跑，`study.db` 副本 + 临时 `search_index.db`）：194 篇 /
  141,501 词元 / 614,732 条倒排；全量建索引 7.08 s、增量全 skip 0.26 s。
  `verify-search.mjs` 的 p95 断言实测：葡萄糖 11.3 ms / 变旋现象 8.6 ms /
  马克思主义 剩余价值 19.7 ms / SN1 SN2 1.6 ms / 线粒体 氧化磷酸化 2.8 ms /
  glucose 6.5 ms / 熵增 6.9 ms（验收线 50 ms）。`indexStatus` 返回
  `{docs:194, grams:141501, postings:614732, version:4, expectedVersion:4, stale:false}`。
- 前端「检索」页：BM25 降序、`<mark>` 高亮、全部/单科收窄、一键重建、点资料进阅读器、
  点卡片带词跳题库。

#### 模块 N · 数据逃生舱（M4.3 PC 端）★ 本阶段核心交付

**入口**：`web/index.html` 的「今日」页（`<section id="panel-today">`，标记起始行 600）内
`<h2>数据逃生舱</h2>` 区块——标记 `web/index.html:623-640`，JS `web/index.html:1519-1581`
（`fillExportScope` L1525 / `loadExportPanel` L1542 / `doExport` L1567），事件绑定
`web/index.html:3975-3978`。该区块不新增 CSS，复用既有 `.toolbar` / `.note` / `.field`。

**UI 元素**：

| id | 类型 | 作用 |
| --- | --- | --- |
| `expCsv` | button | `doExport('csv')` |
| `expMd` | button | `doExport('md')` |
| `expApkg` | button | `doExport('apkg')` |
| `expTex` | button | `doExport('tex')` |
| `expScope` | select | 范围：`''`=全部学科，否则 `subject_id`（选项文案 `<学科名>（<卡数>）`） |
| `expInfo` | p.note | 概况行：`共 N 张卡可导出：<科名> <n> · …` |

**下载实现**：`<a download>` 原生下载（不走 `fetch` + Blob），因此服务端的
`content-disposition` 文件名直接生效，二进制不额外占一份内存。

**接口接线（两条，均在 `lib/index.js`）**：

```text
GET /selfstudy/api/export?format=csv|md|apkg|tex[&subject=<subject_id>][&audit=<audit>]
    → 200 二进制流
      content-type: text/csv; charset=utf-8 | text/markdown; charset=utf-8
                    | application/x-tex; charset=utf-8 | application/octet-stream
      content-disposition: attachment; filename="selfstudy-cards-<all|subject_id>-<yyyymmdd>.<ext>"
      cache-control: no-store
    → 400 { ok:false, code:'BAD_FORMAT', reason:'不支持的格式：…' }
    实现位置：lib/index.js:671（分支 `route === 'export' && isRead`）
    实现函数：lib/export.js:725 `exportCards(db, { format, subjectId, audit })`

GET /selfstudy/api/export/status
    → 200 { ok:true, formats:['csv','md','apkg','tex'], total:<int>,
            bySubject:[{ id, n }] }        // 按 n 降序
    实现位置：lib/index.js:691（分支 `route === 'export/status' && isRead`）
```

两个接口都是 **GET + 纯读**，不改动任何数据；`export/status` 存在的原因是「避免点了才知道
是空的」。

**四种格式的生成器（`lib/export.js`，776 行）**：

| 格式 | 函数 | 关键实现 |
| --- | --- | --- |
| CSV | `toCardsCsv` (L221) | UTF-8 **BOM**（`\ufeff`，否则 Excel 按 GBK 解，中文全乱码）；`\r\n` 行尾；仅含 `,` `"` 换行时加引号且 `"` 双写；列顺序 `CSV_COLUMNS` 即契约（`id, subject_id, subject_name, chap, kind, front, back, tags, audit, state, s, d, due, reps, lapses, src`）；`.` 章导出为「未分章」而非字面 `.` |
| Markdown | `toCardsMarkdown` (L263) | 每科一个 `##`、每卡 `### 正面` + 元信息行 `*<章> · <kind> · <tags>*` + 背面原文；公式与 `**粗体**` 原样保留（Markdown 本就是卡片正文的原生格式） |
| APKG | `toCardsApkg` (L556) | 手搓 Anki **schema 11** 的 `collection.anki2`（`ANKI_SCHEMA` 逐字对齐 Anki `storage/schema11.sql`）；学科 → 牌组 `1000000+i`；字段「正面 / 背面」；`latexPre` 开 MathJax；note/card id 用 `nowMs + 序号` 防同毫秒撞主键；`sfld` / `csum` 用剥标签后的纯文本；` ```smiles ` → `<pre class="smiles">` |
| .tex | `toCardsTex` (L294) | `ctexart` + `amsmath` + `mhchem` + `graphicx` + `fontspec`；`\setmainfont{DejaVu Sans}`；转义复用 `exam.js` 的 `escapeTexKeepMath`（只转文本段，`$..$` 原样）；` ```smiles ` → `verbatim` |

**`lib/zip.js`（197 行）**：零依赖 ZIP 编解码——UTF-8 文件名置 flag `0x0800`、CRC32 校验、
`< 64` 字节强制 store、否则试 deflate 压不小就 store。APKG 走临时目录落 `collection.anki2`
再打包，因为 `node:sqlite` 的 `DatabaseSync` 没有 `serialize`/`backup`。

**为什么四份都自己写**：导出是「拿走就能用」的承诺。CSV 要 Excel 直接打开、`.tex` 要
`xelatex` 直接编译、`.apkg` 要 Anki 直接导入。任何一环依赖第三方包，都会让「逃生舱」在
最需要它的时候打不开。

**真实库导出实测（`m4` 时刻，916 张卡）**：

| 格式 | 字节 | 结构 |
| --- | --- | --- |
| CSV | 526,051 | 917 行（1 表头 + 916 卡） |
| Markdown | 325,311 | 916 个 `###` |
| .tex | 341,797 | `xelatex` 编译 98 页，`Missing character` = 0 |
| APKG | 215,120 | `notes = cards = 916`，无丢卡 |

（APKG 字节数随 ZIP 内条目时间戳浮动，复测在 214,941–215,120 之间；其余三份逐字节稳定。
文件名形如 `selfstudy-cards-all-20261211.<ext>`，单科时 `<all>` 换成 `subject_id`。）

### 1.3 验收脚本与全量门禁结果

**全部脚本位于 `scripts/`。以下数字为 Tag `m4` 上重新执行的实际输出（2026-12-11 复跑）**：

| 脚本 | 覆盖 | 结果 |
| --- | --- | --- |
| `verify-bundle.mjs` | 提交前 6 项静态门禁（`package.json` 契约、`cordis.patch.yml`、client 闭包、`apply` 导出） | **6/6** |
| `smoke.mjs` | 32 项契约回归（`apply` 不逃逸、路由表、栅栏、locale 等） | **32/32** |
| `verify-fsrs.mjs` | M1.2 FSRS-5 差分（916 × 4 评分 × 3 轮，`< 1e-12`） | **12/12** |
| `verify-migration.mjs` | M1.1 迁移（916 卡、`subject_id` 100%、`audit='pending'`、D 盘落盘、断链报告） | **全部通过** |
| `verify-import.mjs` | M2.1 四类导入、MinerU 胶水、版本治理、哈希自愈（需本地生成 `fixtures/*.pdf`） | **35/35** |
| `verify-ai.mjs` | M2.2 AI 降级、SSE 透传、考纲提取、四档权重（假 llm 桩，纯离线） | **44/44** |
| `verify-course.mjs` | M2.3 树/讲义/出卡/费曼/学完全链路（纯离线） | **51/51** |
| `verify-phase.mjs` | M3.1 阶段过滤、权重优先、备份滚动 | **27/27** |
| `verify-mistakes.mjs` | M3.2 四档错因、同章提醒、`ai_note` 缓存、一键转卡 | **39/39** |
| `verify-exam.mjs` | M3.3 蓝图权重、题型配比、打印页、`.tex`/`.md` 导出 | **48/48** |
| `verify-agent.mjs` | M3.4 DOCX 入库、4 个 dsh-tools、`/study` 命令族 | **91/91** |
| `verify-stats.mjs` | M4.1 统计口径与独立 SQL 逐项比对 | **79/79** |
| `verify-search.mjs` | M4.2 切词 / BM25 复算 / 增量 / 废稿 / 删库重建 / 延迟 | **61/61** |
| `verify-export.mjs` | M4.3 ZIP 自证 / CSV BOM / MD 结构 / `.tex` 真编译 / APKG 真 SQLite / 学科过滤 / 非法格式 | **82/82** |
| `verify-export.mjs --real` | 上者 + 7 项真实库断言（916 卡整库导出） | **89/89** |
| `verify-desk.mjs` | 夹具服务路由与前端契约（不经 `lib/index.js`） | **36/36** |
| `ui-probe-m43.mjs` | M4.3 界面：四格式真下载、BOM、APKG 签名、单科范围、切页保留、控制台零报错 | **36/36** |

**脚本断言合计 643 项** = 上表 `verify-bundle` 至 `verify-desk` 共 14 行相加
（6+32+12+35+44+51+27+39+48+91+79+61+82+36）；`verify-migration` 只输出「1.1 全部通过」
无编号计数，故未计入。`verify-export` 换用 `--real` 时总数为 **650 项**。全部 `exit code 0`。
把界面探针 `ui-probe-m43` 的 36 项也算进来是 **679 项**。
另有界面验收脚本 `ui-probe.mjs`、`ui-probe-m3.mjs`、`ui-probe-m3b.mjs`、`ui-probe-m3c.mjs`、
`ui-probe-m4.mjs`、`ui-probe-m42.mjs`（无头 Chrome + CDP，需先起 `serve-desk.mjs`）。

**一键复跑**：

```bash
node scripts/verify-bundle.mjs && node scripts/smoke.mjs
for s in fsrs migration import ai course phase mistakes exam agent stats search export; do
  node scripts/verify-$s.mjs || break
done
node scripts/verify-desk.mjs
node scripts/serve-desk.mjs --port 4199 &
node scripts/ui-probe-m43.mjs --url http://127.0.0.1:4199/selfstudy/
```

---

## 2. 未完成部分（仅移动端，以 `docs/ROADMAP-PHASE2.md` 为准）

一期只交付了 4.3 的 **PC 端**（导出）。移动端响应式与触控手势**整体推迟到二期**，
范围逐条对应 `docs/ROADMAP-PHASE2.md`（67 行），本节不改写、不扩充。

### A. 响应式布局（P0）

| 项 | 现状 | 二期目标 |
| --- | --- | --- |
| 顶栏 tab | 11 个 tab 横向平铺，390px 下溢出 | ≤ 768px 收进「更多」抽屉或横向滚动 + 当前项自动滚入视口 |
| 今日页卡片网格 | 固定 `repeat(auto-fill, minmax(320px, 1fr))` | ≤ 768px 单列，间距 16px → 12px |
| 统计页四图 | SVG 固定 `viewBox` + 最小宽度，窄屏出横向滚动条 | `viewBox` 不变、容器 `width:100%`，图例折行；横条图轴标签 390px 下截断到 6 字 + 省略号 |
| 自学页双栏 | 左树 320px 固定 + 右栏 flex | ≤ 900px 改为「树 / 正文」两态切换，返回按钮固定顶栏 |
| 阅读器 | 单栏，工具栏按钮换行后挤压正文 | 工具栏 `position: sticky`，按钮图标化（≥ 44px 触控目标） |
| 审核 / 复习浮层 | 键盘提示 `A/X/E`、`空格/1-4` 常驻 | ≤ 768px 隐藏键盘提示，改底部四按钮评分条 |
| 出卷打印页 | A4 固定宽度，手机上是缩小版 | 保持 A4（打印用），屏幕态加 `@media screen` 流式排版 |
| 表格（题库 / 错题 / 备份） | `<table>` 横向滚动 | ≤ 768px 改卡片列表（每行一张卡，字段竖排） |

### B. 触控手势（P0）

- 复习浮层：左右滑 = 上一张 / 下一张，上滑 = 显示答案，下滑 = 收起。
- 阅读器：左右滑翻单元，双指缩放（当前 `user-scalable` 未禁，需确认不与浏览器缩放冲突）。
- 长按卡片 = 快捷菜单（编辑 / 转错题 / 删除）。
- 所有手势必须有**键盘与按钮的等价路径**，手势只做加速，不做唯一入口。

### C. 移动端专属能力（P1）

- `Ctrl+V` 贴图在移动端无对应操作 → 加「拍照 / 从相册选」
  `<input type="file" accept="image/*" capture="environment">`，复用 `lib/images.js` 的
  `saveUserImage`（去重、拒 SVG、限 `IMAGE_MAX_BYTES` 已具备）。
- PWA：`manifest.json` + Service Worker 缓存 `assets/katex`、`assets/chem`、`web/index.html`，
  断网可复习（数据在 D 盘，需确认离线写入队列策略——二期最大设计问题）。
- 安全区：`env(safe-area-inset-*)` 处理刘海屏底部评分条。

### D. 二期验收标准（对齐 4.3 原文）

1. 390×844（iPhone 14）与 360×800（Android 常见）两档下**触控完成 5 张复习**（滑动手势 +
   底部评分条），无横向溢出、无元素重叠。
2. 两档下导出四种格式，文件与 PC 端**逐字节可比**（导出是 Host 侧能力，视口不该影响结果
   ——这条本身就是回归测试）。
3. `verify-bundle.mjs` 全绿 + 新增 `verify-mobile.mjs`（视口断言：
   `document.documentElement.scrollWidth <= innerWidth`，逐 tab 检查）。
4. 手势有等价按钮路径（可访问性）：每个手势操作都能用可见按钮完成。

### 二期分支与交付

- 分支：`feat/m5-mobile`；合并回 `main`、打 Tag `m5`、推送。
- 每完成一节（A/B/C）单独跑一次 `verify-bundle` + `verify-mobile`，不攒到最后。

> 一期不处理 KI-1…KI-6 的原因见 §3.3-A：它们改的是**存量数据与表结构**，二期改的是
> **视口**；两者混做，任何回归都分不清是数据问题还是布局问题。

---

## 3. 遇到的问题

### 3.1 已定位并修复（有对应验收）

#### 问题 1 · ` ```smiles ` 结构式围栏原样漏进 `.tex` 与 APKG 卡面

- **现象**：卡片背面形如

  ````text
  阿司匹林的结构式：
  ```smiles
  CC(=O)Oc1ccccc1C(=O)O
  ```
  ````

  导出后三个反引号与 SMILES 字面量原样进入 `.tex` 正文，`xelatex` 直接编不过；
  APKG 里则是三个反引号出现在 Anki 卡面。
- **根因**：`.tex` 与 APKG 的正文渲染只做了「文本转义」，没有把 Markdown 围栏当结构处理。
  `.tex` 里反引号不是合法字符序列，`_` 等又会被转义规则搅乱；APKG 的字段是 HTML，不认识
  Markdown 围栏。
- **修法**：`.tex` 把围栏内容转 `verbatim` 环境（逐字符保真）；APKG 把围栏转
  `<pre class="smiles">`（Anki 侧再交给 SmilesDrawer 或原样展示）。围栏**外**的说明文字
  仍按普通文本处理。
- **验收方式**（`scripts/verify-export.mjs` ⑤b 段，8 项）：
  1. 反引号围栏不出现在 `.tex` 正文；
  2. SMILES 出现在 `verbatim` 内；
  3. `verbatim` 内逐字符保真；
  4. 围栏外的说明文字仍在；
  5. `\setmainfont{DejaVu Sans}` 存在；
  6. `xelatex` 真编译 `exit 0`；
  7. 编译日志零 `Missing character`；
  8. （APKG 段）`<pre class="smiles">` 存在且含 SMILES、不再残留三个反引号。
- **造数**：第 5 张夹具卡 `organic#00000005`（阿司匹林），常量 `SMILES_CARD` / `SMILES_BODY`
  供断言复用。

#### 问题 2 · `.tex` 缺字形导致 PDF 化学式空白

- **现象**：`.tex` 能编译成功（`exit 0`），但 PDF 里 `α β ₂ ⇌ ① ✓` 等符号**整片空白**。
- **根因**：`ctexart` 默认拉丁主字体 `lmroman` 不含这批字形。TeX 对缺字形**只警告不报错**
  （`Missing character: There is no α in font …`），所以「编译通过」完全不等于「内容完整」
  ——这是**静默丢内容**。
- **量化过程**：用 `xelatex` 逐字体编译同一串 48 个符号
  （`α β γ δ ε π σ ω ′ ⁶ ⁸ ⁹ ⁺ ⁻ ⁿ ₀-₉ ₙ Ⅰ Ⅱ ↔ ⇄ ⇌ ⇒ ∶ ≈ ≠ ≡ ≥ ≫ ①-⑩ ═ ✓ ✗`），
  统计日志里的 `Missing character` 条数：

  | 字体 | 缺字形类数 |
  | --- | --- |
  | `SimSun` | 48 |
  | `Microsoft YaHei` | 44 |
  | `Cambria Math` | 10 |
  | `Segoe UI Symbol` | 4 |
  | `Arial Unicode MS` | 2 |
  | **`DejaVu Sans`** | **0** |

  另试过 `\newunicodechar` + `\newfontfamily\symfont` 逐字符映射方案：`xelatex` 报
  `! Undefined control sequence.` 且 `Ⅰ` 仍缺，维护 48 条映射不划算，放弃。
- **修法**：`toCardsTex` 头部加 `\usepackage{fontspec}` + `\setmainfont{DejaVu Sans}`
  （TeX Live 自带，覆盖全；CJK 仍由 ctex 的 SimSun 接管）。代码内附注释说明「只警告不报错」。
- **验收方式**：`verify-export.mjs` 用 `resolveXelatex()` 真调 `xelatex` 编译，断言
  `exit 0` **且** 日志零 `Missing character`。`resolveXelatex()` 依次探
  `spawnSync('xelatex', ['--version'])` → `D:/Latex/texlive/2026/bin/windows/xelatex.exe` →
  `C:/texlive/2026/bin/windows/xelatex.exe` → `/usr/bin/xelatex` →
  `/usr/local/texlive/2026/bin/x86_64-linux/xelatex`；找不到返回 `null` 时**降级为静态断言**
  （验收不绑死某台机器的 TeX 装法）。
- **真实库复核**：`exportCards(db,{format:'tex'})` → `xelatex` → `missing=0`、
  `Output written on real.pdf (98 pages)`。

#### 问题 3 · 资料页 vault 内图片 404

- **根因**：路径拼接漏了 `subject_id` 段。`resource_units.file_rel_path` 是**相对学科目录**
  的路径，直接拼 `./vault/<relPath>` 必然 404。
- **修法**：`./vault/${subjectId}/${relPath}` 并**逐段** `encodeURIComponent`
  （整串编码会把 `/` 也编掉）。

#### 问题 4 · SmilesDrawer 在 `hidden` 容器里初始化得到 0 宽画布

- **根因**：`display:none` 的元素 `clientWidth = 0`，SmilesDrawer 按 0 宽计算后画出空白。
- **修法**：改为**容器可见后再绘制**（切页/展开后再调 render）。

#### 问题 5 · 考纲抽取按「名字」upsert 导致重跑翻倍

- **根因**：`topic_weights` 以 `topic_name` 匹配 upsert，同一章名在不同 `unit_id` 下重复插入。
- **修法**：改为按 `id` upsert。

#### 问题 6 · 文本考纲解析不吃全角标点

- **现象**：用户粘贴的中文考纲用 `，；：（）` 分隔，解析出 0 条。
- **修法**：解析前归一全角/半角标点。

#### 问题 7 · `weight` 越界未拒

- **修法**：`weight` 必须是 `0–3` 整数，越界直接拒绝（与库内 `CHECK(weight BETWEEN 0 AND 3)`
  对齐），避免 UI 与 DB 两套判断。

#### 问题 8 · 无模型时讲义把 HTML 标签当正文

- **根因**：`teachLesson` 的摘录降级路径直接 `clip(raw, 4000)`，而部分单元是 HTML。
- **修法**：先 `toPlainText()` 剥标签再裁切（M4.2 抽出为 `lib/text.js`，建索引与讲义共用）。

#### 问题 9 · 自学树节点计数错误

- **修法**：按 `resource_units` 实际行数计数，不用估算值。

#### 问题 10 · 出卷蓝图中 `.` 章权重恒 0 导致整卷退化单一题型

- **现象**：`fact` / `term` 两类共 30 张卡 `chap='.'`（无 `resource_units` 归属），
  `chapterSnapshot` 给权重 0，配题全落到单一题型。
- **修法（兜底）**：「无 unit 但有卡片的章按权重 2 参与命题」。**这是兜底不是正解**，
  正解登记为 KI-2。

#### 问题 11 · 过时验收基线

- `verify-migration` / `verify-desk` 的期望值随 schema 演进而过期（如卡片数、路由数），
  已按当前 schema 更新。

#### 问题 12 · 验收脚本自身的两处缺陷（M4.3 收尾）

- `单科导出只含该科卡片` 硬编码期望 `2`，加第 5 张夹具卡后应为 3 → 改为
  `NASTY.filter(c => c.subjectId === 'organic').length`。
- `反引号围栏不出现在 .tex 正文里` 的失败提示恒输出「仍有 ``` 漏出」（成功时也打印，误导）
  → 改为 `残留 ${(tex.match(/```/g) ?? []).length} 处`。

#### 问题 13 · 交付截图脚本起不来 Chrome

- **现象**：`--user-data-dir` 用相对路径时 Chrome 不启动，
  `fetch http://127.0.0.1:PORT/json/version` 返回空，随后
  `DOMException [SyntaxError]: TypeError: Invalid URL` at `new WebSocket`。
- **修法**：输出目录绝对化（`resolve()`），profile 用 `join(dirname(OUT), 'profile-' + PORT)`
  （按端口分目录，避免同 profile 被占）。

#### 问题 14 · Git 推送三种失败模式（运维层面）

1. `fatal: unable to access '...': schannel: server closed abruptly (missing close_notify)`
2. `CONNECT tunnel failed, response 502`（经代理 `http://127.0.0.1:13825`）
3. `fatal: could not read Username for 'https://github.com'`（无 credential helper）

`git config --global http.sslbackend=openssl` 也无效——该 git 构建报
`Ignoring unavailable SSL backend 'openssl'; using 'schannel'`。**当时的解法是把 token 内联进
URL 推送**，并用 `git ls-remote` 复核：`refs/heads/main = 00a9745`、`refs/tags/m4 = 4d18d36`、
`refs/tags/m4^{} = 00a9745`。此解法已记入 §4 建议 9（应改为 credential helper）。

### 3.2 环境级副作用（非代码缺陷，详见 `docs/ENV-NOTES.md`）

| 编号 | 内容 | 状态 |
| --- | --- | --- |
| ENV-001 | MinerU 模型缓存 2.0 GB 从 C 盘迁至 `D:\dsh\selfstudy\mineru-home`（`MINERU_HOME` 接管） | 已解决 |
| ENV-002 | `mineru server`（doclib 常驻）无法启动：父目录 ACL 过宽，`PermissionError: Credential configuration directory must not be writable by other users.` | **未解决，有绕行**（改用 `50 页切片` CLI） |
| ENV-003 | 金库内 7 处断链图，全部位于 `data/vault/biochem/notes/期中复习_第2-3-9-10章/src/`，源目录本来就缺 | 不修（历史遗留） |
| ENV-004 | `cards.difficulty` 755 行为空 | 设计如此（`tag` 分流规则），`tags='' AND difficulty=''` 为 **0** 张，无信息丢失 |

### 3.3 仍然存在的遗留风险

**A. 存量数据与表结构（登记于 `docs/KNOWN-ISSUES.md`，一期刻意不修）**

| 编号 | 风险 | 影响面 | 为什么一期不动 |
| --- | --- | --- | --- |
| **KI-1** | 卡片答案被上游正则截断。根因在**本仓库之外**的 `D:/workbuddy/sutdy/tools/study/study.py:218`：`DEF_REV_RE` 的捕获组 `([^。；：]{12,140}?)` 非贪婪，`\s*` 不吞中文字符，`统` 与 `称为` 之间无空白 → `统` 留在 body 末尾、`称为` 被当分隔符吃掉。`biochem` 56 张中 **2 张**命中（同一内容两个 `src` 各存一份）。全库 916 张中 435 张尾部无终止标点，抽样绝大多数是正常短答 | 出卷答案页、复习卡背面、错题解析引用均显示断句答案 | 修法 B（修正则重抽取）会让卡 id `f'{src}#{hash(front,back)&0xFFFFFFFF:08x}'` 全库重算，需连带迁移 `review_log` / `mistakes` / `study_exams` |
| **KI-2** | `.` 章（30 张 `fact`/`term` 卡）无 `resource_units` 归属，权重靠「无 unit 按 2」兜底 | 出卷题型配比可能失真 | 正解是按 `src` 回填真实章名（`src` 已带 `第X章_xxx`，可无损推导），属数据治理 |
| **KI-3** | `resources` 无 `file_rel_path` 列（只有 `vault_rel_dir` + `source_path`），`resource_units` 才有 | `lib/exam.js` 的 `resourceAbsPath()` 运行时拼路径绕过；任何新代码按表取路径都会踩 | 表结构变更 |
| **KI-4** | 全库 916 张 `audit='pending'`，`approved=0`、`due=0`、`mastered=0`，统计图**必然全空** | 这是**诚实结果不是 bug**：审核闸门按设计工作 | 需人工审完 916 张，代码不能代劳。M4.1 用 `scripts/make-stats-demo.mjs` 造演示库验收渲染 |
| **KI-5** | 到期数口径必须与「今日」页同源（`phasePolicy` + `inScope`） | 任何一处偷懒用裸 SQL（`audit='ok' AND due<=now`），冲刺阶段会出现「统计写 40、队列只有 3」 | 已用 `verify-stats.mjs` ③ 组守住（`bio(final)` 到期 2、`normal` 到期 3） |
| **KI-6** | `search_index.doc.path` 是 UNIQUE，但 `file_rel_path` 相对学科目录、跨科真实重名（`notes/期中必背重点清单_四科.html` 在 biochem/marx/organic/physics_up 各一份） | 若照 legacy 直写会静默只留一篇却标 `docs=194`，检索缺 3/4 | M4.2 用 `${subject_id}/${file_rel_path}` **绕开**；彻底归一要给 `doc` 加 `subject_id` 列 |

**B. 工程与运维**

- **无 CI**：仓库无 `.github/`，643 项断言全靠本地手跑。任何一次「忘了跑」都会让门禁形同虚设。
- **`web/index.html` 单文件 4092 行**：11 个 tab、CSS、JS 全在一个 `<script type="module">` 里。
  改一处容易误伤另一处，`ui-probe-*` 只能覆盖已写到的路径。
- **Git 凭据**：当前靠内联 token 推送，且 token 曾在会话中明文出现（见 §4 建议 9）。
- **`serve-desk.mjs` 需独立维护一份路由表**（649 行，不经 `lib/index.js`）。每加一条 API 都要
  在夹具里补一条，是最容易漏的同步点。
- **ENV-002**：`mineru server` 常驻方案不可用，只能走切片 CLI；大 PDF 导入是串行慢路径。

**C. 数据现状（`m4` 时刻，供接手者校准预期）**

```text
subjects 9 | cards 916（audit=pending 916）| resources 244 | resource_units 288
topic_weights 0 | mistakes 0 | study_exams 0 | study_courses 0 | study_lessons 0 | review_log 0
```

即：**功能齐全但业务数据尚未启用**——没有考纲权重、没有错题、没有出卷记录、没有复习记录。
所有「有数据时」的界面形态由 `make-stats-demo.mjs` 与 `fixtures/` 造数验收，不代表真库现状。

**接手第一件事**：`search_index.db` 在 `m4` 时刻是**空库**（`doc=0`、`post=0`、`idx_meta=0`，
文件 32,768 B）。它可重建，打开「检索」页点「重建索引」或调
`POST /selfstudy/api/search/rebuild` 即可（实测 7.08 s / 194 篇）。检索在索引缺席时
自动退化为 LIKE 标题匹配，不会报错，但排序与全文命中不可用。

---

## 4. 优化建议

按「投入产出比 × 风险」排序。每条给出**为什么**与**怎么做**，不含推测性收益数字。

### 建议 1 · 数据治理一次性收口（KI-1 / KI-2 / KI-3 / KI-6）

- **为什么**：这四条互相牵连——KI-1 若走「修正则重抽取」，卡 id 全库重算，`review_log` /
  `mistakes` / `study_exams` 的引用必须同批迁移；KI-2 的章名回填与 KI-6 的 `doc.subject_id`
  列也属同一次结构变更。**分四次做就要迁移四次主键**。
- **怎么做**：写 `scripts/reconcile-data.mjs`，单事务内完成：
  1. KI-1 走**方案 A**（定向清洗 2 行，`统`/`称`/`叫`/`即` 回退到术语侧）——主键不变，
     风险最低；
  2. KI-2 按 `src` 的 `第X章_xxx` 回填 30 张卡的 `chap` 与 `unit_id`；
  3. KI-3 给 `resources` 加 `file_rel_path`（`ALTER TABLE ... ADD COLUMN` 后回填）；
  4. KI-6 给 `search_index.doc` 加 `subject_id` 并重写 `path` 为 `file_rel_path`，
     `INDEX_VERSION` +1 强制重建。
  每条改动前后跑一次 `verify-migration` + `verify-stats` + `verify-search`，并把
  `KNOWN-ISSUES.md` 对应条目改为「已治理（commit xxx）」。

### 建议 2 · 把「916 张卡待审」变成可完成的动作

- **为什么**：KI-4 是所有统计页空白的唯一原因，也是复习流从未启动的唯一原因。当前审核流是
  全屏 `A/X/E` 逐张，916 张 ≈ 大量重复劳动，人必然半途放弃。
- **怎么做**（三条互补，都不改数据语义）：
  1. **批量接受**：审核流加「按 `src` 整批通过」与「按章整批通过」（同一份资料抽出的卡
     质量同源，逐张审没有增量信息）；
  2. **抽样审核**：先随机抽 20 张审，全通过则允许「整批通过 + 事后可退」，把闸门从
     「逐张把关」变成「抽检 + 可回退」；
  3. **导入期开关**：`planImport` 增加 `audit: 'ok' | 'pending'` 选项，让「自己写的笔记
     抽出的卡」默认直接进复习队列。默认值仍为 `pending`，不破坏现有契约。

### 建议 3 · 加 CI（GitHub Actions），把 643 项断言变成硬门禁

- **为什么**：现在门禁靠自觉。11 个 `verify-*.mjs` 里有一半是**纯离线**的
  （`ai` / `course` / `phase` / `mistakes` / `exam` / `stats` / `search` / `export` /
  `bundle` / `smoke` / `desk`），完全可以在 CI 跑。
- **怎么做**：`.github/workflows/gate.yml`，`ubuntu-latest` + `node 24`：

  ```yaml
  - run: npm ci
  - run: node scripts/verify-bundle.mjs
  - run: node scripts/smoke.mjs
  - run: |
      for s in ai course phase mistakes exam stats search export desk; do
        node scripts/verify-$s.mjs || exit 1
      done
  ```

  需要外部资产的 `verify-import`（要 `fixtures/*.pdf`）与 `verify-export --real`
  （要真实库）标记为 `workflow_dispatch` 手动触发。`verify-export` 的 `xelatex` 断言在 CI 里
  会走 `resolveXelatex()` 的降级分支（无 TeX），属预期行为。

### 建议 4 · 拆 `web/index.html`

- **为什么**：4092 行单文件已经是修改成本的主要来源。它是**无构建**的 ESM
  （`<script type="module">`），拆文件不需要引入打包器。
- **怎么做**：保持「无构建、直接 `import`」的前提下拆成 `web/js/{api,state,render,panels/*}.js`，
  `web/index.html` 只留 CSS + 挂载点。**约束**：必须保持同源 iframe 加载与「改文件仅刷新即生效」
  （这是阶段 0 的验收项），所以不能用 `type="module"` 之外的构建产物。每拆一块跑一次
  对应 `ui-probe-*`。

### 建议 5 · 把 `serve-desk.mjs` 的路由表从「手工复制」改成「共享」

- **为什么**：夹具服务独立维护一份路由表，是历史上最容易漏的同步点（每加一条 API 都要改两处）。
- **怎么做**：把 `lib/index.js` 里「route → handler」的映射抽成 `lib/routes.js` 的**纯函数表**
  （handler 只依赖 `{ studyDb, searchDb, dataDir, body, query }`，不依赖 `req`/`res`），
  `lib/index.js` 与 `serve-desk.mjs` 都从它取。这样加路由只改一处，`verify-desk` 自动覆盖。

### 建议 6 · 检索索引加 `subject_id` 列（KI-6 的正解）

- **为什么**：现在靠字符串前缀 `${subject_id}/` 绕开 UNIQUE，任何「按 path 反查学科」的
  新功能都得记得 `split('/')[0]`——这种隐式约定迟早被忘。
- **怎么做**：`doc` 加 `subject_id TEXT`，`path` 改回 `file_rel_path`，唯一约束改成
  `UNIQUE(subject_id, path)`。`INDEX_VERSION` +1，旧索引自动失效重建（`buildIndex` 已有版本闸门）。

### 建议 7 · 首次使用引导：`topic_weights` 为 0 时的显式提示

- **为什么**：`topic_weights = 0 行` 意味着阶段权重全是 `DEFAULT_WEIGHT = 2`，
  「加权复习 / 加权出卷」这两个卖点实际上处于未启用状态，但界面不会告诉用户。
- **怎么做**：`subjectDashboard` 增加 `weightsEmpty: true` 字段；「考纲」页与「今日」页
  在 `weightsEmpty` 时显示一条可点击的引导（→ 去录考纲），而不是静默按 2 处理。
  出卷页在蓝图里标注「本章权重来自缺省值」。

### 建议 8 · 演示数据一键装载

- **为什么**：`make-stats-demo.mjs` 造的库与真库是两套，验收时切来切去；新接手者打开真库
  看到的是全空图表，容易误判为渲染 bug。
- **怎么做**：`scripts/serve-desk.mjs` 加 `--demo` 参数，内部调 `make-stats-demo.mjs` 生成临时库；
  README 顶部加一行「想看有数据的界面：`node scripts/serve-desk.mjs --demo`」。

### 建议 9 · 修 Git 凭据链路（安全 + 稳定）

- **为什么**：内联 token 推送既会留在 shell 历史里，也会因代理抖动反复失败（三种错误模式见
  §3.1 问题 14）。**本次会话中 token 已明文出现，应立即在 GitHub 上吊销并重新签发**。
- **怎么做**：
  1. 吊销旧 token，新建 **fine-grained PAT**，只授权 `ccyk-hash/dsh-selfstudy` 的
     `Contents: Read and write`；
  2. `git config --global credential.helper manager`（Windows 用 GCM）或
     `git config --global credential.helper store`（明文但本地）；
  3. 首次推送交互式输入一次，之后不再内联；
  4. 代理不稳时改用 `ssh` remote（`git@github.com:ccyk-hash/dsh-selfstudy.git`）+ SSH key，
     绕开 schannel/TLS 这条脆弱链路。

### 建议 10 · 导出能力的两处延伸（低成本）

- **分科批量**：`export/status` 已给出 `bySubject`，可加「一键导出全部分科（每科一个文件）」
  打包成一个 ZIP（`lib/zip.js` 已具备能力），省去逐科点四次。
- **增量导出**：`export` 加 `since=<ts>`，只导出 `updated > since` 的卡。当前 916 张全量
  526 KB 尚可，但题库到 5000 张时全量导出会变成等待。

### 建议 11 · 二期按 `ROADMAP-PHASE2.md` 推进，不要夹带数据治理

- **为什么**：`ROADMAP-PHASE2.md` 已明确「一期不处理 KI 的原因：它们改的是存量数据与表结构，
  二期改的是视口，混做则回归分不清是数据问题还是布局问题」。这条判断是对的，建议保留。
- **怎么做**：二期先做 A（响应式）→ B（手势）→ C（PWA/拍照/安全区），每节单独跑
  `verify-bundle` + `verify-mobile`；数据治理（建议 1）作为**独立的第三期**，或二期结束后的
  一次性窗口，不与视口改动同分支。

---

## 5. 交接速查

```text
仓库        https://github.com/ccyk-hash/dsh-selfstudy.git
版本基准    Tag m4 → 00a9745533aafdcde2cb704ac23ecbf23d3f0565
安装        dsh plugin --profile desktop add link:<D_WORKSPACE>/dsh-selfstudy  → 重启 DSH
数据目录    D:/dsh/selfstudy/data（study.db 不可重建 / search_index.db 可重建）
指针文件    ~/.dsh/dsh-study/config.json  {"dataDir":..., "mineruPath":...}
门禁        node scripts/verify-bundle.mjs && node scripts/smoke.mjs，再逐个 verify-*.mjs
界面验收    node scripts/serve-desk.mjs --port 4199 & → node scripts/ui-probe-m43.mjs --url http://127.0.0.1:4199/selfstudy/
导出接口    GET /selfstudy/api/export?format=csv|md|apkg|tex[&subject=]
            GET /selfstudy/api/export/status
导出入口    今日页 →「数据逃生舱」（#expCsv / #expMd / #expApkg / #expTex / #expScope / #expInfo）
已知问题    docs/KNOWN-ISSUES.md（KI-1…KI-6）
环境副作用  docs/ENV-NOTES.md（ENV-001…ENV-004）
二期范围    docs/ROADMAP-PHASE2.md（A 响应式 / B 手势 / C 移动端专属 / D 二期验收）
```

---

## 6. M5.1 增补：考纲权重 v2（2026-12-12，分支 `feat/syllabus-v2`）

> 本节的版本基准是 `feat/syllabus-v2` 工作树（`main` 仍是 `66994d7`）。设计细节见
> [`SYLLABUS-V2.md`](SYLLABUS-V2.md)，此处只记「改了什么、凭什么信的」。

### 6.1 能力变化

| v1 | v2 |
| --- | --- |
| 只有「AI 读大纲给档」+「手动打星」 | 三条来源同一套 diff：确定性挖掘（`lib/syllabus-miner.js`）、AI Map-Reduce（`extractTopicWeights`）、离线起草（`draftWeightsFromOutline`） |
| 写库即生效，无预览 | **草稿先行**：先 `dryRun` 出 diff，用户在弹窗里逐条勾选，`apply-diff` 才落库 |
| 手动档位会被下次提取覆盖 | `locked` 列 + `allowOverrideManual` 显式开关 |
| 证据不可见 | `evidence_json` / `exam_score` / 行内徽章 / 理由 / 题型胶囊 |
| 出卷不感知真题 | `chapterSnapshot` 聚合 `exam_score`，蓝图出 `examHints`，同权重时以真题破平（`weight × mistakeFactor` 主公式未改） |

### 6.2 顺手修掉的静默降级

`openSearchDb()` 返回 `{db,path,rebuilt}` 包装壳，`lib/ai.js` 两处把它当 `DatabaseSync` 用，
于是真实库上检索**永远**抛 `searchDb.exec is not a function` 并被静默降级成 `title_fallback`：

- 修前真库 652 条草案 `examHits > 0` 命中 **0**；修后同一库 **18**，档位分布 `{1:218, 2:424, 3:10}`。
- `mineUnitSignals` 同时补回被丢掉的 `examHits` Map 与 `resourceIds`（否则 `reduceAndCalibrate`
  的跨章校准恒为空）。

教训：**降级必须留痕**（`meta.exam.degraded + reason`，前端标 `title_f`），否则一个类型错误能让
「真题优先」这个卖点静默失效到没人发现。

### 6.3 验收基线

```text
verify-syllabus-miner  44   纯函数规则（含 --real 真库抽检）
verify-syllabus-e2e    40   合成语料 72 unit / 4.5 万字，挖掘→提取→锁→落库→phase/course/exam，进 CI
verify-routes          16   真 HTTP 打 serve-desk
verify-ai              76   （原 44，新增 32 条权重/证据/锁/diff 断言）
verify-exam            54   （原 48，新增 6 条 examHints / 题型聚合断言）
verify-phase 27 / verify-course 51 / verify-search 62 / verify-desk 36 / smoke 32 / verify-bundle 6
ui-probe-s32                1280×800 与 390×844 双视口零横向溢出、零控制台报错
```

### 6.4 新增/改动文件

```text
新增  lib/syllabus-miner.js
新增  scripts/verify-syllabus-miner.mjs
新增  scripts/verify-syllabus-e2e.mjs      （已加入 .github/workflows/gate.yml）
新增  scripts/verify-routes.mjs
新增  scripts/ui-probe-s32.mjs
新增  docs/SYLLABUS-V2.md
改动  lib/db.js（v17 三列 + ensureTopicWeightColumns）
改动  lib/ai.js（挖矿接入、Map-Reduce、diff、锁、包装壳修复）
改动  lib/routes.js（ai/weights* 七条 + syllabus/sources，GET/POST 双方法注释）
改动  lib/exam.js（章节证据聚合 + examHints）
改动  lib/index.js / scripts/serve-desk.mjs（路由上下文 withVault/aiScope）
改动  web/js/panels/syllabus.js + web/js/app.js + web/styles.css（考纲工作台）
改动  scripts/verify-ai.mjs / verify-exam.mjs
```

### 6.5 仍然未决

`chapterKey` 只取单元标题（真实课件单元「1、概念」抽不出「第N章」）。样卷侧已能通过检索/标题兜底对上章，
是否再加 `resource.title` / `vault_rel_dir` 兜底等用户拍板。
