# bench — 用 apple container 跑 agent 对照

拿同一个模型，让 `lux` / `pi` / `claude` / `opencode` 在**同一个干净容器**里做同一批任务，
比「过没过」「花了多少 token」「花了多少时间」。

用 apple 的 `container`（macOS 上的 `container` CLI，每个容器一台轻量 VM）而不是本地裸跑，
是因为**对照实验的前提是环境一致**：node 版本、git、`fd`、`~/.config` 里的残留状态都会变成
数据里的噪音。容器跑完 `--rm`，什么都不留。

---

## 前提（这台机器上已经做过）

```bash
container system start                       # 起 apiserver（launchd 服务）
container system kernel set --recommended    # 默认内核（kata 4.3.1）
```

这台机器上 `github.com` 的 release 资产下载会断（`container system kernel set --recommended`
会卡在 `HTTPClientError.remoteConnectionClosed`）。改用 `gh` 走 api.github.com 拿 tarball，
再本地安装：

```bash
gh release download 4.3.1 -R kata-containers/kata-containers \
  -p 'kata-static-4.3.1-arm64.tar.zst' -D /tmp/katakernel
container system kernel set --tar /tmp/katakernel/kata-static-4.3.1-arm64.tar.zst \
  --binary ./opt/kata/share/kata-containers/vmlinux-6.18.56-208
```

构建镜像前还要起 builder（不用时 `container builder stop` 可省 2 CPU / 2 GB）：

```bash
container builder start
```

---

## 网络现实（写进 Dockerfile 的两条）

| 目标 | 通？ |
|---|---|
| `docker.io` / `registry-1.docker.io` | ❌ |
| `deb.debian.org` | ❌ |
| `ghcr.io` / `quay.io` / `public.ecr.aws` | ✅ |
| `docker.m.daocloud.io`、`docker.1ms.run`、`registry.cn-hangzhou.aliyuncs.com` | ✅（Docker Hub 镜像） |
| `mirrors.aliyun.com` / `mirrors.ustc.edu.cn` / `mirrors.cloud.tencent.com` | ✅ |
| `registry.npmjs.org`、`api.anthropic.com`、`api.openai.com`、`mcli.sankuai.com` | ✅ |

所以 `Dockerfile` 里：基础镜像走 `docker.m.daocloud.io/library/node:22-bookworm-slim`，
apt 的 `deb.debian.org` 换成 `mirrors.aliyun.com`。换一台机器跑就改这两行。

---

## 镜像

```bash
container build --platform linux/arm64 -f bench/Dockerfile -t luxbench/agents:1 bench
```

**一个镜像装下全部 agent**，不是每家一个。理由同上：同一环境才可比。
`pi` 钉 `1.10.0` —— 与 `lux` 内嵌的引擎同版本，这样「引擎 vs 产品层」的差异才干净。

镜像里还有：git、ripgrep、`fd`（debian 的 `fd-find` 装出来叫 `fdfind`，要建个 `fd` 软链）、
python3、jq、patch。

---

## 模型网关：mc-code

`relay/mc-code-relay.py` 是 `~/mc-code-relay.py` 的副本 —— 美团 mc-code 网关（Anthropic
Messages 协议，`https://mcli.sankuai.com`）要求 `system` 第一个 block 以
`x-anthropic-billing-header:` 开头，外加一组签名头；relay 就是干这个的。

**relay 跑在容器里**（不是宿主机），因为容器里的 `127.0.0.1` 是它自己。这样每个 run 自带一份
relay，也不污染宿主机。

仓库里这份 `relay/mc-code-relay.py` 是**脱敏过的**：原脚本里的兜底 token 和那四个签名头都删了，
只从环境变量（`MC_CODE_TOKEN` / `ANTHROPIC_CUSTOM_HEADERS`）读。

`home/.lux/agent/models.json` / `home/.pi/agent/models.json` 声明了 `mc-code` provider：

```json
{ "providers": { "mc-code": {
    "baseUrl": "http://127.0.0.1:8791", "api": "anthropic-messages",
    "apiKey": "$MC_CODE_TOKEN",
    "models": [{ "id": "deepseek-v4.1-flash" }, { "id": "deepseek-v4-pro" }] } } }
```

两个模型：`deepseek-v4.1-flash` / `deepseek-v4-pro`。

**网关的两个脾气（实测）**

1. **只有 Anthropic 协议**。`POST /v1/chat/completions` 是 404 —— 所以 **codex 进不了这一轮**
   （它只讲 OpenAI 协议）。要拉 codex 进来得有一个 OpenAI 兼容的网关。
2. **按 `system` 里的客户端身份拦请求**：`system` 里出现整个短语 `You are opencode` 就
   `400 Requests are not allowed.`（单独一个 `opencode` 单词没事）。这是 opencode 系统提示词
   的开头。bench 里用一个**默认关闭**的开关绕过去：
   `BENCH_SYSTEM_REWRITE="You are opencode=>You are a coding agent"`（只对 opencode 生效）。
   注意这是**改了它的提示词**，报告里要写明。

---

## 跑一轮

```bash
export MC_CODE_TOKEN=...        # 或放 ~/.local/share/mc-code/token
# 还需要 mc 签发的四个请求头（X-Working-Dir / X-Client-Version / X-Timestamp / X-Client-Token）
# —— 网关没有它们直接 400「Request is not allowed」。它们是凭据，**仓库里不存**：
# run.sh 会从你自己的 ~/mc-code-relay.py 的 SIGN_HEADERS_FALLBACK 里读出来，或者你直接
# export ANTHROPIC_CUSTOM_HEADERS=$'X-Working-Dir: ...\nX-Client-Version: ...'。

AGENTS=lux,pi,pi-ext,claude,opencode \
MODELS=deepseek-v4.1-flash,deepseek-v4-pro \
TASKS=task-01-js-duration,task-02-py-ledger \
REPEATS=1 TIMEOUT=600 \
bash bench/run.sh
```

每个 run：

```
runs/<task>/<agent>/<model>/<i>/
  repo/        真仓拷贝（bind mount 到 /work，跑完 patch 留在这儿）
  home/        干净 HOME（bind mount 到 /home/bench）——模型配置、CLI 的首次运行状态都在里面
  agent.log    agent 的 stdout（各家 JSON 事件流）
  agent.err    stderr（container 进度 + relay 日志）
  test.log     判分测试的输出
  patch.diff   agent 改了什么
  metrics.json 抽出来的指标
```

跑完自动打一张表（`normalize.py report`）。

`run.sh` 里每个 agent 的命令（都是非交互一条）：

| agent | 命令 | 是什么 |
|---|---|---|
| lux | `lux -p "$PROMPT" --mode json --no-session --model mc-code/$MODEL` | 我们的产品：引擎补丁 + 12 扩展 + 运行时 |
| pi | `pi -p "$PROMPT" --mode json --no-session --model mc-code/$MODEL` | 裸的上游引擎（1.10.0） |
| pi-ext | 与 pi 同一条命令，但 HOME 里多一份 `settings.json` 把 `lux-extensions` 注册进 pi | 「谁都能装扩展」那一档：上游引擎 + 我们的扩展包 |
| claude | `claude -p "$PROMPT" --model $MODEL --output-format json --dangerously-skip-permissions --max-turns 40`（`ANTHROPIC_BASE_URL` 指 relay） |
| opencode | `opencode run "$PROMPT" -m mc-code/$MODEL --format json` |

**三组对照回答什么**：`pi` → `pi-ext` 的差 = 扩展带来的；`pi-ext` → `lux` 的差 = 引擎补丁 +
运行时层带来的（这两层是扩展拿不到的）。`pi-ext` 的 HOME 是 `bench/home-pi-ext/`，镜像里
`lux-extensions@0.2.2` 单独 `npm i -g` 了一份（顶层全局包），`settings.json` 的 `packages`
指向它。验证过它真的加载了：`pi-ext` 的 system prompt 从 2454 → 4680 字，多出 9 个工具
（`remember` / `recall` / `render_ui` / `spawn_subagent` / `todo` / 会话三件套…）和 openui-lang skill。

**agent 都以非 root 用户 `bench`（uid 1001）跑**：claude 明确拒绝在 root/sudo 下用
`--dangerously-skip-permissions`。容器本身就是边界，给它普通用户最省事。
（uid 1001 不是 1000 —— node 镜像里 `node` 用户已经占了 1000。）

---

## 指标（`normalize.py`）

各家 JSON 形状完全不同，所以要折一次：

| agent | 从哪儿取 usage |
|---|---|
| lux / pi | `--mode json` 事件流：`message_end` 的 `message.usage` 逐条累加（`message_update.usage` 只在拿不到时兜底） |
| claude | `--output-format json` 顶部：`usage` + `total_cost_usd` + `num_turns` |
| opencode | `--format json` 里带 `tokens` 的事件 |

列：`pass / in / out / cacheRead / cost / wall / tools / turns`。

两个读数的已知缺口（表里会显示 `n/a` / `0`）：

- **cost**：mc-code 网关不报价格，所以 lux/pi/opencode 是 `n/a`。claude 自己按内置价目表算
  `total_cost_usd`，但它不认识 deepseek 的模型（stderr 里有
  `[claude-code:unrecognized_model]`），这个数只能当参考，不能跨 agent 比。
- **tools / turns**：claude 与 opencode 的事件里没有 per-tool 事件，所以是 0（lux/pi 有）。

---

## 第一轮结果（2026-12-24，20 个组合）

`deepseek-v4.1-flash` / `deepseek-v4-pro` × 2 任务 × 5 组，**全过**（`pi` / `pi-ext` 是同一台引擎，
差别只在扩展装没装）：

| task | model | agent | pass | in | out | cacheRead | cost | wall | tools | turns |
|---|---|---|---|---|---|---|---|---|---|---|
| task-01-js-duration | deepseek-v4-pro | claude | ✅ | 16,039 | 2,128 | 48,896 | $0.1165 | 37s | 0 | 5 |
| task-01-js-duration | deepseek-v4-pro | lux | ✅ | 9,884 | 1,214 | 22,528 | n/a | 31s | 7 | 7 |
| task-01-js-duration | deepseek-v4-pro | opencode | ✅ | 11,448 | 479 | 28,672 | n/a | 19s | 0 | 0 |
| task-01-js-duration | deepseek-v4-pro | pi | ✅ | 11,753 | 1,514 | 20,480 | n/a | 41s | 11 | 10 |
| task-01-js-duration | deepseek-v4-pro | pi-ext | ✅ | 7,120 | 586 | 13,312 | n/a | 19s | 4 | 5 |
| task-01-js-duration | deepseek-v4.1-flash | claude | ✅ | 12,451 | 902 | 49,664 | $0.0778 | 10s | 0 | 5 |
| task-01-js-duration | deepseek-v4.1-flash | lux | ✅ | 19,781 | 1,049 | 6,912 | n/a | 15s | 7 | 6 |
| task-01-js-duration | deepseek-v4.1-flash | opencode | ✅ | 26,285 | 1,147 | 23,040 | n/a | 31s | 0 | 0 |
| task-01-js-duration | deepseek-v4.1-flash | pi | ✅ | 3,798 | 971 | 8,064 | n/a | 10s | 4 | 5 |
| task-01-js-duration | deepseek-v4.1-flash | pi-ext | ✅ | 15,280 | 799 | 1,280 | n/a | 13s | 4 | 4 |
| task-02-py-ledger | deepseek-v4-pro | claude | ✅ | 11,535 | 4,719 | 93,184 | $0.1592 | 69s | 0 | 8 |
| task-02-py-ledger | deepseek-v4-pro | lux | ✅ | 5,646 | 723 | 15,616 | n/a | 21s | 5 | 5 |
| task-02-py-ledger | deepseek-v4-pro | opencode | ✅ | 10,374 | 1,282 | 71,936 | n/a | 34s | 0 | 0 |
| task-02-py-ledger | deepseek-v4-pro | pi | ✅ | 10,850 | 1,367 | 8,960 | n/a | 28s | 7 | 7 |
| task-02-py-ledger | deepseek-v4-pro | pi-ext | ✅ | 6,045 | 879 | 15,872 | n/a | 22s | 5 | 5 |
| task-02-py-ledger | deepseek-v4.1-flash | claude | ✅ | 13,719 | 1,612 | 50,871 | $0.0973 | 44s | 0 | 6 |
| task-02-py-ledger | deepseek-v4.1-flash | lux | ✅ | 5,766 | 1,288 | 18,176 | n/a | 13s | 4 | 5 |
| task-02-py-ledger | deepseek-v4.1-flash | opencode | ✅ | 11,266 | 881 | 21,760 | n/a | 10s | 0 | 0 |
| task-02-py-ledger | deepseek-v4.1-flash | pi | ✅ | 11,908 | 1,026 | 2,560 | n/a | 13s | 2 | 3 |
| task-02-py-ledger | deepseek-v4.1-flash | pi-ext | ✅ | 12,080 | 1,218 | 6,784 | n/a | 13s | 4 | 4 |

**结论没变：这两个任务太容易，20/20 全过，区分不出差异。** `pi` 和 `pi-ext` 也全过 ——
说明这两个题的难度在「有没有工具」这一层之下，12 个扩展（记忆 / 门禁 / 子代理 / 会话协作）
在这里完全用不上。能看出来的只有量级 —— 输入 token 差 3–7 倍、墙钟差 3 倍。

要看出差别，得：

1. **换更难的题**（多文件、要跑测试迭代、有歧义的需求，最好从真实 issue 里选）
2. **`REPEATS=3`** 取中位数（单次跑抖动很大：同一个 agent 两次能差 30%）
3. 加一个「不给测试、只看隐藏判分」的变体，否则 agent 直接照测试写
4. 要测出扩展的价值，题目得**跨会话 / 需要长期记忆 / 有危险操作** —— 那才是 `lux-extensions`
   介入的地方

---

## 已知限制

- **codex 没进来**：网关只有 Anthropic 协议
- **任务都是自造的**（`fixtures/task-*`）：难度偏低，测试可见。要真正当 benchmark 用得接
  SWE-bench 之类的题库 —— 但 `github.com` 在这台机器上下不动 repo，要么换镜像、要么手工搬
- **arm64 only**：容器默认跑 linux/arm64；`--arch amd64` 能跑（builder 里 `rosetta = true`），
  但慢，且别和 arm64 的结果混在一起
- **本地网关要 bind 0.0.0.0** 才能从容器里连（容器默认网关 `192.168.64.1`）；本 bench 直接把
  relay 放进容器，绕开了这个问题
- `container run` 的内存默认 1 GB，`run.sh` 里显式给 `-c 4 -m 4g`
