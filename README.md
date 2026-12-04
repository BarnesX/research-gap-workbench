# Research Gap Workbench

一个本地单机的研究缺口与选题工作台：导入一小组文献，抽取结构化字段与逐字证据，识别研究缺口，生成带证据的候选选题，并导出报告。

面向研究生、导师和早期研究者。**工具只辅助选题，不代写论文；所有缺口结论都应回到原文证据核对。**

- GitHub：https://github.com/BarnesX/research-gap-workbench
- GitHub Pages 入口（当前重定向到临时真实应用；电脑/隧道在线时可用；静态原型见 `/prototype.html`）：https://barnesx.github.io/research-gap-workbench/

## 功能

- 文献输入：PDF、DOI/arXiv、粘贴题目+摘要，可混合使用；合计 2–10 篇。
- 解析确认：题目/作者/年份/摘要 + 研究问题/方法/结论/局限；低置信高亮、可编辑、可重解析。
- 证据红线：每条缺口至少 1 条逐字原文证据；校验失败不输出；无证据不生成缺口。
- 研究缺口：理论/方法/情境/数据/冲突/实践空白六类；事实/推断标注；证据矩阵。
- 候选选题：基于所选缺口生成，关联支撑文献，标注 AI 推断，支持受限追问。
- 报告导出：页面、复制、Markdown、PDF；含证据附录、审计信息与免责声明。
- 证据不足报告：没有合格缺口时，给出重合度矩阵、共通主题和补充方向。
- 本地优先：任务和文献保存在本机 `data/`；不建账号，不依赖云存储。

## 支持模型

首批支持两类接口：

| Provider | 协议 | 典型服务 |
| --- | --- | --- |
| `deepseek`（旧版默认） | OpenAI 兼容 | DeepSeek |
| `openai` | OpenAI 兼容 | OpenAI |
| `custom` | OpenAI 兼容 | Qwen、Moonshot、Gemini 兼容端点、Ollama、vLLM 等 |
| `anthropic` | Anthropic 原生 Messages API | Claude |

一次只生效一套配置。设置页保存后写入项目根 `.env.local`；页面只显示掩码，日志与报告不包含 Key。

> 模型必须能稳定输出 JSON。对不支持 `response_format` 的 OpenAI 兼容服务，可关闭 JSON 模式；Anthropic 原生使用提示词约束 JSON。

## 快速开始

要求：Node.js ≥20、npm。

### Windows

```powershell
powershell -ExecutionPolicy Bypass -File .\start.ps1
```

### macOS / Linux

```bash
chmod +x ./start.sh
./start.sh
```

- 默认只监听 `127.0.0.1`，端口 3000–3010 自动回退。
- 没有检测到 Key 时进入 Mock 演示模式：零 API 成本、确定性示例数据、不调用外部模型。
- Mock 演示：

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\start.ps1 -Mock
```

```bash
# macOS / Linux
MOCK=1 ./start.sh
```

## 在线公共试用：Northflank 免费部署（无需信用卡）

仓库根目录的 `Dockerfile` 可直接构建本应用。Northflank 官方 Free Sandbox 方案支持常驻 Node/Docker 服务，**无需绑定信用卡**（以 Northflank 当前政策为准）。

1. 用 GitHub 登录 <https://northflank.com/>，创建免费 Sandbox 项目。
2. 新建 Service → 从 GitHub 选择 `BarnesX/research-gap-workbench` 仓库和 `main` 分支。
3. 构建方式选 Dockerfile；容器端口填 `8080`；健康检查路径填 `/api/health`；访问类型选 Public。
4. 环境变量：
   ```text
   PUBLIC_MODE=1
   COOKIE_SECURE=1
   PUBLIC_ALLOW_PRIVATE_LLM=0
   DATA_DIR=/tmp/rgw-data
   ```
5. 部署完成后使用 Northflank 分配的公网域名访问；每位访问者在页面设置中填写自己的模型 API Key。
6. 免费实例的磁盘是临时的；休眠/重启会清空会话数据，请及时导出报告。

## 临时公网链接（本机 + Cloudflare 隧道，无需账号/信用卡）

适合给助教/同学临时试用，电脑需保持开机。Windows 可直接双击 **`start-public.cmd`**：脚本会自动选择端口、启动服务、下载/启动 cloudflared、打印公网 URL 并复制到剪贴板。也可以按下面的命令手动启动：

```powershell
# 1) 启动公共模式；PUBLIC_OWNER_KEY=1 表示所有访客使用 .env.local 里的站方 Key
$env:PUBLIC_MODE='1'; $env:PUBLIC_OWNER_KEY='1'; $env:COOKIE_SECURE='1'
$env:HOST='127.0.0.1'; $env:PORT='3100'; $env:DATA_DIR="$env:TEMP\rgw-public"
node app/server.js
```

```powershell
# 2) 另开终端，下载 cloudflared 后启动临时隧道
# https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe
cloudflared tunnel --url http://127.0.0.1:3100
```

终端会输出一个 `https://....trycloudflare.com` 地址，把它发给助教即可。访客无需填写 Key，任务按浏览器会话隔离；电脑关机/重启或隧道进程结束，链接就会失效。

> 站方 Key 模式会让匿名访客消耗你的模型额度；当前已有限流（所有 API 120 次/分、模型类 20 次/分、单会话 3 个任务），仍建议只把链接发给可信的人，用完即关。

## Render 一键部署（需要绑卡）

仓库根目录的 `render.yaml` 是 Render Blueprint：部署为免费 Node 服务，匿名访问者各自在页面设置中填写自己的模型 API Key，真实调用所选模型服务。

### 一键部署

直接打开：<https://render.com/deploy?repo=https://github.com/BarnesX/research-gap-workbench>（登录 Render 后按提示授权 GitHub 仓库）。

1. 登录 Render，进入 Dashboard → New → Blueprint（或使用上面的部署链接）。
2. 连接本仓库；Render 会自动识别根目录 `render.yaml`。
3. 确认服务名 `research-gap-workbench`、计划 Free、健康检查 `/api/health`，点击 Apply / Deploy。
4. 构建命令 `npm ci`，启动命令 `node app/server.js`；Render 自动注入 `PORT`，Blueprint 已设置 `PUBLIC_MODE=1`、`COOKIE_SECURE=1`、`NODE_VERSION=24`、`DATA_DIR=/tmp/rgw-data`。
5. 部署完成后使用 Render 分配的域名访问（本仓库不预设线上地址）。

可选：设置 `PUBLIC_HOST=你的服务域名` 以限制 Host 头；本地用 HTTP 调试公共模式时设置 `COOKIE_SECURE=0`。

### 公共模式的 Key 与数据

- 每个访问者的 Key 只保存在浏览器 `sessionStorage`，关闭标签页即清除；每次 API 请求通过 `X-LLM-*` 请求头发送。
- 服务端仅在请求与后台任务内存中使用 Key，不写入 `.env.local`、`data/`、日志或报告；公共模式忽略服务器全局 `LLM_API_KEY` / `DEEPSEEK_API_KEY` / `ANTHROPIC_AUTH_TOKEN`。
- 每个浏览器会话使用独立 cookie，任务与上传文件隔离在 `data/sessions/<sid>/`；闲置 24 小时清理。
- Render 免费实例休眠或重启会丢失临时磁盘（`/tmp/rgw-data`）与会话数据，请及时导出报告。
- 匿名访问有限流：所有 API 120 次/分钟；模型分析类请求 20 次/分钟；PDF 上传 30 次/分钟；同一会话最多 3 个后台任务。
- 公共模式默认只允许 https 模型端点，并拒绝 loopback/私网/链路本地/metadata 地址（SSRF 防护）；`PUBLIC_ALLOW_PRIVATE_LLM=1` 仅供本地测试，不要在生产环境开启。DNS 校验与 fetch 连接分离，仍存在 DNS rebinding 的残余风险；请只使用可信模型服务，必要时用 `PUBLIC_HOST` 或网络策略进一步限制。
- 本地单用户模式行为不变：仍只监听 `127.0.0.1`，Key 写入 `.env.local`。

## 配置模型

### 方式一：页面设置（推荐）

启动后右上角「设置」→「模型与 API Key」：

1. 选择 provider；
2. 填 Base URL、模型、轻量模型（如适用）；
3. 输入 API Key；
4. 「保存并测试」。

成功后自动切换真实模式。Key 只写入本机 `.env.local`（权限 0600）。

### 方式二：环境变量或 `.env.local`

参考 [`.env.example`](./.env.example)，在项目根创建 `.env.local`：

```text
LLM_PROVIDER=deepseek
LLM_BASE_URL=https://api.deepseek.com
LLM_API_KEY=sk-...
LLM_MODEL=deepseek-v4-pro
LLM_FAST_MODEL=deepseek-flash
LLM_JSON_MODE=1
```

常用变量：

| 变量 | 说明 |
| --- | --- |
| `LLM_PROVIDER` | `deepseek` / `openai` / `anthropic` / `custom` |
| `LLM_BASE_URL` | 服务端点根地址；`custom`/`openai` 必填 |
| `LLM_API_KEY` | API Key；优先于旧变量 |
| `LLM_MODEL` / `LLM_FAST_MODEL` | 主模型 / 轻量抽取模型 |
| `LLM_JSON_MODE` | `1` 发送 `response_format`；`0` 关闭 |
| `LLM_PRICE_IN_PER_M` / `LLM_PRICE_OUT_PER_M` | 可选，用于费用估算 |
| `LLM_API_VERSION` | Anthropic 版本，默认 `2023-06-01` |

兼容旧变量：`DEEPSEEK_API_KEY`、`DEEPSEEK_MODEL`、`DEEPSEEK_FAST_MODEL`、`DEEPSEEK_PRICE_IN_PER_M`、`DEEPSEEK_PRICE_OUT_PER_M`、`ANTHROPIC_AUTH_TOKEN`。

### 常见端点示例

| 服务 | `LLM_PROVIDER` | `LLM_BASE_URL` |
| --- | --- | --- |
| DeepSeek | `deepseek` | `https://api.deepseek.com` |
| OpenAI | `openai` | `https://api.openai.com/v1` |
| Qwen / DashScope | `custom` | `https://dashscope.aliyuncs.com/compatible-mode/v1` |
| Moonshot | `custom` | `https://api.moonshot.cn/v1` |
| Gemini OpenAI 兼容 | `custom` | `https://generativelanguage.googleapis.com/v1beta/openai/` |
| Ollama | `custom` | `http://127.0.0.1:11434/v1` |
| vLLM / 本地服务 | `custom` | 例如 `http://127.0.0.1:8000/v1` |
| Anthropic | `anthropic` | `https://api.anthropic.com` |

具体模型名以服务商文档为准；设置页可编辑。

## 使用流程

1. **新建任务**：填方向、目标，选快速/审阅模式。
2. **导入文献**：PDF（文本型，单篇 ≤30MB、总量 ≤200MB）、DOI/arXiv、粘贴摘要；合计 2–10 篇。
3. **解析确认**：检查字段和置信度；低置信项高亮；审阅模式逐项确认。
4. **联网补充**（可选）：默认关闭；检索 OpenAlex/Crossref；勾选加入；失败不影响主流程。
5. **缺口分析**：查看 ETA/费用；分析后核对逐字证据；低置信缺口不能进入选题。
6. **选题生成**：选择 1–5 条缺口；查看候选选题、支撑文献和 AI 推断标注。
7. **报告导出**：复制、Markdown、PDF；核对证据附录与免责声明。

## 数据与隐私

- 任务、上传文件、结果保存在本机 `data/`。
- Key 保存在 `.env.local` 或环境变量；页面/日志/报告只显示掩码。
- 真实模式会把文献文本发送给所选模型服务商；不要导入敏感或未授权材料。
- 设置中可清除全部本地数据；清除前先导出报告。
- 仓库不包含 `data/`、`.env.local`、`node_modules/`、`versions/` 与测试大文件。

## 测试

```bash
npm test
```

测试脚本与证据在 `tests/`；公开仓库默认忽略大 PDF/截图/抓包文件。

## 限制

- 不支持扫描件/OCR；请使用文本型 PDF 或粘贴摘要。
- 不接入 CNKI/万方，不提供账号/协作/云同步。
- 长文抽取按头 70%/尾 30% 截断，会在审计中记录警告。
- AI 生成的缺口和选题是候选建议；最终判断与引用责任在用户。

## 许可证

MIT，见 [LICENSE](./LICENSE)。
