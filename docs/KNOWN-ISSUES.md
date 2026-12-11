# 已知问题与待统一处理项

> 记录时间：2026-12-10 · 当前分支 `feat/m3`
> 原则：**不在阶段开发中途改动存量数据**。凡是涉及历史库 `data/study.db`
> 里既有行的清洗、重算、重抽取，一律登记在此，等整体结构（M3/M4）收口后
> 一次性处理，避免每个阶段都动一次主键、把 `review_log` / `mistakes` 的
> 引用打散一次。

---

## KI-1｜卡片答案被上游正则截断（存量数据，2 行受影响）

**现象**

`biochem` 学科下 `蛋白质氨基酸 是什么？` 一题的答案在句中截断：

```
参与蛋白质组成的氨基酸包括 20 种常见的氨基酸和若干种不常见的氨基酸统
```

正确原文应为「……和若干种不常见的氨基酸**统称为蛋白质氨基酸**。」，
即 `统` 之后的「称为蛋白质氨基酸」整段丢失。

**影响面**

| 范围 | 数量 |
|---|---|
| `data/study.db` · `biochem` 卡片 | 56 张，其中 2 张命中（同一条内容被两个 `src` 各存一份） |
| 全库 `cards`（含 physics_up 等） | 916 张，尾部无终止标点的 435 张，抽样绝大多数是正常短答 |
| 受影响的界面 | 出卷答案页、复习卡背面、错题解析引用 —— 均显示断句答案 |

**根因**

不在本仓库。来自 M1 迁移前的遗留抽取脚本
`D:/workbuddy/sutdy/tools/study/study.py:218`：

```python
DEF_REV_RE = re.compile(
    r"([^。；：]{12,140}?)\s*(?:称为|叫做|即为|又称|亦称)\s*"
    r"([\u4e00-\u9fffA-Za-z0-9\-]{2,12})\s*[。；]")
```

反向句式「解释在前、术语在后」的捕获组 `([^。；：]{12,140}?)` 用非贪婪匹配，
`\s*` 不吞中文字符。原句「……氨基酸**统**称为蛋白质氨基酸」里 `统` 与
`称为` 之间没有空白，于是 `统` 被留在 body 末尾、`称为` 起头被当作分隔符
吃掉，术语 `蛋白质氨基酸` 正常提出，但 body 少了「称为」二字。

**两条候选修法（待定）**

- **A · 定向清洗（推荐，改动小）**
  在本仓库加一次性脚本，把 body 尾部悬挂的助词/动词（`统`/`称`/`叫`/`即`）
  回退到术语侧。只改这两行，主键不变，`review_log` / `mistakes` 引用不受影响。
- **B · 修 legacy 正则后重抽取（改动大）**
  修 `study.py` 的 `DEF_REV_RE`（例如把 `\s*` 换成 `\s*(?:统)?\s*` 或改用
  零宽断言），重跑 `cmd_cards`。**代价**：卡片 id 由
  `f'{src}#{hash(front, back) & 0xFFFFFFFF:08x}'` 生成，body 一变全库 916 张
  卡的主键全部重算，需要连带迁移 `review_log`、`mistakes`、`study_exams`
  的题目引用。

**触发时机**：M3 / M4 全部落地、结构稳定后，统一做一次数据治理。

> **治理状态（2026-12-11，`chore/data-reconcile`）**：✅ **已治理（方案 A）**。由 `scripts/reconcile-data.mjs --apply` 在单事务内修复上述 2 行（主键不变，提前自动备份至 `backups/study-pre-reconcile-20261211-183344.db`）。

---

## KI-2｜`.` 章（未分章卡片）的考纲权重缺省语义

M3.3 修过一个衍生问题：`fact` 与 `term` 两类卡共 30 张的 `chap` 全是 `.`
（无 `resource_units` 归属），导致 `chapterSnapshot` 给的权重恒为 0、整卷
退化成单一题型。当时的修法是「无 unit 但有卡片的章按权重 2 参与命题」。

这属于**兜底而非正解**。正解是在数据治理时把这 30 张卡按 `src` 回填到真实
章名（`src` 里已带 `第X章_xxx` 目录名，可无损推导）。同样留到统一处理。

> **治理状态（2026-12-11，`chore/data-reconcile`）**：🟡 **部分治理**。实测全库 `chap='.'` 共 **507** 行（并非仅 `biochem` 的 30 行）。已安全回填 **1** 行单章来源（`马克思主义基本原理/05_第五章_资本主义的发展及其趋势.html#04e0ce7d` → `第五章_资本主义的发展及其趋势`）；其余 **506** 行为多章合集/总纲文件（如 `期中必背重点清单_四科.html`、`马克思主义基本原理_背诵自检提纲.html`），保持原样不做猜测。

---

## KI-3｜`resources` 与 `resource_units` 的路径列不一致

`resources` 表没有 `file_rel_path` 列，只有 `vault_rel_dir` + `source_path`；
`resource_units` 才有 `file_rel_path`。M3.3 已改为运行时拼路径
（`lib/exam.js` 的 `resourceAbsPath()`）绕过，但表结构本身仍未归一。
若 M4 的全文检索要按 unit 建索引，建议届时统一成「两表都存 `file_rel_path`」。

> **治理状态（2026-12-11，`chore/data-reconcile`）**：✅ **已治理**。已为 `resources` 表新增 `file_rel_path TEXT` 列并回填 **244 / 244** 行。

---

## KI-4｜`cards.audit` 全库 916 张都是 `pending`，复习流从未启动

**现象**

`statsOverview` 与 `subjectDashboard` 读出来：9 个学科、916 张卡、
`approved = 0`、`due = 0`、`mastered = 0`。所有统计图必然全空。

**这不是 bug，是数据状态**

审核闸门（`review_queue` 只返回 `audit='ok'`）按设计工作：一张都没审，
就一张都不该进复习队列。统计页给出的结论是「6 个学科的卡片全部卡在待审」，
与库内状态一致——**图表全空是诚实的结果，不是渲染失败**。

**为什么登记在这里**

M4.1 的验收要求「与 SQLite 聚合一致」，全空的库无法证明「有数据时画得对」。
因此新增 `scripts/make-stats-demo.mjs` 造演示库来验收渲染，真库保持原样。
若后续要让统计页在真实使用中有内容，需要人真正走一遍审核（916 张），
属于**人工流程**，不是代码能代劳的。

**附带影响**：`verify-stats.mjs` 用的是自建临时库，不依赖 `data/study.db`
的审核进度，因此这条不影响门禁。

---

## KI-5｜统计口径与「今日」页的到期数需长期保持同源

M4.1 把到期数算成「`phasePolicy` 过滤后的到期卡」，与「今日」页角标同源。
两处若有一处偷懒用裸 SQL（`audit='ok' AND due<=now`），冲刺阶段就会出现
「统计页写 40、点进复习队列只有 3 张」的错觉。

`verify-stats.mjs` 的 ③ 组专门守这条：`bio(final)` 到期必须是 2（排除
`weight=0` 的 1 张），切回 `normal` 必须是 3。后续任何改动若绕过
`phasePolicy`，这组会红。

---

## KI-6｜`search_index.db` 的 `doc.path` 是 UNIQUE，但原始 `file_rel_path` 不唯一

**现象**

`data/search_index.db` 的 `doc` 表由 legacy 建，`path TEXT UNIQUE`。而
`resource_units.file_rel_path` 是**相对学科目录**的路径，同一个文件名在多个学科下
真实存在：

```
biochem/notes/期中必背重点清单_四科.html
marx/notes/期中必背重点清单_四科.html
organic/notes/期中必背重点清单_四科.html
physics_up/notes/期中必背重点清单_四科.html
```

M4.2 若照 legacy 直接写 `file_rel_path`，第二篇起全部撞 UNIQUE，索引只留一篇
却标 `docs=194`——检索结果静默缺 3/4。

**M4.2 的处理（已落地，不是遗留 bug）**

`lib/search.js` 的 `buildIndex()` 一律写成 `${subject_id}/${file_rel_path}`，
`verify-search.mjs` 的 ③ 组用两学科同名文件守这条。这是**绕开**而不是**修表**：
`doc` 表结构仍与 legacy 一致（不能改，M1 迁移验收要求形状不变）。

**为什么仍登记**

表语义与数据语义不一致这件事本身没解决。若后续要按 `path` 反查学科
（例如「打开这篇的原文」），必须记得先 split 掉第一段。彻底归一需要改
`doc` 表加 `subject_id` 列，属于结构变更，等统一治理。

> **治理状态（2026-12-11，`chore/data-reconcile`）**：ℹ️ **核查更新**。实测 `data/search_index.db` 的 `doc` 表**已包含 `subject_id TEXT` 列**，当前为空库（`doc=0`）。`path TEXT UNIQUE` 约束暂保持兼容不变，若后续改为 `UNIQUE(subject_id, path)` 需同步更新 `lib/search.js` 并提升 `INDEX_VERSION`。

---
