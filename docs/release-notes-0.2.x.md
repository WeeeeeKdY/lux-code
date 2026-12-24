# Lux 近期改动整理（0.2.0 → 0.2.4）

> 时间：2026-12-17 ~ 12-24
> 范围：`lux-code`（引擎 + 启动器）、`lux-extensions`（12 个扩展）、`lux-tui`（TUI 皮肤）、`lux-magpie`（magpie 插件）

一句话：现在 `npm i -g lux-code` 一条命令装完 —— 引擎 + 12 个扩展 + TUI 皮肤，首次运行还会走一遍向导。

---

## 一、现在的版本

| 包 | npm 版本 | 是什么 |
|---|---|---|
| `lux-code` | 0.2.4 | 引擎（vendored pi 1.10.0）+ 启动器 `lux` |
| `lux-extensions` | 0.2.2 | 12 个随包扩展（门禁 / 记忆 / 会话协作 / 子代理 / 统计 / Skill 开关 / Trace / OpenUI / 批注 / 代码图 / magpie…） |
| `lux-tui` | 0.2.0 | TUI 皮肤（页头、页脚、编辑器、工具行） |
| `lux-code-magpie` | 0.1.0 | magpie 侧插件：把 Lux Code 注册成一个 Agent |

安装：

```bash
npm i -g lux-code        # 引擎 + 扩展 + 皮肤一次装好
lux                      # 首次运行会进 init 向导（选装扩展、写 settings.json）
```

---

## 二、装得上：发布与安装链路

这块是这一周最常见的坑，逐条说明。

| 问题 | 原因 | 处理 |
|---|---|---|
| `@lux` scope 不是我们的 | npm scope 属于别人 | 扩展包改名 **`lux-extensions`**（无 scope）；单个扩展开关仍可发 `@weeeeekdy/pi-*` |
| 引擎里扩展是 `file:../extensions-pi` | 源码树里这是故意的（改扩展不用反复 `npm install`），但 npm 会把 `file:` 原样写进 tarball | 新增 `packages/agent/scripts/publish.mjs`：发布**前**临时换成版本号，发完改回；引擎与扩展**同版本**发布，且**先发扩展再发引擎**（引擎锁精确版本，扩展没发就 404） |
| 同事内网 registry 上 `npm i -g lux-code` 报 `ETARGET` | `@openuidev/lang-core` 是强依赖，内网镜像没这个 scope | 改成 `optionalDependencies` + 懒加载，缺了就降级（`render_ui` 返回 `skipped`） |
| 源码安装后 `lux` 起不来 | 引擎 `dist/` 不入库（由 `scripts/vendor.mjs` 打补丁生成） | `package.json` 加 `prepare: node scripts/vendor.mjs`；新增 `bin/ensure-dist.js`，dist 缺失时给人话而不是堆栈；相关动态 import 改成动态解析，避免链接阶段就炸 |
| Linux 终端启动横幅还是 pi 的大 logo | 上游按 Apple Terminal 判断走了「有 logo 的渲染分支」 | 新增 vendor 补丁 `header-logo`：`supportsPiLogo() { return false }`，全部终端统一用 `APP_NAME` 派生字标 |

发布命令（在没有 guard 拦截的环境里）：

```bash
cd packages/extensions-pi && npm publish     # 先扩展
cd packages/agent && node scripts/publish.mjs   # 再引擎（临时改 file: 依赖）
cd packages/agent && node scripts/publish.mjs --dry-run  # 只看会发什么
```

---

## 三、`lux-tui` 0.2.0：TUI 皮肤

`lux-code 0.2.3` 起随包安装，默认开启（`~/.lux/agent/lux-tui.json`）。

### 1. 页头七版式

| 版式 | 样子 | 说明 |
|---|---|---|
| **a 单位标**（默认） | 盒子 + 单位标 | 最完整，左侧 `◢▘` |
| **b 光带** | 顶部细条带 | 轻一点 |
| **c 照度计** | `▁▂▃▅▇ EV 23%` | 五根刻度柱 |
| **d 紧凑** | `█▓▒░ lux · 0.2.4 · 模型 · 思考` | 单行，省屏 |
| **e 双线框** | `╔═╗` 双线 | 重框 |
| **f 极简** | 一行不带装饰 | 极简 |
| **g 竖条** | 左侧一列 `▌` | 竖向占位小 |

### 2. 配色八套

`lux`（默认）/ `pixel` / `cyberpunk` / `synthwave` / `neon` / **`mono`** / **`ocean`** / **`sakura`**

（后三套这次新增；用 `scripts/gen-themes.mjs` 按基色派生整套 56 个 color token 的 JSON）

### 3. 字段高亮色 + 字段图标

五个字段各有自己的语义色，并且**每套配色都派生一套**：

| 字段 | 语义 token |
|---|---|
| 工作区 cwd | `mdLink` |
| 分支 branch | `success` |
| 模型 model | `accent` |
| 思考档 thinking | `thinkingOff` … `thinkingMax`（七档，按配色派生） |
| token 用量 | `mdHeading`，≥80% 转 `error` |

字段图标（`▸ ⎇ ◈ ◐`）可选开关 `icons`，**和字段同一个高亮色**。

> 一个 bug：图标一开始是灰色的 —— `fieldIcon()` 用 `dim` 上色，调用方又整体套了一层字段色，看着就像没颜色。现在 `fieldIcon()` 只返回字形，由调用方连文字一起上色（顺带消掉了双层转义）。

### 4. context 用量条：每版式一种画法

之前 d/e/f/g 都 fallback 到 a 的方块条，现在各画各的（同一个 23%）：

| 版式 | 用量条 |
|---|---|
| a 单位标 | `██░░░░░░░░ 46.2k/204.8k 23%` 方块条 |
| b 光带 | `━━──────── 46.2k/204.8k 23%` 由暗到亮四段 |
| c 照度计 | `▁▂▃▅▇ 46.2k/204.8k 23%` 五根柱子固定 `▁▂▃▅▇`，点亮几根 = 用量 |
| d 紧凑 | `█▉░░░░░░ 46.2k/204.8k 23%` 八分块细带（8 格） |
| e 双线框 | `▰▰▱▱▱▱▱▱▱▱ 46.2k/204.8k 23%` 实心/空心平行四边块 |
| f 极简 | `46.2k/204.8k 23%` 不画条，只留数字 |
| g 竖条 | `▌▌││││││││ 46.2k/204.8k 23%` 竖条 |

> 又一个 bug：照度计原来「亮的那几根用 `▁▂▃▅▇`、剩下的补 `▁`」→ 用量 23% 时点亮 1 根，结果五个都是 `▁`，完全没有高度差。现在柱子**固定** `▁▂▃▅▇`，只用亮/暗表示点亮了几根。

### 5. token 账目行（可选，默认关）

页脚最上面多一行：

```
↑ 530M (U 76M + R 454M) │ ↓ 292k │ ▤ 85.7% │ $ 0.123
```

| 段 | 含义 |
|---|---|
| `↑ 530M (U 76M + R 454M)` | 输入总 = 未命中缓存 **U** + 命中缓存 **R** |
| `↓ 292k` | 输出 token |
| `▤ 85.7%` | 缓存命中率 = R / 输入总 |
| `$ 0.123` | 这一局累计花费 |

数据来自每轮 `agent_end` 的 `usage`，在会话内累加。开关：`/lux-tui usage on|off`，或设置面板那一行，或 `lux-tui.json` 的 `"usageStats": true`。

### 6. 其它修复

| 问题 | 原因 / 处理 |
|---|---|
| 页头完全不显示 | `setExtensionHeader()` 有 `if (!this.builtInHeader) return;` 守卫，而 `InteractiveMode` 晚于 `session_start` 建立 → 改成 `headerFactory` + 多档延迟重试，`headerLive` 提前停；`LUX_TUI_DEBUG=1` 才写日志 |
| 一次工具调用画两个 `▍` | 结果行也画了标记 → 标记幂等（Symbol 标记），结果行只缩进、不再画 |
| 行超宽时标尺被丢掉 | `fitLine` 从尾部丢段并加 `…`，同时保护右侧的状态段 |
| 每轮 telemetry | `⟐ tok/s · TTFT · 时长 · in X (cache Y) · out Z · $`，`agent_end` 后写 `aboveEditor` widget |

配置（`~/.lux/agent/lux-tui.json`）：

```json
{ "enabled": true, "style": "a", "theme": "lux", "applyEngineTheme": true, "icons": true, "usageStats": false }
```

其它环境：`LUX_TUI_DIR`（JSON / 本地预览）、`LUX_TUI_DEBUG=1`。

面板：`/lux-tui`（左右改值）；命令行：`/lux-tui style f`、`/lux-tui theme ocean`、`/lux-tui icons off`、`/lux-tui usage on`、`/lux-tui status`。

---

## 四、引擎侧：能力改进

### 1. 评估项落地（#1a / #2 / #3 / #5 / #6）

| 项 | 内容 | 落地 |
|---|---|---|
| **#1a** 上下文 | 让模型知道**会话原文在哪**，压缩后能按需回查而不是瞎猜 | `sessions` 扩展在 `before_agent_start` 往 `appendSystemPrompt` 加一行：会话原文路径（`$PI_SESSION_FILE`）+ 用 `rg`/`jq` 查的具体做法；`--no-session` 时不加 |
| **#2** 重复调用 | 同一个工具同一组参数反复调（模型卡住）| `src/guard/repeat.ts`：按进程计数，累计到阈值拦一次、拦完清零；默认**关**，`guard.json` 的 `repeatLimit`（示例 10）；`MODE=off` 时这根保险丝仍生效 |
| **#3** 事件 schema | 给对外的会话事件一个稳定契约 | `packages/agent/bin/runtime/event-schema.js`：`canonicalKind` / `decorateEvent` / `sessionStatusEvent` / `nextSessionStatus`；`session-runtime.js` 发 `turn_start`（带 `spanId`）、`turn_done`（`stop_reason`）、`session_status`；状态机 `idle → running → idle/completed/failed`；`lux-serve.js` 的 `/sessions` 带 `running`/`status`，新增 `GET /sessions/:id/state`。只加字段不改 `type`（兼容） |
| **#5** workflow | 主模型挂了怎么办；节点能不能自己开子代理 | 节点新增 `fallbackModels`（按序重跑，被中止不重试）、`allowSubagent`、`subagentModel`；修 `piBinary()` 的判断顺序（显式覆盖 → `WORKFLOW_AGENT_COMMAND` → 品牌推断）；新增 `tests/subagent.test.ts`、`workflow/test/fallback.e2e.mjs` |
| **#6** 记忆 10 年量级 | 长期跑下去记忆库会多大 | 阶段 0：`loadStoreCached()` 按 `ino+size+mtime` 签名缓存（`/memory stats` 显示命中数）；阶段 1：`archiveStore` 的 `maxActive`（默认 2000），按冷度 `max(lastHitAt, createdAt)` 砍、`minAgeDays` 保护。结论：活跃库封顶 ~8MB，归档 ~190MB 量级，不需要 SQLite |

### 2. 记忆：嵌入模型可配置

以前换模型要手工重建向量库。现在 `<agentDir>/memory.json`：

```json
{ "embedModel": "Xenova/bge-small-zh-v1.5", "embedDtype": "fp32", "embedPooling": "mean" }
```

- 优先级：env > 文件 > 默认；`"off"` 关掉向量（只留 BM25）
- 换模型自动整库重建（`reembedStore` 先写 tmp 再 rename，`embedFn` 可注入便于测试）
- 维度不一致**不再抹库**（记 `embedModel` / `staleDim`），`/memory model` 看当前模型，`/memory reembed` 手动重建

### 3. magpie 网关可配置

以前得靠环境变量。现在 `~/.lux/agent/magpie.json`（env → 文件 → 默认），`models` 支持 `prefix*` 白名单；`/magpie status|url|key|models|reload`。

### 4. 其它

- **首次运行向导**：上游 `shouldRunFirstTimeSetup` 被 `!isOfficialDistribution` 挡住 → 在 bin 层自己判「没有 settings.json + 无参数 + TTY」时跑 `init.ts`（含 12 个扩展选装）。
- **skills-policy 全局禁用**：`<agentDir>/skills.json` 与 workspace 的 `.lux/skills.json` 取并集。
- **paseo-browser**：`browser_new_tab` 超时原来被当成成功 → 判 `structuredContent.ok` 并重试。
- **extensions-pi README**：新建，列出 12 个扩展 + 配置 + env；根 README 中英同步补「随包扩展 / Workflow / 环境变量 / 开发与测试 / 文档」。

---

## 五、新仓库：`lux-magpie`

magpie（网关）的 Agent 插件 —— 在 magpie 里把 Lux Code 当作一个 Agent 用：

- `lux-code.agent.js`：agent id `lux-code`、可执行 `lux`、配置 `~/.lux/agent/models.json`，`connect()` 写 `providers.magpie`
- 图标：`lux-logo.svg`（矢量）+ `icon.png` 兜底；`lux-social-banner.svg/.png`
- 单测 `lux-code.test.mjs`、README/LICENSE
- 已发 `lux-code-magpie@0.1.0`

（旧的 `@weeeeekdy/pi-magpie` 已 deprecate —— 方向是「magpie 里跑 Lux」，不是在 Lux 里读网关。后者能力保留在 `lux-extensions` 的 `magpie` 扩展里。）

---

## 六、命令速查

| 命令 | 作用 |
|---|---|
| `/lux-tui` | 面板：版式 / 配色 / 图标 / token 账目 / 启用 |
| `/guard [status\|audit]` | 门禁状态与审计 |
| `/memory [stats\|list\|search\|add\|archive\|model\|reembed]` | 长期记忆 |
| `/sessions` | 跨会话协作 |
| `/skills [list\|off\|on] [-g]` | skill 开关 |
| `/stats` | 成本统计 |
| `/magpie [status\|url\|key\|models\|reload]` | magpie 网关 |
| `/trace [upload]` | trace 记录 / 上传 |

配置目录 `~/.lux/agent/`：`settings.json`、`models.json`、`guard.json`、`memory.json`、`magpie.json`、`lux-tui.json`、`skills.json`、`themes/`。

---

## 七、测试

| 位置 | 怎么跑 |
|---|---|
| `packages/extensions-pi` | `bun tests/*.test.ts`（10 个文件，guard 72 组断言、magpie 57、skills-policy 58、paseo-browser 37、init-extensions 29、t3-browser 22、subagent 5 组…） |
| `lux-tui` | `bun tests/lux-tui.test.ts`（70 条断言） |
| `packages/extensions/workflow` | `tsc -p tsconfig.json && npm test`（e2e 用假 agent） |
| `packages/agent` | `node test/*.test.mjs` |

---

## 八、已知限制 / 待办

- **内网机器缺 `fd`/`rg`**：每次启动会尝试下载（`fd not found. Downloading...`）。可 `apt-get install -y fd-find ripgrep`，或把二进制放 `~/.lux/agent/bin/fd`；`PI_OFFLINE=1` 只是压掉提示。
- **TUI 皮肤只有 lux 版**：Lyu-code 没同步（`lux-tui` 是 lux 品牌包名）；要做 `lyu-tui` 才能给 Lyu 用。
- **发布被 guard 拦**：`npm publish` 在 guard 的 `publish` 规则下需要人工确认，所以发布这一步通常是人工跑的（脚本会先 dry-run）。
- **`lux-desktop`（Paseo 白牌）没在这次文档范围内**。
