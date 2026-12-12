# dsh-selfstudy

DeepSeek Harness（DSH）自学插件：分科金库、FSRS-5 复习流、错题本与考前出卷。

数据全部落在 D 盘独立工作区（`DATA_DIR`），C 盘仅保存一个 < 1 KB 的指针文件
`~/.dsh/dsh-study/config.json`。

## 状态

- **阶段 0 已完成**（Tag `stage-0`）：DSH 合规双半空壳、同源栅栏、离线渲染包。
- **M1 已完成**（Tag `m1`）：D 盘金库底座、FSRS-5 复刻门禁、审核复习流。
- **M2.1 已完成**：四类资料导入器（`textbook`/`slides`/`notes`/`exam_sample`）、
  本地 MinerU `50 页切片` CLI + `middle_json` 三段胶水、版本治理（`canonical`
  覆盖降级 / `supplement` 并存）、`file_hash` 防重与断链指针按哈希自愈。
- **M2.2 已完成**：宿主 LLM 结构化代理（`ctx.get('llm')`，不 import `dsh-llm`）、
  `/selfstudy/api/ai/stream` SSE 转发、化学输出约定（`\ce{}` / ` ```smiles ` / `$..$`）、
  考纲权重表（AI 从课件大纲提取 + 手动 0–3 打星 + 离线起草降级）。
  无模型时 AI 相关一律返回 `{ ok:false, reason }`，手动路径完全可用。
- **M2.3 已完成**：左栏自学路线树（权重星级着色，`weight=0` 标「跳过」、
  `weight=3` 标「深挖」，`archived` 默认隐藏）、右栏「原文 / AI 自学」切换、
  按 `study_phase` 权重动态自学（`0` 跳过、`3` 深挖出 6–8 张卡、`1` 速览出 1–2 张）、
  `???` 断点追讲、费曼 `0–5` 级检验（无模型退化为自评）、离线手动出卡通道。
  无模型时讲义退回纯文本摘录（HTML 单元先剥标签再裁切），离线阅读与手动出卡 100% 可用。
- **M3.1 已完成**：阶段横幅与权重联动（期中/期末切换提示保持率目标）、
  每日备份面板（同日幂等、只留最近 N 份）、题库双向写（新建/编辑/删除，
  编辑时可选「退回待审」）、`Ctrl+V` 剪贴板贴图落盘并插入 Markdown 引用。
- **M3.2 已完成**：分科错题本。四档错因（`知识缺口`/`记忆错误`/`计算失误`/`审题失误`）
  与库内 `CHECK` 约束逐字对齐；同章满 3 题给出「该回头看了」的提醒，且提醒
  **按全科统计、不被列表筛选吃掉**；`ai_note` 是缓存不是日志（模型不可用时返回
  `AI_UNAVAILABLE` 且绝不写空串，改题干才作废旧解析，只改错因保留）；
  一键转卡进 `pending` 并幂等复用，删错题不连带删卡。
  离线时解析退回「手写解析」通道，错题本在无模型下 100% 可用。
- **M3.3 已完成**：按 `考纲权重 × (1 + 错题系数)` 预填出卷蓝图（每章给权重、
  错题数、可考库存与配题数），支持挂 `exam_sample` 样卷读题型配比、无样卷走
  `名词解释 0.3 / 简答 0.45 / 计算 0.25` 的默认配比；未分章的 `.` 章若仍有卡片
  也按权重 2 参与命题（否则整卷退化成单一题型）。配题按题型分桶配额，库存不足
  时按到期顺序从本章其余卡补齐，**宁可比例失真也不掉题量**。出卷后独立窗口
  `/selfstudy/exam/<id>/print` 加载 KaTeX `mhchem` 与 `SmilesDrawer`，A4 分页、
  打印媒体下隐藏工具条、`.q` 断页保护；预留 `.tex` / `.md` 导出；答案页每题
  一个「记入错题」按钮，一键回流 `mistakes`。
- **M4.1 已完成**：跨科总览与单科独立评估仪表盘。`lib/stats.js` 只出数字不出图，
  四张图（复习趋势折线+面积、审核构成环形、掌握度五桶柱、学科对比/章节错题横条）
  全部由前端纯 SVG 绘制，零第三方图表库——离线宿主里少一个 CDN 就少一个白屏理由。
  口径四条：掌握阈值沿用 `MASTERY_S_DAYS=21`；掌握率分母是**已通过**卡（待审卡不稀释）；
  趋势只数 `undone=0`；到期数走 `phasePolicy`+`inScope`，与「今日」页角标同源。
  结论（verdict）是规则拼的、不依赖 LLM，且 `headline` 由**触发原因**决定而非按 level 反查。
- **M4.2 已完成**：可重建的 `search_index.db` 全文检索。`lib/search.js` 在 Host 侧
  复刻 bigram + BM25（`k1=1.2, b=0.6`），只遍历 `canonical/supplement` 切片建索引，
  废稿（`archived`）不入库、也不留 `post` 孤儿行。中文按滑窗 bigram 切（单字保留单字），
  拉丁/数字走整词 + bigram，`normalize()` 先 NFKD 去变音符再小写，所以 `Café` 与
  `cafe` 同词。增量重建按 `mtime + chars` 指纹跳过未改文件，`force` 全量清空重来；
  文件读不到只计入 `missing` 而**保留**旧 doc，不因一次 IO 抖动销毁索引。
  `doc.path` 是 legacy 定的 UNIQUE，而 `file_rel_path` 相对学科目录、同名文件跨科真实存在，
  故一律写成 `${subject_id}/${file_rel_path}`（见 `docs/KNOWN-ISSUES.md` KI-6）。
  索引缺库或版本过期时 `runSearch` 自动退化到 LIKE 并给出 notice，检索永远有结果面。
  真库 194 篇 / 141,501 词元 / 614,732 条倒排，全量建 7.0–9.8 s、增量 194 篇全 skip 约 0.25 s、
  单查询 2–21 ms（验收线 50 ms）。前端新增「检索」页：命中按 BM25 分数降序，
  词元 `<mark>` 高亮，可按「全部学科 / 当前学科」收窄，一键重建索引，
  点资料命中直接进阅读器、点卡片命中带词跳题库。
- **M4.3 已完成（PC 端）**：数据逃生舱。`lib/export.js` 把整库导出成四种通用格式，
  全部**纯 Host 侧**生成、与视口无关：`CSV`（UTF-8 BOM 让 Excel 不乱码，`\r\n` 行尾，
  仅含 `,`/`"`/换行时加引号且 `"` 双写）、`Markdown`（每科一节、每卡 `### 正面` +
  元信息行 + 背面原文）、`APKG`（手搓 Anki schema 11 的 `collection.anki2`，
  学科 → 牌组 `1000000+i`，字段「正面 / 背面」，`latexPre` 开 MathJax，
  note/card id 用 `nowMs+序号` 保证同毫秒不撞主键）、`.tex`（`ctexart` + `amsmath` +
  `mhchem`，转义复用 `exam.js` 的 `escapeTexKeepMath`——只转文本段，`$..$` 原样）。
  `lib/zip.js` 是零依赖 ZIP 编解码（UTF-8 名置 flag `0x0800`、CRC32 校验、
  <64 字节强制 store 否则试 deflate 压不小就 store）；APKG 走临时目录落
  `collection.anki2` 再打包，因为 `node:sqlite` 的 `DatabaseSync` 没有 `serialize`。
  前端「今日」页新增四个导出按钮 + 学科范围下拉，概况行显示分科可导出数。
  真库实测：916 张卡 → CSV 514KB（917 行）/ MD 318KB（916 节）/ TEX 334KB /
  APKG 210KB（notes = cards = 916，无丢卡），`verify-export` 89 项全绿。
  两处**静默丢内容**的缺陷已修：①` ```smiles ` 结构式围栏在 `.tex` 里转
  `verbatim`、在 APKG 里转 `<pre class="smiles">`（否则反引号与 SMILES 字面量原样
  漏进 LaTeX，`xelatex` 直接编不过）；②`.tex` 补 `\setmainfont{DejaVu Sans}`
  （`ctexart` 默认 lmroman 缺 `α β ₂ ⇌ ① ✓` 等 48 类字形，TeX 只警告不报错，
  PDF 照生成但化学式全是空白——验收里用 `xelatex` 真编译 + 查 `Missing character`
  兜住）。
  **移动端响应式与触控手势整体推迟到二期**，清单见
  [`docs/ROADMAP-PHASE2.md`](docs/ROADMAP-PHASE2.md)。
- **M5.1 已完成（考纲升级 v2）**：把「考纲权重」从 AI 大纲提取扩成**证据挖掘 + 可审阅工作台 + 三模块联动**，
  详见 [`docs/SYLLABUS-V2.md`](docs/SYLLABUS-V2.md)。
  新增 `lib/syllabus-miner.js`：按 `weight(base 1 · cues ±1 · examHits +1 ⌈/3⌉ · unitCount +1)` 确定性地
  把每份资料挖成 `{weight,signals,evidence,chapterKey}`，`chapterKey` 走 `chapterOf()` 同源规则，
  负线索（「本章不考」「跳过」「略」）优先于正线索；挖矿优先用真检索（`searchDb`）给**样卷命中数**，
  检索不可用时降级 `title_fallback` 并在 `meta.exam` 里写明 `degraded/reason`，绝不静默。
  `topic_weights` 加 `v17` 三列：`evidence_json`（命中词元/题型/工具理由，`maxlen 96` 截断）、
  `exam_score`（真题命中数）、`locked`（手动锁；提取与起草都不覆盖，除非显式 `allowOverrideManual`）。
  前端「考纲」页重做：提取设置可折叠面板（资料勾选 / 字数与徽章 / 补充提示）、覆盖率条 +
  「未覆盖 N 个」+ 逐条/一键「补 2 档」、`Diff` 审阅弹窗（原→新、新增/升档/降档/已锁定保持/建议跳过、
  理由、逐条勾选、覆盖锁定开关）、行内证据徽章 + 预测题型 + 锁 + 星级 + 理由 + 「查看原文」。
  **草稿先行**：AI 提取与离线起草都先 `dryRun` 出 diff、用户确认后才 `applyWeightDiff` 落库。
  出卷侧联动：`chapterSnapshot()` 聚合 `exam_score/题型` 出 `examHints`，蓝图章节排序在权重相同时以
  `exam_score` 破平，`weight × mistakeFactor` 老公式**一字未改**。
  验收：`verify-syllabus-miner` 44 项、`verify-syllabus-e2e` 40 项（合成语料 72 unit / 4.5 万字全链路，
  已进 CI）、`verify-routes` 16 项（真 HTTP）、`verify-ai` 76 / `verify-exam` 54 / `verify-phase` 27 /
  `verify-course` 51 全绿；`ui-probe-s32` 在 1280×800 与 390×844 双视口零横向溢出、零控制台报错。
  **修复一个静默降级缺陷**：`openSearchDb()` 返回 `{db,path}` 包装壳，`ai.js` 两处直接当 `DatabaseSync`
  用，导致真实库上检索恒降级、真题命中恒为 0（修前 0 条 → 修后 18 条），同时补回
  `mineUnitSignals` 丢弃的 `examHits`/`resourceIds`。
- 后续按 M4 分阶段推进，每阶段合并回 `main` 并打 Tag。

## 已知问题

存量数据的清洗、重抽取、主键重算一律登记在 [`docs/KNOWN-ISSUES.md`](docs/KNOWN-ISSUES.md)，
等 M3/M4 结构收口后统一治理，不在阶段开发中途动历史行。

## 结构

```text
dsh-selfstudy/
├── lib/
│   ├── index.js      # Cordis apply、DATA_DIR 解析、/selfstudy 路由、同源 403 栅栏
│   ├── client.js     # 浏览器半：__ModuleLoader__ 闭包、侧栏入口、iframe 主面板
│   ├── study.js      # FSRS-5 调度、审核队列、复习流
│   ├── importer.js   # 四类资料导入、MinerU 胶水、版本治理、断链自愈
│   ├── ai.js         # 宿主 LLM 代理、化学输出约定、考纲权重
│   ├── course.js     # 自学路线树、建课、讲义、出卡、追讲、费曼、标记学完
│   ├── phase.js      # 阶段过滤（normal/midterm/final）与复习队列权重
│   ├── backup.js     # study.db 每日滚动备份（同日幂等、保留 7 份）
│   ├── images.js     # Ctrl+V 贴图落盘、去重、user_images/ 相对路径
│   ├── mistakes.js   # 错题本：四档错因、同章提醒、ai_note 缓存、一键转卡
│   ├── stats.js      # M4.1 统计聚合：跨科总览、单科诊断、趋势/环形/柱/横条四类数据
│   ├── search.js     # M4.2 bigram 切词 + BM25 倒排：建索引、增量、检索、版本闸门
│   ├── export.js     # M4.3 数据逃生舱：CSV / Markdown / APKG / .tex 四种格式
│   ├── syllabus-miner.js # M5.1 考纲证据挖掘：确定性权重 + 真题命中 + 章节键
│   ├── zip.js        # M4.3 零依赖 ZIP 编解码（UTF-8 名 / CRC32 / store+deflate）
│   └── text.js       # HTML→纯文本与截断（建索引与讲义共用同一套规则）
├── web/index.html    # 单文件前端（经同源 iframe 加载，天然 CSS 隔离）
├── assets/
│   ├── katex/        # KaTeX + mhchem（离线公式与化学方程式）
│   └── chem/         # SmilesDrawer（SMILES → SVG）
├── fixtures/         # 验收夹具生成器（PDF 本体被 .gitignore 排除，需本地生成）
└── scripts/
    ├── verify-bundle.mjs   # 提交前 6 项静态门禁
    ├── smoke.mjs           # 32 项契约回归
    ├── verify-import.mjs   # M2.1 导入 35 项验收
    ├── verify-ai.mjs       # M2.2 AI 与考纲权重 44 项验收
    ├── verify-course.mjs   # M2.3 自学闭环 51 项验收
    ├── verify-phase.mjs    # M3.1 阶段过滤与备份 27 项验收
    ├── verify-mistakes.mjs # M3.2 错题本 39 项验收
    ├── verify-exam.mjs     # M3.3 加权出卷与打印 48 项验收
    ├── verify-agent.mjs    # M3.4 DOCX 导入 / dsh-tools / `/study` 命令 91 项验收
    ├── verify-stats.mjs    # M4.1 统计口径 79 项验收（与独立 SQL 逐项比对）
    ├── verify-search.mjs   # M4.2 检索 61 项验收（切词/BM25 复算/增量/废稿/删库重建/延迟）
    ├── verify-export.mjs   # M4.3 导出 82 项验收（--real 加跑真库共 89 项）
    ├── verify-syllabus-miner.mjs # M5.1 挖矿规则 54 项验收（零 LLM、零网络）
    ├── verify-syllabus-e2e.mjs   # M5.1 合成语料端到端 40 项（进 CI，<1s）
    ├── verify-routes.mjs         # M5.1 路由 16 项（真 HTTP 打 serve-desk）
    ├── make-stats-demo.mjs # 造「有数据」的统计演示库（真库全待审，图表必然全空）
    ├── import-fixtures.mjs # 真实落盘导入（写 data/study.db 与 vault/）
    ├── serve-desk.mjs      # 本地夹具服务（不经 DSH 也能验收前端）
    ├── ui-probe.mjs        # 无头 Chrome + CDP 的界面验收
    ├── ui-probe-m3.mjs     # M3.1 界面验收（备份 / 阶段横幅 / 题库双向写 / 贴图）
    ├── ui-probe-m3b.mjs    # M3.2 界面验收（错题录入 → 提醒 → 解析 → 转卡 → 删）
    ├── ui-probe-m3c.mjs    # M3.3 界面验收（蓝图 / 出卷 / A4 打印 / 错题回流）
    ├── ui-probe-m4.mjs     # M4.1 界面验收（四图重绘 / 换 scope / 表口径 / 零报错）
    ├── ui-probe-m42.mjs    # M4.2 界面验收（检索页 / 高亮 / 范围切换 / 重建 / 跳转 / 零报错）
    ├── ui-probe-m43.mjs    # M4.3 界面验收（四格式真下载 / BOM / APKG 签名 / 单科范围 / 零报错）
    ├── ui-probe-s32.mjs    # M5.1 考纲工作台界面验收（1280/390 双视口零溢出 / 弹窗 / 锁 / 原文跳转）
    ├── shot-m3.mjs         # M3.1 交付截图
    ├── shot-m4.mjs         # M4.1 交付截图（含 390px 移动端溢出检查）
    ├── shot-search.mjs     # M4.2 检索页交付截图
    └── shot-export.mjs     # M4.3 数据逃生舱交付截图
```

## 夹具

`fixtures/` 里的 PDF 被 `.gitignore` 排除（体积大且含版权内容），首次克隆后需本地生成：

```bash
python fixtures/make-textbook.py                      # 40 页扫描版教材（无文字层）
python fixtures/make-slides.py && pwsh fixtures/pptx2pdf.ps1   # PPT 导出 PDF 课件
```

## 安装

```bash
dsh plugin --profile desktop add link:<D_WORKSPACE>/dsh-selfstudy
```

随后重启 DSH，侧栏出现「自学」入口。

## 本地环境

- Node.js `>= 24.20.0`（使用内置 `node:sqlite`）
- 唯一运行时依赖：`pdfjs-dist`
- MinerU 4.4.0（`D:/dsh/selfstudy/mineru/.venv`，ONNX/DirectML + llama.cpp，不含 torch）

## 门禁

```bash
node scripts/verify-bundle.mjs && node scripts/smoke.mjs
node scripts/verify-import.mjs    # M2.1：需先本地生成 fixtures/*.pdf
node scripts/verify-ai.mjs        # M2.2：纯离线，用假 llm 桩
node scripts/verify-course.mjs    # M2.3：纯离线，树/讲义/出卡/费曼/学完全链路
node scripts/verify-phase.mjs     # M3.1：阶段过滤 / 权重优先 / 备份滚动
node scripts/verify-mistakes.mjs  # M3.2：错题本四档 / 同章提醒 / 缓存 / 转卡
node scripts/verify-exam.mjs      # M3.3：蓝图权重 / 题型配比 / 打印页 / 导出
node scripts/verify-agent.mjs     # M3.4：DOCX 解析入库 / 4 个 dsh-tools / `/study` 命令族
node scripts/verify-stats.mjs     # M4.1：统计口径与独立 SQL 逐项比对
node scripts/verify-search.mjs    # M4.2：切词 / BM25 复算 / 增量 / 废稿 / 删库重建 / 延迟
node scripts/verify-export.mjs    # M4.3：ZIP 自证 / CSV BOM / APKG 结构 / 真编译（--real 加跑真实库）
node scripts/verify-syllabus-miner.mjs  # M5.1：挖矿规则 / 负线索 / 章节键 / 真题命中
node scripts/verify-syllabus-miner.mjs --real  # 追加真库抽检：章归属覆盖率（默认读 D:/dsh/selfstudy/data）
node scripts/verify-syllabus-e2e.mjs    # M5.1：合成语料 72 unit 全链路（挖掘 → 提取 → 锁 → 落库 → 三模块）
node scripts/verify-routes.mjs          # M5.1：真 HTTP 打 serve-desk，绕开 DSH 校验路由契约
```

界面验收需要先起夹具服务（`node scripts/serve-desk.mjs --port 4199`），再：

```bash
node scripts/ui-probe-m3.mjs  --url http://127.0.0.1:4199/selfstudy/
node scripts/ui-probe-m3b.mjs --url http://127.0.0.1:4199/selfstudy/
node scripts/ui-probe-m3c.mjs --url http://127.0.0.1:4199/selfstudy/ --out D:/tmp/ui-m3c
node scripts/ui-probe-m4.mjs  --url http://127.0.0.1:4199/selfstudy/
node scripts/ui-probe-m42.mjs --url http://127.0.0.1:4199/selfstudy/
node scripts/ui-probe-m43.mjs --url http://127.0.0.1:4199/selfstudy/
node scripts/ui-probe-s32.mjs --url http://127.0.0.1:4199/selfstudy/ --out D:/tmp/ui-s32
```

真库里 916 张卡全在 `pending`，统计页的图表必然全空（这是「没数据不说谎」）。
要看有数据时的画法，另造一份演示库再起夹具：

```bash
node scripts/make-stats-demo.mjs --out D:/tmp/stats-demo/study.db
node scripts/serve-desk.mjs --port 4199 --db D:/tmp/stats-demo/study.db
```

## 许可

MIT
