# 环境副作用与已知限制记录

本文件记录在 M1 阶段推进过程中遇到的、**不属于代码缺陷**但会影响运行的环境级副作用与限制。
每一条都写明：现象、根因、当前处置、以及后续若要彻底解决该怎么做。

---

## ENV-001 · MinerU 模型缓存已迁出 C 盘（已完成，非问题）

- **时间**：2026-12-09
- **现象**：`C:\Users\pgc\.mineru` 占用 2.0 GB，违反计划「零占用 C 盘」约束。
- **处置**：整体迁至 `D:\dsh\selfstudy\mineru-home`（`robocopy /E /COPY:DAT`，字节数 2,119,844,178 前后一致）。
  通过用户级环境变量接管路径：
  ```
  MINERU_HOME = D:\dsh\selfstudy\mineru-home
  ```
  `mineru/config.py:40-44` 的 `_mineru_home()` 优先读 `MINERU_HOME`，因此 `models/`、`logs/`、
  `config.yaml`、`doclib.db`、`doclib.endpoint.json` 全部改走 D 盘。C 盘源目录已删除。
- **验证**：`mineru-kit models show` 的 `model.base_dir` 指向 D 盘；`models verify` 两仓库均 `ok`；
  `mineru-kit parse --tier basic` 与 `--tier standard` 各跑一次真实 PDF 均成功出 markdown
  （basic 走 ONNX DmlExecutionProvider，standard 走 llama-cpp GGUF）。
- **注意**：新开的终端才会继承 `MINERU_HOME`；已存在的进程需重启。

---

## ENV-002 · `mineru server`（doclib 常驻服务）无法启动 —— 父目录 ACL 过宽（未解决，有绕行）

- **时间**：2026-12-09
- **现象**：
  ```
  mineru.exe server start
  → Error: Server failed to start within 30 seconds.
  ```
  `D:\dsh\selfstudy\mineru-home\logs\doclib.stderr.log` 末尾：
  ```
  File "...\mineru\config.py", line 350, in load_doclib_server_config
      protect_private_file(config_file)
  File "...\mineru\utils\private_file.py", line 215, in _protect_windows_file
  PermissionError: Credential configuration directory must not be writable by other users.
  ```
- **根因**（源码位置 `mineru/utils/private_file.py:187-216`）：`mineru server` 启动时要在
  `config.yaml` 里生成并写入 `doclib.auth.token` 凭据。写之前 `protect_private_file()` 会做两道校验：
  1. 目标文件/目录的 owner 必须是当前用户 SID、`SYSTEM` 或 `Administrators`；
  2. **父目录 DACL 中不允许出现「可信写者集合之外」的可写 ACE**
     （`trusted_writers = {当前用户 SID, S-1-5-18, S-1-5-32-544, S-1-3-4}`）。
- **当前状态**：`mineru-home` 自身已收紧为
  ```
  SAVER\pgc:(OI)(CI)F
  NT AUTHORITY\SYSTEM:(OI)(CI)F
  BUILTIN\Administrators:(OI)(CI)F
  ```
  但它的**父目录** `D:\dsh\selfstudy` 仍继承着
  ```
  BUILTIN\Authenticated Users:(I)(OI)(CI)(IO)(M)
  ```
  `Authenticated Users` 不在 `trusted_writers` 内，第 2 道校验因此失败。
- **为何暂不修**：收紧 `D:\dsh\selfstudy` 会切断该目录下**所有**子目录（`.venv`、`data`、仓库本身）
  的 ACL 继承，属于跨项目影响面较大的变更，需用户明确授权。
- **绕行方案（已生效，M1/2.1 够用）**：M1 及 2.1 的资料导入走 **`mineru-kit parse`** 的本地
  CLI 路径，它不经过 doclib server，不需要 `doclib.auth.token`，实测 basic/standard 两档均正常。
  计划文档 2.1 允许「常驻 `api-server` **或** `50 页切片 CLI`」二选一，当前走 CLI 分支。
- **彻底解决（若后续需要常驻服务）**：二选一
  1. 收紧父目录：
     ```
     icacls "D:\dsh\selfstudy" /inheritance:r ^
       /grant:r "pgc:(OI)(CI)F" /grant:r "SYSTEM:(OI)(CI)F" /grant:r "Administrators:(OI)(CI)F"
     ```
     执行前需确认无其他账户/服务依赖该目录的 `Authenticated Users` 写权限。
  2. 把 `MINERU_HOME` 指到一个**父目录本身就已私有**的路径（例如
     `D:\dsh\selfstudy\mineru\.home`，其父 `mineru` 目录可单独收紧而不影响其他子目录）。

---

## ENV-003 · 金库内 7 处断链图（历史遗留，非迁移丢失）

- **时间**：2026-12-09（1.1 迁移验收时发现）
- **现象**：`verify-migration.mjs` 报告 7 处 HTML 引用的图片不存在。
- **位置**：全部位于 `data/vault/biochem/notes/期中复习_第2-3-9-10章/src/`。
- **根因**：源目录 `D:\workbuddy\sutdy\outputs\` 里这些图本来就缺失，迁移脚本按原样镜像，
  未凭空生成。
- **处置**：不修。计划 2.1 的「扫描目录按 `file_hash` 批量修复断链指针」会统一处理这类历史断链。

---

## ENV-004 · `difficulty` 字段 755 张卡为空（设计如此）

- **时间**：2026-12-09（1.1 迁移验收时确认）
- **现象**：`cards.difficulty` 有 755 行为空字符串，只有 5/48/108 张分别为 `1`/`2`/`3`。
- **根因**：旧库 `cards.tag` 列混装了两种语义：星级标记（`★`/`★★`/`★★★`）与内容分类词
  （如「酶动力学」）。迁移时按规则分流：星级 → `difficulty`（取 `★` 个数），其余 → `tags`
  （按 `[·、,;，；|/]+` 切分后 `|` 连接）。因此绝大多数卡的 `difficulty` 本就应为空。
- **校验**：`tags='' AND difficulty=''` 的卡为 **0** 张 —— 每张卡至少落进其中一个字段，无信息丢失。
