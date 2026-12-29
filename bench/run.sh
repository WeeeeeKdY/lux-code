#!/usr/bin/env bash
#
# bench/run.sh — 跑一轮对照实验（agent × model × task × repeats）。
#
# 每次 run 都是干净的：
#   - 真仓拷贝：cp -a fixture/repo → runs/<task>/<agent>/<model>/<i>/repo（bind mount 到 /work）
#   - 干净 HOME：cp -a bench/home    → runs/.../home（bind mount 到 /home/bench）
#   - 容器 --rm，跑完就没；patch 和日志靠 bind mount 落回宿主机
#
# 任务可以是一轮（fixture/prompt.md），也可以是多轮（fixture/phases/01/prompt.md …）——
# 多轮时每轮一个*新容器*、但共用同一个 HOME 和同一份 repo，所以「上一轮记住的东西」
# 只能靠 HOME 里的持久状态（记忆库 / 会话文件）传下去。任务①就是这么测记忆的。
#
# 用法：
#   bench/run.sh                                   # 默认矩阵（见下面的默认值）
#   AGENTS=lux,pi MODELS=deepseek-v4-pro REPEATS=3 bench/run.sh
#   TASKS=task-01-js-duration bench/run.sh
#
set -euo pipefail

BENCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${IMAGE:-luxbench/agents:1}"
AGENTS="${AGENTS:-lux,pi,pi-ext,claude,codex,opencode}"
MODELS="${MODELS:-deepseek-v4.1-flash,deepseek-v4-pro}"
TASKS="${TASKS:-task-01-js-duration,task-02-py-ledger}"
REPEATS="${REPEATS:-1}"
TIMEOUT="${TIMEOUT:-900}"      # 每个 run（多轮则每轮）的墙钟上限（秒）
CPUS="${CPUS:-4}"
MEMORY="${MEMORY:-4g}"

TOKEN="${MC_CODE_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -f "$HOME/.local/share/mc-code/token" ]; then
	TOKEN="$(cat "$HOME/.local/share/mc-code/token")"
fi
if [ -z "$TOKEN" ]; then
	echo "MC_CODE_TOKEN 没设置（也没有 ~/.local/share/mc-code/token）" >&2
	exit 1
fi

# mc 签发的请求头（X-Working-Dir / X-Client-Version / X-Timestamp / X-Client-Token）。
# 网关没有它们就 400 —— 但它们是凭据，仓库里不存。这里从你自己的 ~/mc-code-relay.py
# 那份兜底值里读出来（或用外部传入的 ANTHROPIC_CUSTOM_HEADERS）。
if [ -z "${ANTHROPIC_CUSTOM_HEADERS:-}" ] && [ -f "$HOME/mc-code-relay.py" ]; then
	ANTHROPIC_CUSTOM_HEADERS="$(
		python3 - "$HOME/mc-code-relay.py" <<'PYEOF'
import re, sys
src = open(sys.argv[1]).read()
m = re.search(r"SIGN_HEADERS_FALLBACK\s*=\s*\{.*?\}", src, re.S)
if m:
    ns = {}
    exec(m.group(0), ns)  # noqa: S102 - 只解析字面量
    for k, v in ns["SIGN_HEADERS_FALLBACK"].items():
        print(f"{k}: {v}")
PYEOF
	)"
fi

# 每个 agent 的非交互调用。
#   lux/pi 用 --mode json 的事件流（里面带 usage）
#   claude 用 --output-format json（一行汇总：usage + total_cost_usd + num_turns）
#   opencode 用 --format json
# claude 的 --dangerously-skip-permissions 是因为它跑在容器里（容器就是边界）。
agent_cmd() {
	case "$1" in
	lux) printf '%s' 'timeout "$TIMEOUT" lux -p "$PROMPT" --mode json --no-session --model "mc-code/$MODEL"' ;;
	pi | pi-ext) printf '%s' 'timeout "$TIMEOUT" pi -p "$PROMPT" --mode json --no-session --model "mc-code/$MODEL"' ;;
	claude) printf '%s' 'ANTHROPIC_BASE_URL=http://127.0.0.1:8791 ANTHROPIC_AUTH_TOKEN="$MC_CODE_TOKEN" ANTHROPIC_MODEL="$MODEL" timeout "$TIMEOUT" claude -p "$PROMPT" --model "$MODEL" --output-format json --dangerously-skip-permissions --max-turns 40' ;;
	opencode) printf '%s' 'timeout "$TIMEOUT" opencode run "$PROMPT" -m "mc-code/$MODEL" --format json' ;;
	codex) printf '%s' 'timeout "$TIMEOUT" codex exec --skip-git-repo-check --json -m "mc-code/$MODEL" "$PROMPT" </dev/null' ;;
	*)
		echo "未知 agent: $1（可选 lux, pi, pi-ext, claude, opencode）" >&2
		exit 1
		;;
	esac
}

# 每个 agent 用哪份 HOME：pi-ext 那份多一个 settings.json（把 lux-extensions 注册进 pi）。
agent_home() {
	case "$1" in
	pi-ext) printf '%s' "$BENCH/home-pi-ext" ;;
	*) printf '%s' "$BENCH/home" ;;
	esac
}

# 网关按 system 里的客户端身份拦请求：opencode 的 "You are opencode…" 直接 400
# （"opencode" 单独出现没事，整个短语才拦）。只给 opencode 开这个改写，别的 agent 不动。
agent_rewrite() {
	case "$1" in
	opencode) printf '%s' "${BENCH_SYSTEM_REWRITE:-You are opencode=>You are a coding agent}" ;;
	*) printf '%s' "${BENCH_SYSTEM_REWRITE:-}" ;;
	esac
}

# 记忆扩展要嵌入模型（23M，默认从 HuggingFace 下）。每次 run 的 HOME 是全新的 →
# 不种的话每个 run 都要重下一遍。从宿主机那份缓存拷进来（不进 git）。
#
# 只种这个 agent 自己的那个配置目录 —— 因为扩展的 agentDir() 是
# 「env → ~/.lux/agent 如果存在 → ~/.pi/agent」，两个都建的话 pi 会解析到 .lux，
# 于是「写的和读的不是同一个库」，什么都存不下（实测：pi-ext 一轮一条记录都没有）。
seed_memory_models() {
	local agent="$1" home="$2"
	local src="$HOME/.lux/agent/memory/models"
	[ -d "$src" ] || return 0
	local dest
	case "$agent" in
	pi-ext) dest="$home/.pi/agent/memory/models" ;;
	*) dest="$home/.lux/agent/memory/models" ;;
	esac
	mkdir -p "$(dirname "$dest")"
	cp -a "$src" "$dest"
}

now_ms() { python3 -c 'import time;print(int(time.time()*1000))'; }

# 一个 fixture 的轮次：有 phases/ 就多轮（每轮一个 prompt.md），否则单轮。
task_prompts() {
	local fixture="$1"
	if [ -d "$fixture/phases" ]; then
		local p
		for p in "$fixture"/phases/*/prompt.md; do
			[ -f "$p" ] && printf '%s\n' "$p"
		done
	else
		printf '%s\n' "$fixture/prompt.md"
	fi
}

IFS=',' read -r -a AGENT_LIST <<<"$AGENTS"
IFS=',' read -r -a MODEL_LIST <<<"$MODELS"
IFS=',' read -r -a TASK_LIST <<<"$TASKS"

for task in "${TASK_LIST[@]}"; do
	fixture="$BENCH/fixtures/$task"
	[ -d "$fixture/repo" ] || {
		echo "没有这个 task: $task" >&2
		exit 1
	}
	test_sh="$(cat "$fixture/test.sh")"
	prompts="$(task_prompts "$fixture")"
	# SWE-bench 题：setuptools_scm 要版本号（快照没 git tag），依赖要 pin（老仓库配新库跑不起来）
	repo_version="$(python3 -c "
import json,sys
try:
    print(json.load(open('$fixture/meta.json')).get('version') or '')
except Exception: print('')
")"
	pins="$(python3 -c "
import json,sys
try:
    d=json.load(open('$BENCH/swe_pins.json'))
    print(' '.join(d.get('$task', [])))
except Exception: print('')
")"
	phases=$(printf '%s\n' "$prompts" | grep -c . || true)

	for agent in "${AGENT_LIST[@]}"; do
		for model in "${MODEL_LIST[@]}"; do
			for i in $(seq 1 "$REPEATS"); do
				run="$BENCH/runs/$task/$agent/$model/$i"
				rm -rf "$run"
				mkdir -p "$run"
				cp -a "$fixture/repo" "$run/repo"
				# 给这份 repo 建自己的 git 基线：否则 git diff 会往上走到 Lux-code 主仓，
				# 打出的是我们自己的改动而不是 agent 的（实测踩过）。
				(
					cd "$run/repo"
					git init -q .
					git add -A >/dev/null 2>&1
					git -c user.name=bench -c user.email=bench@local commit -qm base >/dev/null 2>&1
				)
				cp -a "$(agent_home "$agent")" "$run/home"
				seed_memory_models "$agent" "$run/home"

				echo "▶ $task / $agent / $model #${i}（${phases} 轮）"
				start=$(now_ms)
				: >"$run/agent.log"
				: >"$run/agent.err"
				phase=0
				while IFS= read -r pf; do
					[ -n "$pf" ] || continue
					phase=$((phase + 1))
					prompt="$(cat "$pf")"
					printf '=== luxbench: phase %d (%s) ===\n' "$phase" "$(basename "$(dirname "$pf")")" >>"$run/agent.log"
					container run --rm \
						-v "$run/repo:/work" \
						-v "$run/home:/home/bench" \
						-v "$BENCH/relay/mc-code-relay.py:/relay/mc-code-relay.py:ro" \
						-v "$BENCH/incontainer.sh:/bench/incontainer.sh:ro" \
						-w /work --cpus "$CPUS" --memory "$MEMORY" \
						-e MC_CODE_TOKEN="$TOKEN" \
						-e ANTHROPIC_CUSTOM_HEADERS="$ANTHROPIC_CUSTOM_HEADERS" \
						-e MODEL="$model" \
						-e PROMPT="$prompt" \
						-e TIMEOUT="$TIMEOUT" \
						-e BENCH_SYSTEM_REWRITE="$(agent_rewrite "$agent")" \
					-e MAGPIE_KEY="dummy" \
					-e REPO_VERSION="$repo_version" \
					-e PINS="$pins" \
						-e AGENT_CMD="$(agent_cmd "$agent")" \
						"$IMAGE" bash /bench/incontainer.sh \
						>>"$run/agent.log" 2>>"$run/agent.err" || true
				done <<<"$prompts"
				end=$(now_ms)

				# 判分：在同一个镜像里跑这个 task 的测试（干净容器，不装 agent）
				set +e
				container run --rm \
					-v "$run/repo:/work" -w /work \
					"$IMAGE" bash -lc "$test_sh" >"$run/test.log" 2>&1
				test_rc=$?
				set -e

				# 交付物：agent 改了什么（含新建文件 —— 所以先 add 再 diff --cached）
				(
					cd "$run/repo" || exit 0
					git add -A >/dev/null 2>&1
					git diff --cached >"$run/patch.diff" 2>/dev/null
				) || true

				kind=local; [ -f "$fixture/meta.json" ] && kind=swe
				python3 "$BENCH/normalize.py" extract \
					--agent "$agent" --model "$model" --kind "$kind" \
					--log "$run/agent.log" --err "$run/agent.err" \
					--test-log "$run/test.log" --patch "$run/patch.diff" \
					--wall-ms "$((end - start))" --test-rc "$test_rc" \
					>"$run/metrics.json" || true

				printf '   %s\n' "$(python3 -c "
import json
m=json.load(open('$run/metrics.json'))
t='%s/%s' % (m.get('tests_passed'), m.get('tests_total')) if m.get('tests_passed') is not None else 'n/a'
flags=[f for f in ('touched-tests' if m.get('touched_tests') else '', '' if m.get('usage_reported') else 'no-usage') if f]
print('pass=%s score=%.2f tests=%s in=%s out=%s cache=%s cost=%s wall=%ss tools=%s %s' % (
  'YES' if m.get('test_rc')==0 else 'no', m.get('score',0), t,
  m.get('input'), m.get('output'), m.get('cacheRead'),
  ('\$%.4f' % m['cost']) if m.get('cost') is not None else 'n/a',
  round(m.get('wall_ms',0)/1000), m.get('tool_calls'), ' '.join(flags)))
" 2>/dev/null || echo '(metrics 解析失败，看 agent.log)')"
			done
		done
	done
done

echo
python3 "$BENCH/normalize.py" summary --runs "$BENCH/runs"
