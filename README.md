# dsh-selfstudy

DeepSeek Harness（DSH）自学插件：分科金库、FSRS-5 复习流、错题本与考前出卷。

数据全部落在 D 盘独立工作区（`DATA_DIR`），C 盘仅保存一个 < 1 KB 的指针文件
`~/.dsh/dsh-study/config.json`。

## 状态

- **阶段 0 已完成**（Tag `stage-0`）：DSH 合规双半空壳、同源栅栏、离线渲染包。
- 后续按 M1 → M4 分阶段推进，每阶段合并回 `main` 并打 Tag。

## 结构

```text
dsh-selfstudy/
├── lib/
│   ├── index.js      # Cordis apply、DATA_DIR 解析、/selfstudy 路由、同源 403 栅栏
│   └── client.js     # 浏览器半：__ModuleLoader__ 闭包、侧栏入口、iframe 主面板
├── web/index.html    # 单文件前端（经同源 iframe 加载，天然 CSS 隔离）
├── assets/
│   ├── katex/        # KaTeX + mhchem（离线公式与化学方程式）
│   └── chem/         # SmilesDrawer（SMILES → SVG）
├── scripts/
│   ├── verify-bundle.mjs  # 提交前 6 项静态门禁
│   └── smoke.mjs          # 32 项契约回归
└── cordis.patch.yml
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
```

## 许可

MIT
