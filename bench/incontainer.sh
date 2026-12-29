#!/usr/bin/env bash
# 容器内：建一个非 root 用户 → 起 mc-code relay → 以该用户跑 agent。
#
# 为什么要非 root：claude code 明确拒绝在 root/sudo 下用 --dangerously-skip-permissions
# （"cannot be used with root/sudo privileges"）。既然容器本身就是边界，给它一个普通用户
# 最省事，也顺带让所有 agent 的权限模型一致。
set -u

id bench >/dev/null 2>&1 || useradd -m -u 1001 -s /bin/bash bench
mkdir -p /home/bench
chown -R bench:bench /work /home/bench 2>/dev/null || true

python3 /relay/mc-code-relay.py >/tmp/relay.log 2>&1 &
relay=$!
for _ in $(seq 1 60); do
	(exec 3<>/dev/tcp/127.0.0.1/8791) 2>/dev/null && {
		exec 3>&- 3<&-
		break
	}
	sleep 0.25
done

# SWE-bench 题：让 agent 能在容器里跑这个 repo 的测试（pip install -e . + 依赖 pin）。
# 不做的话 agent 没法迭代验证 —— 它只能"盲改"。
if [ -n "${REPO_VERSION:-}" ] && [ -f /work/setup.py -o -f /work/pyproject.toml ]; then
	python3 -m pip install -q --break-system-packages setuptools-scm flit_core 2>/dev/null || true
	[ -n "${PINS:-}" ] && python3 -m pip install -q --break-system-packages $PINS 2>/dev/null || true
	(cd /work && SETUPTOOLS_SCM_PRETEND_VERSION="$REPO_VERSION" \
		python3 -m pip install -q --break-system-packages --no-build-isolation -e . 2>/dev/null) || true
fi

set +e
runuser -u bench -- env \
	HOME=/home/bench \
	MC_CODE_TOKEN="$MC_CODE_TOKEN" \
	MODEL="$MODEL" \
	PROMPT="$PROMPT" \
	TIMEOUT="$TIMEOUT" \
	bash -lc "$AGENT_CMD"
rc=$?
echo "=== luxbench: agent rc=$rc ===" >&2
kill "$relay" 2>/dev/null
exit "$rc"
