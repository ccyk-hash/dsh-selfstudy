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

---

## ENV-006 · 卡片入库四道门禁（runbook Phase 4 Task 4.3 落地）

- **时间**：2026-12-12
- **背景**：2026-12 的 901 张卡人工清洗暴露了四类**结构性**问题——归档资料仍在产卡、
  跨切片完全重复、教材版式词被当成正面、带问号的卡被标成 `note`/`term`。
  只清洗数据不堵源头，下次导入会原样复发。
- **落地**：新增 `lib/card-guard.js`（纯判断、不碰库），三条写库路径统一过闸：
  `lib/course.js` 的 `writeLessonCards`（批量出卡）、`addManualCard`（手动出卡）、
  `scripts/migrate-legacy.mjs`（遗留迁移）。
  1. **资源状态**：`resources.status='archived'` 的单元整批不写卡（`reason:'RESOURCE_ARCHIVED'`）。
  2. **去重唯一键**：`(subject_id, TRIM(front), TRIM(back))`，空白归一化后比较，跨单元跨资源都算重复。
     旧实现只按 `(unit_id, front)` 判重，同一句话从两份切片进来会变成两张卡、复习时问两遍。
  3. **噪声正面 / 最小长度**：`存疑*`、`待核对`、`已核准`、`建议`、`导读`、`结论概述`、`四个数`、
     纯括号 / 纯符号 / `小结` / `摘录` 等版式词，以及正面 < 6 字、背面 < 10 字，一律**不丢原文**
     但只落 `audit='rejected'`，不进人工待审队列。手动通道不卡长度（学生手写「驻波」是合理的），
     只拦版式词。
  4. **kind 口径**：正面带 `？`/`?` 时不允许 `term`/`note`，`coerceKind()` 抬成 `qa`；
     `normaliseCards()` 在解析模型输出时先校一次。
- **验收**：`node scripts/verify-card-guard.mjs` —— 21 项，覆盖四道闸 + 手动通道 + 去重键归一化。
  回归：`verify-course` 51/51、`verify-import` 35/35、`verify-migration` 46/46、`verify-bundle` 6/6。
- **副作用（已在夹具层修正，不是放宽规则）**：`verify-course` 的 `cardsAnswer()` 原本让「深挖」
  与「速览」两个课节共用同一批正面，全局判重后第二节课被判重；夹具改为按课节传 `tag`
  生成互不相同的正面。规则本身未放宽。

---

## ENV-007 · `mineruHome` 进入指针文件（T3 落地）

- **时间**：2026-12-13
- **背景**：`MINERU_HOME` 目前只靠**用户级环境变量**接管（见 ENV-001）。这条路对
  命令行生效，对 DSH 里由插件 spawn 的 `mineru-kit` 也生效——但它依赖「DSH 宿主
  进程自己是在设置了这个变量的终端里起来的」。宿主被写成开机自启、或从资源管理器
  双击启动时，父环境里没有 `MINERU_HOME`，子进程就会退回 `~/.mineru`，在 C 盘重新
  下载数 GB 模型。
- **处置**：`config.json` 增加可选字段 `mineruHome`。读取顺序是
  **`config.json` → `MINERU_HOME` 环境变量 → 空串**，空串即「未配置」，行为与改动前
  完全一致；不配不报错，所以存量安装不需要迁移。
  ```json
  {
    "dataDir": "D:/dsh/selfstudy/data",
    "mineruPath": "D:/dsh/selfstudy/mineru/.venv/Scripts/mineru-kit.exe",
    "mineruHome": "D:/dsh/selfstudy/mineru-home"
  }
  ```
  生效点：`lib/index.js` 的 `resolveDataDir()` → `withVault()` 的 ctx →
  `import/commit` 与异步导入任务 → `lib/importer.js` 的
  `runMineruParse()`，最终以 `env.MINERU_HOME` 注入 `mineru-kit` 子进程。
- **诊断**：`GET /selfstudy/api/ping` 现在返回 `mineruHome`，可直接看出当前生效值。
  该字段**恒为字符串**（未配置即 `""`），不是 `null`，前端不必判空。
- **验收**：`node scripts/verify-mineru-home.mjs` —— 20 项，覆盖配置读取、环境变量
  回退、坏配置兜底、子进程环境注入（真的 spawn 一个进程去取证）、以及
  「config.json → 任务 → 子进程」的完整链路。
- **注意**：`mineruHome` 是**目录**，`mineruPath` 是**可执行文件**，两者不可混填；
  目录不存在时 mineru-kit 会自己建，不会报错。

---

## ENV-008 · 异步导入：任务表、202 契约与前端轮询（T4–T6 落地）

- **时间**：2026-12-13
- **背景**：`import/commit` 原来是同步的。一份 40 页扫描版要跑 4 分钟，这 4 分钟里
  HTTP 连接一直挂着——浏览器默认 fetch 没有超时，但中间的代理、休眠唤醒、换网都会
  让连接先断，前端只看到 `Failed to fetch`，而后端其实**已经写完了**。用户重试一次
  就多一份重复资料。
- **处置**：导入改成三段式任务，`lib/import-jobs.js` 持有内存任务表。
  1. **入队即返**：`POST import/commit` 默认回 `202 {ok, jobId, status, reused}`，
     耗时压到毫秒级。解析跑在后台，与 HTTP 生命周期无关。
  2. **三段式必须换连接**：`校验（开库）→ 解析（无库）→ 落盘（再开库）`。
     SQLite 是单写者，解析期间一直占着句柄会把整个应用的其他写入堵住，所以中间
     那段必须把连接关掉。这是 `startImportJob` 要求 `deps.openVault` 而**不是**
     直接收一个 `db` 的原因。
  3. **去重先于校验**：同一份 PDF 连点两次，第二次直接复用正在跑的任务（`reused:true`），
     不再开第二个 MinerU 进程。
  4. **进度**：`GET import/status?id=` 回 `status`（queued/running/done/error）、
     `progress`（一句人话，如 `MinerU 解析第 2/2 片（51-96 页）`）、`elapsedMs`、
     `logs`、`result`、`error`、`errorCode`。缺 `id` → 400，未知 `id` → 404
     （对前端是同一件事：重来一次）。
- **前端**（`web/js/controllers/docs-syllabus-study.js`）：拿到 `jobId` 后每 `1500ms`
  轮询，**连续** 3 次网络失败才放弃（成功一次即清零——一次 GC 抖动不该让跑了几分钟
  的解析白费）；`elapsedMs` 优先用服务端快照值，本地计时会把排队与网络往返算进去。
  路径输入走 `cleanSourcePath()`：**先 trim 再去引号**（反序会让 `  "D:\a.pdf"` 的
  前导空格使 `^"` 锚不上），并去掉全角引号与 BOM/零宽字符。
- **失败不改库**：扫描版 PDF 在 MinerU 失败时**硬失败**，不回落到纯文本——回落等于
  写入 0 单元空记录，用户会看到「导入成功但打不开」，比报错更糟。`existsSync` 为假
  （未配置）与子进程非零退出（配置了但跑了坏版本）是两条不同路径，都会失败，但文案
  不同：前者提示查 `mineruPath`，后者直接带出 MinerU 的 stderr 尾巴与 `errorCode:
  MINERU_FAILED`。
- **验收**：
  - `node scripts/verify-import-jobs.mjs`（18 项，队列/去重/回收）
  - `node scripts/verify-import-api.mjs`（22 项，HTTP 契约，进 CI）
  - `node scripts/verify-import-desk.mjs`（18 项，夹具服务同构，进 CI）
  - `node scripts/verify-import-ui.mjs`（18 项，DOM 桩跑真前端控制器，进 CI）
  - `node scripts/verify-import-mineru-guard.mjs`（19 项，坏 `mineruPath` 不写空记录）
  - `node scripts/ui-probe-import.mjs`（真 Chrome，不进 CI；`--pdf <path>` 用真 PDF
    验多片进度文案，`--keep` 保留临时金库好人工翻）
    - 这个探针里两个坑值得记：正文图片是 `loading="lazy"`（`web/js/render.js:92`、
      `web/js/md-render.js:107`），视口外的图**根本不发请求**，直接查
      `naturalWidth` 会把「没滚到」误判成「坏图」；而滚动容器不一定是
      `#unitReader`（写 `scrollTop` 可能完全不动），所以要用
      `img.scrollIntoView()` 把每张图带进视口。
    - 图片落定用「有截止时间的轮询 `img.complete`」，**不要用 `img.decode()`**：
      它对一张请求永久挂着的图返回的 promise 永不 settle，加上 CDP 的
      `awaitPromise`，整个探针会静默卡死（实测卡了 30 分钟没有任何输出）。
      同理 `evaluate()` 本身也要带超时。
- **注意**：任务表在**内存**里。宿主重启后 `import/status` 一律 404，前端会看到
  「任务不存在」，此时唯一正确的动作是重新导入——已落盘的部分不会丢，因为落盘
  只在最后一段发生。
