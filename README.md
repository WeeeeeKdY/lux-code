# Lux

<p align="center">
  <strong>中文</strong> | <a href="README.en.md">English</a>
</p>

> **自带引擎、支持标准协议接入、具备长期记忆与可视化工作流的 Coding Agent。**
> 装完只有一个 `lux` 命令，配置独立在 `~/.lux/agent` 与 `.lux/`，不碰上游 `~/.pi`。

---

## 核心特性

- **独立 Vendored 引擎**：内置完整 `pi 1.10.0` 官方引擎与全套随包扩展，版本锁定、零外部全局依赖。
- **统一协议适配层（`lux acp` + `lux serve`）**：
  - 支持 **ACP（Agent Client Protocol）**（stdio JSON-RPC & HTTP/WebSocket `/acp`），可直接接入 Zed 及任意支持 ACP 的第三方 UI / IDE；
  - 支持 **`lux serve`** 常驻服务模式（配合 `serve.json` 自动发现），支持 `session/list`、`load`、`resume`、`set_title`、`delete` 与异步信件。
- **跨 Session 协作与并发安全**：内置 `list_sessions` / `read_session` / `ask_session` 跨会话联动工具，配合**会话级单写者锁**，杜绝多端并发写冲突。
- **本地混合 RAG 长期记忆**：零外部数据库、零 Observer LLM 费用；基于 `records.jsonl + vectors.f32`、本地 ONNX 模型（`bge-small-zh-v1.5`）+ 纯 JS **BM25 + RRF** 双路混合检索，支持结论取代（`supersede`）、**冷热归档 + 活跃集上限**（`maxActive` 兜底，默认 2000 条）与**读盘缓存**（按文件签名失效），并以尾插 `message` 注入保护 KV Prefix Cache。
- **可视化 Workflow 编排引擎**：支持模板化多节点流水线、**Agent 之间回边协商**（带 `globalMaxLoops` 死循环熔断）、并发限流排队、节点实时状态透出与轻量人工介入（HITL）。
- **权限与安全沙箱**：内置审批桥（可穿透到 ACP / HTTP 客户端）、写作用域白名单与会话级授权 `allow_always`。
- **工程可靠性加固**：支持流式 OpenUI 渲染（`render_ui`）、Session Trace 追踪，以及 **Token 兜底估算器**（防止第三方 Relay 返回 `0 usage` 导致自动压缩静默失效）。

---

## 整体架构

```text
                    ┌── TUI ───────────────▶ lux (交互终端)
                    ├── stdio JSON-RPC ────▶ lux acp (Zed / ACP 客户端)
                    └── HTTP / SSE / WS ───▶ lux serve (/acp + serve.json)
                                   │
                                   ▼
                 ┌──────────────────────────────────┐
                 │  Lux Engine (Vendored pi 1.10.0) │
                 │  Agent Loop · 单写者锁 · Trace   │
                 └─────────────────┬────────────────┘
                                   │
        ┌──────────────┬───────────┴──────────┬──────────────┐
        ▼              ▼                      ▼              ▼
  Memory 系统     Workflow 引擎          权限沙箱 & 审批   跨 Session 协作
 (BM25+向量RRF    (支持回边+并发队列      (白名单 + 审批桥   (list/read/ask
  +冷热归档)       +globalMaxLoops)       +allow_always)    _session)
```

---

## 快速开始

### 1. 安装（源码安装）

```bash
git clone https://github.com/WeeeeeKdY/lux-code.git
cd lux-code/packages/agent

npm install
npm install -g .        # 或 npm link
```

验证安装：

```bash
lux --version
```

### 2. 配置模型

最简单的方式是运行交互式向导：接一个模型端点写 `models.json`，**选装扩展**（记忆 / 守卫 / 统计 / skill 开关…）写进 `settings.json`，再建 `AGENTS.md`：

```bash
lux-init
```

扩展默认只勾「装了就工作」的 7 个；magpie / codegraph / render-ui / plannotator-auto / trace-recorder 要另装东西才成立，默认不选。想改随时重跑 `lux-init`，或直接改 `~/.lux/agent/settings.json` 里那条 `packages`（`extensions` 数组就是加载清单）。

或通过环境变量 / TUI 内 `/login` 登录：

```bash
OPENAI_API_KEY=sk-... lux
ANTHROPIC_API_KEY=... lux
```

如需接入 Ollama / vLLM / 任意 OpenAI 或 Anthropic 兼容端点，直接编辑 `~/.lux/agent/models.json`（`apiKey` 支持 `$VAR` / `${VAR}` 插值与 `!command` 动态执行）：

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [{ "id": "qwen2.5-coder:7b" }]
    }
  }
}
```

---

## 常用命令

### 终端交互与脚本模式
```bash
lux                          # 启动交互 TUI
lux "看看这个项目的架构"       # 带初始 prompt 启动 TUI
lux -p "只回答 ok"            # Headless 模式（跑完即退，适合脚本调用）
lux -c                       # 继续当前目录最近的会话
lux -r                       # 选择历史会话继续
lux --list-models            # 查看可用模型列表
lux --model sonnet           # 指定模型（支持模糊匹配、provider/id、:thinking 后缀）
```

### 协议适配与服务模式
```bash
lux acp                      # 以 ACP (stdio JSON-RPC) 模式运行，供 Zed 等客户端接入
lux serve                    # 启动本地 HTTP / SSE / WebSocket (/acp) 常驻服务
```

---

## Trace 与评测

每跑完一个会话都会留一条 **trace** 在 `<agentDir>/traces/<YYYY-MM-DD>/<sessionId>/`：

| 文件 | 内容 |
|---|---|
| `session.jsonl` | 会话文件原样副本（含工具参数与输出） |
| `trace.json` | manifest + 步骤索引：`usage`、`modelMs`/`toolMs`/`wallMs`、`byTool`、`steps[]`（`kind`/`at`/`durationMs`/`tool`/`isError`/`stopReason`/`chars`） |

### 查看：本地 trace 服务（`tools/lux-eval/`，无依赖）

```bash
node tools/lux-eval/trace-server.mjs --port 4173 --token <token>
```

- 浏览器开 `http://127.0.0.1:4173/?token=<token>`（token 带一次会记进 localStorage，之后不用再贴）
- 页面：左侧 trace 列表（5 秒轮询，新 trace 落盘即出现在列表里）+ 右侧时间线（assistant / tool / result，每步耗时与字符数，可展开）
- 顶部「对比 A/B」：两条 trace 按步对齐，第一处分叉（kind/tool 不同或一侧报错）标红
- 接口：`GET /api/traces`、`GET /api/traces/:id`、`POST /trace`（上传）、`GET /api/health`
- 鉴权：直连 loopback 免 token；经反代 / `tailscale serve` 过来的请求要 `?token=` 或 `Authorization: Bearer`（`--allow-tailnet` 可认 Tailscale 身份）

外网访问（私有，不用买域名）：

```bash
tailscale serve --bg 4173        # → https://<host>.<tailnet>.ts.net/?token=<token>
```

自动上传（可选）：

```bash
export LUX_TRACE_ENDPOINT=http://127.0.0.1:4173/trace
export LUX_TRACE_TOKEN=<token>
```

会话里 `/trace upload` 可手动补发；不设 endpoint 就只落本地。

### 静态报告与评测

```bash
node tools/lux-eval/trace-view.mjs --root ~/.lux/agent/traces --out trace-report.html
node tools/lux-eval/run.mjs                              # 跑 cases/*.json（--model 对比模型）
```

细节见 `tools/lux-eval/README.md`。

---

## 配置目录结构

### 用户级（`~/.lux/agent`，可通过 `LUX_CODING_AGENT_DIR` 覆盖）

| 文件 / 目录 | 说明 |
|---|---|
| `settings.json` | 偏好设置、资源路径与随包扩展注册 |
| `models.json` | 自定义 Provider、兼容端点与模型覆盖 |
| `auth.json` | `/login` 生成的 OAuth 登录凭据 |
| `mcp.json` | 全局 MCP Server 配置 |
| `keybindings.json` | 终端快捷键自定义 |
| `AGENTS.md` | 跨项目生效的全局指令 |
| `memory/` | 本地长期记忆库（`records.jsonl`、`vectors.f32`、`archive.jsonl`） |
| `serve.json` | `lux serve` 运行时写入的服务发现指针 |
| `extensions/` `skills/` `prompts/` `themes/` | 用户级扩展、技能、提示模板与主题 |

### 项目级（`<工作目录>/.lux`，首次加载需信任或加 `--approve`）

| 文件 / 目录 | 说明 |
|---|---|
| `settings.json` / `mcp.json` | 项目级设置与 MCP Server |
| `SYSTEM.md` / `APPEND_SYSTEM.md` | 替换或追加 System Prompt |
| `extensions/` `skills/` `prompts/` `themes/` | 项目级自定义资源 |

> 项目根目录的 `AGENTS.md` / `CLAUDE.md` 也会自动加载（可用 `--no-context-files` 关闭）。

---

## License

MIT
