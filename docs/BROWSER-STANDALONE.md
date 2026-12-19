# dsh-selfstudy 浏览器独立模式

独立模式用本机 Node.js HTTP 服务直接提供原有学习界面与业务接口，不依赖 DSH 宿主运行。它读取配置里的真实 `dataDir`，直接使用现有数据库与 `vault/`，不复制、不迁移、也不修改原插件的数据库结构。

## 1. 启动

环境要求：Node.js `^24.22.3 || >=26.13.1`，并已安装项目依赖。

在仓库根目录打开终端：

```bash
# 仅启动服务，稍后自行打开浏览器
node scripts/serve-standalone.mjs

# 启动后以默认浏览器打开界面
node scripts/serve-standalone.mjs --open

# 指定端口与配置文件
node scripts/serve-standalone.mjs --port 4190 --config "D:\path\to\config.json" --open
```

默认界面地址：<http://127.0.0.1:4180/selfstudy/>。

Windows 下可直接双击 `scripts/start-browser.bat`。脚本会先切到仓库根目录，再执行 `node scripts\serve-standalone.mjs --open`；若找不到 Node.js 或服务异常退出（非零退出码），窗口会暂停以保留错误信息。运行期间关闭该终端或按 `Ctrl+C` 即停止服务。

可用命令行参数：

| 参数 | 作用 | 缺省值 / 优先级 |
| --- | --- | --- |
| `--port <N>` | 监听端口，必须为 `1–65535` 的整数 | `--port` > `SELFSTUDY_PORT` > `4180` |
| `--host <addr>` | 监听地址，不能为空 | `--host` > `SELFSTUDY_HOST` > `127.0.0.1` |
| `--config <path>` | 配置文件路径 | `--config` > `SELFSTUDY_CONFIG` > `DSH_STUDY_CONFIG` > `~/.dsh/dsh-study/config.json` |
| `--open` | 服务开始监听后尝试打开默认浏览器 | 不自动打开；批处理已带此参数 |

命令行端口或监听地址非法时进程直接报错退出。配置文件缺失、JSON 读取失败或缺少 `dataDir` 时，服务仍会监听并打印警告；`GET /selfstudy/api/status` 会返回 `ok: false` 与诊断信息，依赖数据库的请求返回错误，其他静态资源仍可访问。`GET /selfstudy/api/ping` 可用于健康检查。

## 2. 环境变量与配置

### 配置文件

默认读取 `~/.dsh/dsh-study/config.json`，也兼容 `DSH_STUDY_CONFIG` 指定的原配置。示例（路径、模型名和密钥变量均为占位符）：

```json
{
  "dataDir": "D:\\selfstudy-data",
  "mineruPath": "D:\\tools\\mineru-kit.exe",
  "mineruHome": "D:\\tools\\mineru-home",
  "llm": {
    "baseUrl": "https://llm.example.com/v1",
    "model": "your-model-name",
    "provider": "openai-compat",
    "apiKeyEnv": "MY_LLM_API_KEY"
  }
}
```

| 字段 | 说明 |
| --- | --- |
| `dataDir` | 学习数据目录，独立服务直接读写其中的数据库与 `vault/`；建议填绝对路径。 |
| `mineruPath` | 可选的 MinerU 可执行文件路径，用于资料导入解析。 |
| `mineruHome` | 可选的 MinerU 数据目录；配置值为空或缺失时回退到环境变量 `MINERU_HOME`。 |
| `llm` | 可选对象，用于独立模式下的 AI 生成、讲解与出卡；不配置时非 AI 功能照常使用。 |

### 环境变量

| 环境变量 | 用途 |
| --- | --- |
| `SELFSTUDY_PORT` | 端口缺省来源，被 `--port` 覆盖。 |
| `SELFSTUDY_HOST` | 监听地址缺省来源，被 `--host` 覆盖。 |
| `SELFSTUDY_CONFIG` | 配置文件路径，优先于 `DSH_STUDY_CONFIG` 与默认路径；被 `--config` 覆盖。 |
| `DSH_STUDY_CONFIG` | 原 DSH 自学配置路径的兼容回退。 |
| `MINERU_HOME` | 当配置中的 `mineruHome` 为空时作为 MinerU 数据目录。 |
| `SELFSTUDY_LLM_API_KEY` | 独立 LLM 接入的共享 API Key 环境变量。 |
| `llm.apiKeyEnv` 指向的变量 | 为当前 LLM 单独指定的 API Key 环境变量名，例如 `MY_LLM_API_KEY`；变量名本身不是密钥。 |

### LLM 配置与密钥优先级

`llm` 支持以下字段：

| 字段 | 说明 |
| --- | --- |
| `baseUrl` | OpenAI HTTP(S) API 的基础地址，例如 `https://llm.example.com/v1`；适配器会追加 `/chat/completions`。 |
| `model` | 请求体中的模型名；`baseUrl` 与 `model` 都非空且地址为 HTTP(S) 时才会启用 HTTP 适配器。 |
| `provider` | 可选的展示名 / 默认选择提供方；缺省为 `openai-compat`。 |
| `apiKeyEnv` | 可选，保存“环境变量名”，例如 `MY_LLM_API_KEY`。 |
| `apiKey` | 可选的本地配置回退值，优先级最低。建议把真实密钥放在环境变量或未入库的本地配置中，不要提交到 Git。 |

API Key 按以下顺序取第一个去除首尾空白后非空的值：

1. `process.env[llm.apiKeyEnv]`（仅当 `llm.apiKeyEnv` 非空）；
2. `process.env.SELFSTUDY_LLM_API_KEY`；
3. `llm.apiKey`。

访问非回环地址时必须能解析出非空 API Key；访问 `127.0.0.1`、`localhost` 或 `::1` 的回环端点时允许空 Key，且请求不发送 `Authorization` 头。Key 存在时以 `Authorization: Bearer <key>` 发送。未配置 `llm`、地址或模型无效、缺少所需 Key 时，启动日志会标记 AI 不可用，服务本身继续运行，其他功能不受影响。

## 3. 安装为 PWA（Edge / Chrome）

1. 启动独立服务，打开 <http://127.0.0.1:4180/selfstudy/>（若改了端口，换成对应地址）。
2. 等待页面加载完成。页面会注册作用域为 `/selfstudy/` 的 Service Worker，并引用应用清单 `/selfstudy/manifest.webmanifest`。
3. 在 Edge 或 Chrome 地址栏右侧点击“安装应用 / 安装此站点为应用”图标，或从浏览器菜单选择“安装 dsh-selfstudy 自学工作台”/“将此站点作为应用安装”，确认后即可从开始菜单或桌面启动。

安装的是前端应用外壳；后端仍由本机 Node 服务提供。重启电脑或结束 Node 进程后，需要重新运行启动脚本或上面的 `node` 命令，已安装的 PWA 才能访问业务接口。默认使用本机回环地址，适合作为可安装 PWA 的浏览器安全上下文。

### Service Worker 缓存与离线边界

- 缓存名称为 `selfstudy-static-v1`。安装阶段只调用 `skipWaiting()`，不预缓存资源；激活阶段清理其他名称的 Cache Storage 缓存并接管页面。
- 只拦截**同源、GET** 请求，且路径必须精确为 `/selfstudy/icon.svg`，或位于 `/selfstudy/assets/` 下，并以白名单静态扩展名结尾：`css`、`js`、`mjs`、`woff`、`woff2`、`ttf`、`otf`、`svg`、`png`、`jpg`、`jpeg`、`webp`（忽略大小写）。
- 命中白名单时采用 **Cache-First**：命中缓存直接返回；未命中才发网络请求，仅将 `response.ok && response.type === 'basic'` 的响应克隆写入缓存。缓存配额或存储写入失败时仍返回实时响应。
- 其他请求不调用 `respondWith`，不写入 Service Worker 缓存。范围包括非 GET、跨域、`/selfstudy/api/*`、`/selfstudy/vault/*`、`/selfstudy/user-images/*`、`/selfstudy/exam/*/print`、HTML 页面、应用清单以及 `sw.js` 自身。

因此 PWA 只缓存命中白名单的静态资源；它不是整套离线版本。页面 HTML、知识库数据和 AI 接口仍需本机服务正常运行时才能访问，离线时只能使用浏览器已缓存的上述静态资源。

## 4. 双模运行边界

- 默认只监听 `127.0.0.1:4180`。独立启动器启用 `enforceLocalOrigin`：带 `Origin` 请求头的 POST 只接受主机名为 `localhost`、`127.0.0.1` 或 `::1` 的来源，否则返回 `403 Forbidden origin`。
- 独立服务与 DSH 插件可以读取同一份真实数据，但不会同步复制或锁定两端操作。不要同时在 DSH 插件和浏览器独立模式中并发执行大量写入或 PDF 导入任务；SQLite 为单写者，导入解析会占用数据库写锁。
- 独立模式仅新增网络入口和 PWA 壳层，原插件的 `lib/index.js` 等业务文件、数据库 schema 与数据格式保持原样。

## 5. 维护校验

修改原插件或独立模式的路由后，在仓库根目录运行：

```bash
node scripts/verify-standalone-parity.mjs
```

脚本先去除 JavaScript 注释，再提取两份 `serveApi` 中的 `route === '...'` / `route === "..."` 字面量集合。两侧集合非空且完全一致时输出 `[parity] OK` 并返回退出码 `0`；任一侧为空、独立模式漏路由或多出路由都会列出差异并返回非零退出码。
