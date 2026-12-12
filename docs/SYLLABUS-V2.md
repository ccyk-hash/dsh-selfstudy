# 考纲权重 v2（M5.1）设计说明

> 适用范围：`lib/syllabus-miner.js`、`lib/ai.js` 的权重段、`lib/routes.js` 的 `ai/weights*` 与
> `syllabus/sources`、`web/js/panels/syllabus.js` + `web/js/app.js` 的考纲页。
> 目标是让「考纲权重」从「AI 读课件大纲随口给档」变成**可解释、可审阅、可回滚**的证据链。

## 1. 为什么重做

v1 的三处硬伤：

1. **证据不可见**：AI 给一档，用户不知道为什么；错的时候只能整表重来。
2. **无保护**：手动调过的档位会被下一次提取覆盖。
3. **离线空转**：宿主没挂 LLM 时页面只有「手动加知识点」，等于把手动打星当唯一出路。

v2 的取舍：**先把能确定性算出来的算出来**（负线索、真题命中、课件篇幅），**再让 AI 只做它擅长的**
（读整份大纲做归纳），两者产出同一个 `diff` 结构，走同一个审阅弹窗。

## 2. 数据模型（`topic_weights` v17）

老列不变（`subject_id / phase / topic / weight / source_type / chapter / unit_id / reason / created_at / updated_at`），
v17 新增三列，全部由 `lib/db.js` 的 `ensureTopicWeightColumns()` 幂等 `ALTER` 补齐：

| 列 | 类型 | 语义 |
|---|---|---|
| `evidence_json` | `TEXT NOT NULL DEFAULT '{}'` | 证据包：`{cues[], skipCues[], examHits, questionTypes[], unitCount, docRole, engine, reason}`，写入前统一 `truncate(…, 96)` 截断，`JSON.parse` 失败一律退化成 `{}` |
| `exam_score` | `INTEGER NOT NULL DEFAULT 0` | 样卷命中数，出卷侧据此破平与出 `examHints` |
| `locked` | `INTEGER NOT NULL DEFAULT 0` | 手动锁。`extractTopicWeights` / `draftWeightsFromOutline` 的 `apply` 阶段对 `locked=1` 的行一律 `keptManual` 跳过，除非调用方显式 `allowOverrideManual: true` |

`source_type` 仍是 `CHECK(source_type IN ('ppt_extracted','manual'))` —— 离线起草写 `manual`（它是规则产物、不是课件提取），
AI 提取写 `ppt_extracted`；`applyWeightDiff` 允许调用方用 `sourceType` 覆盖。

## 3. 挖掘决策树（`mineUnitSignals`）

对每个单元产出一条 `bundle`：

```text
weight = clamp(1
             + cues.bump      // 正线索词命中：±1（每类只记一次）
             + ceil(examHits/3) // 样卷命中：每 3 次 +1，最多 +2
             + unitCountBump  // 该资源单元数 ≥ 60 → +1（整本教材）
             , 0, 3)
若 skipCues 非空 → weight = 0（「本章不考」「跳过」「略」优先级最高，直接否决）
```

- **正线索**：`重点 / 考点 / 必考 / 常考 / 高频 / 掌握 / 理解 / 熟练`（`POSITIVE_CUE_RE`）。
- **负线索**：`不考 / 不用看 / 跳过 / 略 / 自学了解`（`SKIP_CUE_RE`）—— 先看负再看正，
  因为中文课件里「本章不考」常与「重点」同句出现。
- **`chapterKey`**：`chapterOf(unit.title)` 同源规则（`第N章_主题` → `第N章_主题`；抽不到 → `misc`），
  与 `lib/exam.js` 的章节口径**必须一致**，否则蓝图会多出只有错题的「影子章」。
- **真题命中**：把该章所有样卷切片交给 `lib/search.js` 的 BM25 检索，命中数即 `examHits`；
  题型配比从样卷正文的 `【简答题】`/`【计算题】` 标记里抽，落进 `evidence_json.questionTypes`。

### 3.1 检索降级链（重要）

```text
searchDb 可用 → engine = 'search'          （真命中文档 id，跨学科不串味）
searchDb 缺失 → engine = 'title_fallback'  （只按 resource.title 里的「第N章」比对，命中数按 1 计）
```

降级时 `meta.exam` 一定写明 `{degraded: true, reason}`，前端在徽章上标 `title_f`，
**不静默**——线上曾因包装壳 bug 永久降级而无人发现（见 §7）。

## 4. 路由契约

| 方法 | 路由 | 入参 | 出参要点 |
|---|---|---|---|
| `GET` | `ai/status` | — | `{ok, available, reason}`，`available=false` 时前端提示「AI 不可用，可用离线起草」 |
| `GET` | `ai/weights` | `subjectId`, `phase` | `{weights:[{id,topic,weight,sourceType,chapter,unitId,reason,evidence,examScore,locked}]}`（`weights` 按 `weight DESC, exam_score DESC` 排） |
| `POST` | `ai/weights` | `{subjectId, phase, topic, weight, chapter?, unitId?, reason?}` | 手动写入/更新单条，写 `source_type='manual'`、`locked=1` |
| `POST` | `ai/weights/delete` | `{id}` | 删单条 |
| `POST` | `ai/weights/draft` | `{subjectId, phase, dataDir?, dryRun?}` | 离线起草：`dryRun=true` 只回 `diff`；`apply` 回 `{written, skipped, diff}` |
| `POST` | `ai/weights/extract` | `{subjectId, phase, resourceIds?, hint?, dryRun?, allowOverrideManual?}` | AI 提取（Map-Reduce）：`{mode, batchesTotal, batchesRun, diff, written}` |
| `POST` | `ai/weights/apply-diff` | `{subjectId, phase, rows[], allowOverrideManual?, sourceType?}` | 应用审阅后的 diff：`{written, keptManual, skipped}` |
| `POST` | `ai/weights/lock` | `{id, locked}` | 开关手动锁 |
| `GET` | `syllabus/sources` | `subjectId`, `phase` | `{sources:[{id,title,docRole,unitCount,chars,badges[]}], coverage:{phase, unitTotal, covered, ratio, missing[{unitId,title}], missingTotal}}` |

`ai/weights` 是 **GET/POST 双方法**，所以不能列进 `POST_ONLY_ROUTES`（列了 GET 会被 405），
这条写进 `lib/routes.js` 的注释里防回归。

## 5. 前端交互（考纲页）

1. **上段 = 提取设置**（可折叠）：资料勾选（默认勾 `exam_sample` / `slides` / 显式考纲笔记，
   `textbook` 整本默认不勾 —— 太长，交导师分批读）、字数与徽章、「补充提示」文本框。
2. **中段 = 覆盖率**：`已锚定 N/M 个单元（P%）` + 进度条 + 「未覆盖 K 个」展开列表
   （每条一个「补 2 档」，走 `POST ai/weights` 并带上 `unitId` 锚定，覆盖率立刻涨）。
3. **下段 = 知识点表**：证据徽章（`真题`/`显式考纲`）、预测题型胶囊、`🔒/🔓`、`0–3` 星级、
   `理由` 折叠、`查看原文`（跳资料页并定位到该单元）。
4. **Diff 弹窗**：`原 → 新`、`新增/升档/降档/已锁定保持/建议跳过` 徽章、理由行、逐条勾选、
   `允许覆盖「手动」锁定的知识点` 开关、`确认应用（N 项）`。
5. 规则：**任何写库都必须先 dryRun 出 diff**，用户点确认才落库；弹窗与会话状态无关，关掉即丢弃。

## 6. 测试分层

| 层 | 脚本 | 覆盖 |
|---|---|---|
| 单元（纯函数） | `scripts/verify-syllabus-miner.mjs`（44 项） | 正/负线索、档位夹取、章节键、真题命中、降级、`--real` 真库抽检 |
| 路由（真 HTTP） | `scripts/verify-routes.mjs`（16 项） | `serve-desk` 上打全部 `ai/weights*` + `syllabus/sources`，校验方法闸门、`locked` 保护、覆盖率计算 |
| 端到端（合成语料） | `scripts/verify-syllabus-e2e.mjs`（40 项，**进 CI**） | 72 unit / 4.5 万字符合成语料：建索引 → 挖掘 → AI 提取（假 llm）→ 锁 → 落库 → `phase`/`course`/`exam` 三联验证 |
| 界面 | `scripts/ui-probe-s32.mjs` | 1280×800 与 390×844 零横向溢出、弹窗/锁/原文跳转/覆盖率补录，零控制台报错 |
| 回归 | `verify-ai` 76 / `verify-exam` 54 / `verify-phase` 27 / `verify-course` 51 | 老断言一条未改 |

端到端脚本的三条硬约束（写新用例时照抄）：

1. **语料必须现造**：`mkdtemp` + 模板函数生成 Markdown，不复制真实 `vault`（CI 无 `D:\dsh\selfstudy\data`，
   且个人数据不出版）。
2. **顺序不能反**：先 `buildIndex(force=true)` 再起草；否则挖矿降级成 `title_fallback`，真题命中全丢。
3. **断言写在同一脚本**：`verify-phase/course/exam` 是模块单测，跨模块的契约断裂只有共享同一个临时库的 e2e 能测出来。

## 7. 修复记录：检索静默降级

- **症状**：真库 652 条草案里 `examHits > 0` 恒为 0，真题徽章与档位倾斜等于不存在。
- **误判**：先怀疑 `chapterKey` 只认单元标题。**不是**。
- **真因**：`lib/db.js` 的 `openSearchDb()` 返回 `{db, path, rebuilt}` 包装壳，`lib/ai.js` 两处把它直接当
  `DatabaseSync` 传给挖矿器 → 每次 `exec` 都抛 `searchDb.exec is not a function` → 挖矿静默降级为
  `title_fallback`。全仓其他调用点都写成 `.db`，只有这两处漏了。
- **附带**：`mineUnitSignals` 原来 `return { bundles, meta }`，`ai.js` 读的 `examHits`/`resourceIds`
  永远 `undefined`，`reduceAndCalibrate` 的跨章平局校准一直是空 Map。
- **修复**：两处改 `opened.db`，并在 `mineUnitSignals` 的 `return` 前补 `examHits` Map 与 `resourceIds` 数组。
- **复测**：同库 `examHits > 0` 从 0 → 18；`weight` 分布 `{1:218, 2:424, 3:10}`。

## 8. 章归属兜底（2026-12-12 追加）

`chapterKey` 原先**只取单元标题**：教材单元标题自带「第N章」，课件单元名却是「1、概念」，
于是课件 bundle 全部落到 `misc`，跨章校准与真题归档都失效。

现改为五级兜底（`lib/syllabus-miner.js: resolveChapterKey`）：

```
unit.title → unit.file_rel_path（文件名 + 直接父目录，由内向外逆序分段）
           → resource.title → resource.vault_rel_dir（末两级目录，由内向外）
           → 'misc'
```

口径要点：

- **逆序分段**：路径按 `/` 切段后从最内层往外匹配，命中即停，避免 `第1部分_总论` / `2025_` 这类前缀串章。
- **兜底层禁用裸数字**：只认 `第N章` / `Chapter N` / `Ch.N` / `绪论` / `附录`。
  同时把 `extractChapterKey` 的裸数字分支收紧为「数字后必须跟空格/下划线/连字符/冒号或行尾，
  且 0 ≤ n ≤ 40」——`1、概念` 是节序号（顿号），不再被误判成第 1 章。
- **单元优先、资源兜底**：同一份资源的不同单元允许分属不同章（整本教材不能压成一章）。
- **可追溯**：bundle 带 `chapterSource ∈ {unit_title, unit_path, resource_title, resource_dir, fallback}`，
  一路透传进 `topic_weights.evidence_json`，UI 的「理由」里会显示章来源。
- **misc 分桶隔离**：`packEvidenceBatches` / `reduceAndCalibrate` 对 `misc` 用 `misc:${resourceId}`
  复合键分组，避免不同资料的无章单元被合并校准。

实测（`node scripts/verify-syllabus-miner.mjs --real`）：

| 学科 | slides 单元 | 非 `misc` | 主要来源 |
|---|---|---|---|
| 生物化学 | 643 | 83（12.9%，改前 11） | `resource_title` 72（`绪论课件 → ch00`） |
| 资源数最多的学科 | 453 | 189（41.7%） | `unit_title` + `resource_title` |

> 覆盖率的天花板在**数据**不在代码：真实课件标题是「糖类课件」「酶课件」，
> 资源路径是 `slides/糖类课件`，unit 路径 `slides/糖类课件/chapters/0002_1._手性…md`——
> 全链路没有任何「第N章」标记，任何自动分章都只能靠语义猜测。
> 因此 `--real` 的断言用真实可达的阈值（`slidesOk ≥ 60 且 ratio ≥ 0.1`），
> 而不是理想中的 80%。

## 9. 资料章归属：`chapter_hint` + 自动匹配（2026-12-12）

§8 的五级兜底解决不了「课件标题里根本没有章号」的那部分资料。这一节是它的补口。

**数据层**：`resources` 两个新列（沿用 `ensureStudyColumns` 的 ALTER 惯例，零表重建）

| 列 | 取值 | 说明 |
|---|---|---|
| `chapter_hint` | `''` / `chNN` / `appendix` / `multi` | `multi` = 跨章综合资料（如多章样卷），**不参与**资源级归章 |
| `chapter_hint_source` | `''` / `manual` / `auto` | 铁律：`manual` 永不被 `auto` 覆盖 |

**识别顺序升级为六级**：

```
unit.title → unit.file_rel_path → resource.chapter_hint
           → resource.title → resource.vault_rel_dir → 'misc'
```

`chapter_hint` 排在 `resource.title` 之前：单元自身带章最高优（整书切片里的一章），
单元不带章时才采信用户/自动给的资料级章，最后才是模糊猜测。

**自动匹配**（`suggestResourceChapterHints`，纯本地、离线可用）：

1. 用同科带显式章名的单元标题建「标准章名」表（教材 > 笔记 > 课件）；
2. 把候选资料标题剥掉角色噪声词（`课件|讲义|PPT|复习|第X部分|全N章`…）；
3. 与标准章名做**双向包含**匹配，**唯一命中**才写 `auto`；多义/无匹配一律留空（宁可空也不猜）；
4. 标题本身已带章的资料跳过——它在 `resource_title` 一级就能解析，写 hint 反而会钉死；
5. `manual` 行直接跳过。

实测（真库只读副本，写入后重跑挖掘）：

| 学科 | 自动写入 | slides 非 misc（前 → 后） |
|---|---|---|
| 生物化学 | 1（脂质课件→ch10） | 83/643（12.9%）→ **177/643（27.5%）** |
| 有机化学 | 4（二烯烃/卤代烃/烷烃/立体化学） | 189/453（41.7%）→ **337/453（74.4%）** |

**接口与 UI**

- `POST api/resources/chapter-hint` `{ resourceId, chapterHint }` —— 人工真源，未知资料 404；
- `POST api/syllabus/suggest-chapters` `{ subjectId, dryRun? }` —— 建议（`dryRun` 不落库）；
- 资料页：单元面板头部「章归属」下拉（未指定 / 绪论 / 第1–30章 / 附录 / 跨章综合），
  金库头部「自动匹配章」按钮（先 `dryRun` 预览再确认写入）。

**出卷侧接通（Q3）**：`lib/exam.js` 的 `chapterSnapshot` 改走 `resolveChapterKey`，
章名由 `buildChapterLabelMap()` 从同科带章单元标题生成（教材优先，保留原后缀，
所以「第9章_糖类」这类既有章名 100% 不变）；`chapterOf()` 签名与行为保持原样，
`misc` 单元仍回退 `chapterOf()`。效果：课件配好章后会并入教材章桶参与配额，
考纲 → 出卷的最后一公里接通了。

## 10. 未决

- 自动匹配只做「标题双向包含」，不做语义跳跃（`手性 → 立体化学` 这类要 LLM）。
  当前刻意保持离线一致：宁可留给用户点一下，也不引入不可复现的猜测。
- `evidence_json.questionTypes` 只从样卷正文标记抽；纯文字样卷退化为空数组而不是猜。
