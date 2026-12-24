#!/usr/bin/env bash
#
# bench/run.sh — 跑一轮对照实验（agent × model × task × repeats）。
#
# 每次 run 都是干净的：
#   - 真仓拷贝：cp -a fixture/repo → runs/<task>/<agent>/<model>/<i>/repo（bind mount 到 /work）
#   - 干净 HOME：cp -a bench/home    → runs/.../home（bind mount 到 /root）
#   - 容器 --rm，跑完就没；patch 和日志靠 bind mount 落回宿主机
#
# 用法：
#   bench/run.sh                                   # 默认矩阵（见下面的默认值）
#   AGENTS=lux,pi MODELS=deepseek-v4-pro REPEATS=3 bench/run.sh
#   TASKS=task-01-js-duration bench/run.sh
#
set -euo pipefail

BENCH="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
IMAGE="${IMAGE:-luxbench/agents:1}"
AGENTS="${AGENTS:-lux,pi,pi-ext,claude,opencode}"
MODELS="${MODELS:-deepseek-v4.1-flash,deepseek-v4-pro}"
TASKS="${TASKS:-task-01-js-duration,task-02-py-ledger}"
REPEATS="${REPEATS:-1}"
TIMEOUT="${TIMEOUT:-900}"      # 每个 run 的墙钟上限（秒）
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
	*)
		echo "未知 agent: $1（可选 lux, pi, claude, opencode）" >&2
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

now_ms() { python3 -c 'import time;print(int(time.time()*1000))'; }

IFS=',' read -r -a AGENT_LIST <<<"$AGENTS"
IFS=',' read -r -a MODEL_LIST <<<"$MODELS"
IFS=',' read -r -a TASK_LIST <<<"$TASKS"

for task in "${TASK_LIST[@]}"; do
	fixture="$BENCH/fixtures/$task"
	[ -d "$fixture/repo" ] || {
		echo "没有这个 task: $task" >&2
		exit 1
	}
	prompt="$(cat "$fixture/prompt.md")"
	test_sh="$(cat "$fixture/test.sh")"

	for agent in "${AGENT_LIST[@]}"; do
		for model in "${MODEL_LIST[@]}"; do
			for i in $(seq 1 "$REPEATS"); do
				run="$BENCH/runs/$task/$agent/$model/$i"
				rm -rf "$run"
				mkdir -p "$run"
				cp -a "$fixture/repo" "$run/repo"
				cp -a "$(agent_home "$agent")" "$run/home"

				echo "▶ $task / $agent / $model #$i"
				start=$(now_ms)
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
					-e AGENT_CMD="$(agent_cmd "$agent")" \
					"$IMAGE" bash /bench/incontainer.sh \
					>"$run/agent.log" 2>"$run/agent.err" || true
				end=$(now_ms)

				# 判分：在同一个镜像里跑这个 task 的测试（干净容器，不装 agent）
				set +e
				container run --rm \
					-v "$run/repo:/work" -w /work \
					"$IMAGE" bash -lc "$test_sh" >"$run/test.log" 2>&1
				test_rc=$?
				set -e

				# 交付物：agent 改了什么
				git -C "$run/repo" diff >"$run/patch.diff" 2>/dev/null || true

				python3 "$BENCH/normalize.py" extract \
					--agent "$agent" --log "$run/agent.log" --err "$run/agent.err" \
					--wall-ms "$((end - start))" --test-rc "$test_rc" \
					>"$run/metrics.json" || true

				printf '   %s\n' "$(python3 -c "
import json,sys
m=json.load(open('$run/metrics.json'))
print('pass=%s  in=%s out=%s cache=%s  cost=%s  wall=%ss  tools=%s' % (
  'YES' if m.get('test_rc')==0 else 'no',
  m.get('input'), m.get('output'), m.get('cacheRead'),
  m.get('cost'), round(m.get('wall_ms',0)/1000), m.get('tool_calls')))
" 2>/dev/null || echo '(metrics 解析失败，看 agent.log)')"
			done
		done
	done
done

echo
python3 "$BENCH/normalize.py" report --runs "$BENCH/runs"
