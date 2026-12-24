#!/usr/bin/env python3
"""把各家 agent 的输出折成同一组指标。

为什么需要它：五个 agent 的 JSON 输出形状完全不同 ——
  lux / pi   `--mode json`  ：事件流，每行一个事件，usage 在 message_end / message_update 上
  claude     `--output-format json`：一行汇总，顶部就是 usage + total_cost_usd + num_turns
  opencode   `--format json`：事件流，字段名各家不一
所以这里做两件事：`extract` 抽一组标准指标，`report` 把整轮结果打成表。

用法：
    normalize.py extract --agent lux --log agent.log --err agent.err \
                         --wall-ms 12345 --test-rc 0      # → 一行 JSON（stdout）
    normalize.py report --runs bench/runs                 # → markdown 表
"""

from __future__ import annotations

import argparse
import json
import os
import sys


def num(v) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0.0


def cost_of(usage: dict) -> float:
    """usage.cost 可能是数字，也可能是 {input,output,cacheRead,cacheWrite,total}。"""
    c = usage.get("cost")
    if isinstance(c, (int, float)):
        return float(c)
    if isinstance(c, dict):
        return num(c.get("total")) or sum(
            num(c.get(k)) for k in ("input", "output", "cacheRead", "cacheWrite")
        )
    return 0.0


def blank() -> dict:
    return {
        "input": 0.0,
        "output": 0.0,
        "cacheRead": 0.0,
        "cacheWrite": 0.0,
        "cost": 0.0,
        "turns": 0,
        "tool_calls": 0,
        "reported": False,   # 有没有解析到任何 usage
    }


def add_usage(m: dict, usage: dict) -> None:
    m["input"] += num(usage.get("input") if "input" in usage else usage.get("input_tokens"))
    m["output"] += num(usage.get("output") if "output" in usage else usage.get("output_tokens"))
    m["cacheRead"] += num(usage.get("cacheRead") if "cacheRead" in usage else usage.get("cache_read_input_tokens"))
    m["cacheWrite"] += num(
        usage.get("cacheWrite") if "cacheWrite" in usage else usage.get("cache_creation_input_tokens")
    )
    m["cost"] += cost_of(usage)
    m["reported"] = True


def json_lines(text: str):
    """逐行扫 JSON 对象；非 JSON 行（banner、进度条）直接跳过。"""
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            obj = json.loads(line)
        except Exception:
            continue
        if isinstance(obj, dict):
            yield obj


def extract_lux_like(text: str) -> dict:
    """lux / pi 的 --mode json 事件流。

    usage 是「每个 assistant 响应累计」的，所以按 message_end 一条一条加起来才对；
    message_update 上的 usage 是流式过程中的累计值，只在拿不到 message_end 时兜底。
    """
    m = blank()
    per_message: list[dict] = []
    last_seen: dict | None = None
    for obj in json_lines(text):
        t = obj.get("type")
        u = obj.get("usage")
        if isinstance(u, dict) and u:
            last_seen = u
        if t == "message_end":
            msg = obj.get("message") or {}
            mu = msg.get("usage")
            if isinstance(mu, dict) and mu:
                per_message.append(mu)
        elif t == "tool_execution_start":
            m["tool_calls"] += 1
        elif t == "turn_end":
            m["turns"] += 1
    for u in per_message:
        add_usage(m, u)
    if not per_message and last_seen:
        add_usage(m, last_seen)
    return m


def extract_claude(text: str) -> dict:
    """claude -p --output-format json：整体是一个 JSON 对象（type=result）。"""
    m = blank()
    result = None
    for obj in json_lines(text):
        if obj.get("type") == "result" or "total_cost_usd" in obj:
            result = obj
    if not result:
        return m
    u = result.get("usage") or {}
    if isinstance(u, dict):
        add_usage(m, u)
    if result.get("total_cost_usd") is not None:
        # 覆盖 usage.cost（claude 自己算的账更准）
        m["cost"] = num(result.get("total_cost_usd"))
    m["turns"] = int(num(result.get("num_turns")))
    # claude 的 usage 是整轮汇总，没有 per-tool 事件
    return m


def extract_opencode(text: str) -> dict:
    """opencode --format json：事件流。字段名不稳定，凡是带 token 计数的都收。"""
    m = blank()
    for obj in json_lines(text):
        # 常见形状：{"type":"step_finish","part":{"tokens":{"input":..,"output":..,"cache":{"read":..}}}}
        part = obj.get("part") if isinstance(obj.get("part"), dict) else obj
        tokens = part.get("tokens") or part.get("usage") if isinstance(part, dict) else None
        if isinstance(tokens, dict):
            cache = tokens.get("cache") if isinstance(tokens.get("cache"), dict) else {}
            add_usage(
                m,
                {
                    "input": tokens.get("input", 0),
                    "output": tokens.get("output", 0),
                    "cacheRead": tokens.get("cacheRead", cache.get("read", 0)),
                    "cacheWrite": tokens.get("cacheWrite", cache.get("write", 0)),
                },
            )
        if obj.get("type") == "tool":
            m["tool_calls"] += 1
    m["turns"] = 0
    return m


def extract(agent: str, log_path: str, err_path: str, wall_ms: int, test_rc: int) -> dict:
    text = ""
    for p in (log_path, err_path):
        if p and os.path.isfile(p):
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                text += f.read()

    # pi-ext = pi + lux-extensions（bench 的第三组对照），事件流和 pi 一模一样
    if agent in ("lux", "pi") or agent.startswith("pi-"):
        m = extract_lux_like(text)
    elif agent == "claude":
        m = extract_claude(text)
    elif agent == "opencode":
        m = extract_opencode(text)
    else:
        m = blank()

    out = {
        "agent": agent,
        "wall_ms": wall_ms,
        "test_rc": test_rc,
        "passed": test_rc == 0,
        "input": int(m["input"]),
        "output": int(m["output"]),
        "cacheRead": int(m["cacheRead"]),
        "cacheWrite": int(m["cacheWrite"]),
        "cost": round(m["cost"], 6),
        "turns": m["turns"],
        "tool_calls": m["tool_calls"],
        "usage_reported": m["reported"],
    }
    return out


def fmt(v) -> str:
    return f"{v:,}" if isinstance(v, int) else str(v)


def report(runs_dir: str) -> None:
    rows = []
    for root, _dirs, files in os.walk(runs_dir):
        if "metrics.json" not in files:
            continue
        try:
            with open(os.path.join(root, "metrics.json"), encoding="utf-8") as f:
                m = json.load(f)
        except Exception:
            continue
        rel = os.path.relpath(root, runs_dir).split(os.sep)
        # runs/<task>/<agent>/<model>/<i>
        task, agent, model, i = (rel + ["", "", "", ""])[:4]
        m.update({"task": task, "agent": agent, "model": model, "run": i})
        rows.append(m)

    if not rows:
        print("（没有跑出任何结果）")
        return

    rows.sort(key=lambda r: (r["task"], r["model"], r["agent"], r["run"]))
    print("| task | model | agent | pass | in | out | cacheRead | cost | wall | tools | turns |")
    print("|---|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        print(
            "| {task} | {model} | {agent} | {pass} | {inp} | {out} | {cr} | {cost} | {wall}s | {tools} | {turns} |".format(
                task=r["task"],
                model=r["model"],
                agent=r["agent"],
                inp=fmt(r["input"]),
                out=fmt(r["output"]),
                cr=fmt(r["cacheRead"]),
                cost=f'${r["cost"]:.4f}' if r["cost"] else "n/a",
                wall=round(r["wall_ms"] / 1000),
                tools=r["tool_calls"],
                turns=r["turns"],
                **{"pass": "✅" if r["passed"] else "❌"},
            )
        )


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    e = sub.add_parser("extract")
    e.add_argument("--agent", required=True)
    e.add_argument("--log", required=True)
    e.add_argument("--err", default="")
    e.add_argument("--wall-ms", type=int, default=0)
    e.add_argument("--test-rc", type=int, default=1)

    r = sub.add_parser("report")
    r.add_argument("--runs", required=True)

    args = ap.parse_args()
    if args.cmd == "extract":
        print(json.dumps(extract(args.agent, args.log, args.err, args.wall_ms, args.test_rc)))
    else:
        report(args.runs)


if __name__ == "__main__":
    sys.exit(main())
