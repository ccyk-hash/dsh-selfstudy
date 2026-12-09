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
- 后续按 M3 → M4 分阶段推进，每阶段合并回 `main` 并打 Tag。

## 结构

```text
dsh-selfstudy/
├── lib/
│   ├── index.js      # Cordis apply、DATA_DIR 解析、/selfstudy 路由、同源 403 栅栏
│   ├── client.js     # 浏览器半：__ModuleLoader__ 闭包、侧栏入口、iframe 主面板
│   ├── study.js      # FSRS-5 调度、审核队列、复习流
│   ├── importer.js   # 四类资料导入、MinerU 胶水、版本治理、断链自愈
│   ├── ai.js         # 宿主 LLM 代理、化学输出约定、考纲权重
│   └── course.js     # 自学路线树、建课、讲义、出卡、追讲、费曼、标记学完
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
    ├── import-fixtures.mjs # 真实落盘导入（写 data/study.db 与 vault/）
    ├── serve-desk.mjs      # 本地夹具服务（不经 DSH 也能验收前端）
    └── ui-probe.mjs        # 无头 Chrome + CDP 的界面验收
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
```

## 许可

MIT
