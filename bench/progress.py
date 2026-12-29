#!/usr/bin/env python3
"""bench 进度：完成了几道 / 正在跑哪个 / 累计花了多少 token。

    python3 bench/progress.py            # 一次快照
    python3 bench/progress.py --watch 20 # 每 20 秒刷新一次

（另两个查看方式：`tail -f /tmp/sweb-run1.log` 看实时日志；
  `python3 bench/normalize.py summary --runs bench/runs` 看结果表。）
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
RUNS = os.path.join(HERE, "runs")
PICKS = os.path.join(HERE, "picks.json")

AGENTS = ["lux", "pi", "claude", "codex", "opencode"]
MODELS = ["deepseek-v4.1-flash", "glm-5.3-flash"]

# 只有 gold 自检通过的题才会真跑（picks.json 里还有未验的替补）
VERIFIED = [
    "pytest-dev__pytest-11143",
    "pytest-dev__pytest-9359",
    "mwaskom__seaborn-3010",
    "mwaskom__seaborn-2848",
    "pylint-dev__pylint-7993",
    "pallets__flask-4992",
]


def running() -> list[str]:
    out = subprocess.run(["pgrep", "-fl", "bench/run.sh"], capture_output=True, text=True).stdout
    return [l for l in out.splitlines() if l.strip()]


def snapshot() -> None:
    picks = VERIFIED
    done: dict[tuple[str, str, str], dict] = {}
    for task in picks:
        for agent in AGENTS:
            for model in MODELS:
                p = os.path.join(RUNS, task, agent, model, "1", "metrics.json")
                if os.path.isfile(p):
                    try:
                        done[(task, agent, model)] = json.load(open(p))
                    except Exception:
                        pass

    total = len(picks) * len(AGENTS) * len(MODELS)
    print(f"SWE-bench 进度：{len(done)} / {total} rollout（{len(picks)} 题 × {len(AGENTS)} 组 × {len(MODELS)} 模型）")
    print(f"bench/run.sh：{'在跑' if running() else '没在跑'}")

    if done:
        ti = sum(m.get("input", 0) for m in done.values())
        to = sum(m.get("output", 0) for m in done.values())
        tc = sum(m.get("cacheRead", 0) for m in done.values())
        print(f"累计 token：input {ti:,} / output {to:,} / cacheRead {tc:,}")
        passed = sum(1 for m in done.values() if m.get("passed"))
        print(f"已判分通过：{passed} / {len(done)}")

    # 每个模型 -> 每道题 -> 5 组的通过情况
    print()
    for model in MODELS:
        rows = [(t, a) for (t, a, mm) in done if mm == model]
        if not rows:
            continue
        print(f"— {model}")
        print(f"  {'task':30s} " + "".join(f"{a:>9s}" for a in AGENTS))
        for task in picks:
            cells = []
            any_done = False
            for a in AGENTS:
                m = done.get((task, a, model))
                if not m:
                    cells.append("        -")
                    continue
                any_done = True
                if m.get("passed"):
                    cells.append(f"      {'OK':>2s}")
                else:
                    cells.append(f"   {m.get('score', 0):.2f}✗")
            if any_done:
                print(f"  {task:30s} " + "".join(cells))

    log = "/tmp/sweb-run1.log"
    if os.path.isfile(log):
        tail = [l for l in open(log, errors="replace").read().splitlines() if l.strip()][-1:]
        if tail:
            print(f"\n正在跑：{tail[0]}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--watch", type=int, default=0, metavar="SEC")
    args = ap.parse_args()
    if not args.watch:
        snapshot()
        return
    while True:
        os.system("clear")
        snapshot()
        print(f"\n（每 {args.watch}s 刷新，Ctrl-C 退出）")
        time.sleep(args.watch)


if __name__ == "__main__":
    sys.exit(main())
