#!/usr/bin/env python3
"""把各家 agent 的输出折成同一组指标，并按 harness × model 聚合。

为什么需要它：五个 agent 的 JSON 输出形状完全不同 ——
  lux / pi / pi-ext  `--mode json`  ：事件流，每行一个事件，usage 在 message_end / message_update 上
  claude             `--output-format json`：一行汇总，顶部就是 usage + total_cost_usd + num_turns
  opencode           `--format json`：事件流，字段名各家不一
所以这里做三件事：
  extract  从一次 run 的日志里抽出一组标准指标（含部分分、反作弊标记、按价格表算的钱）
  report   逐 run 的表
  summary  按 (model, agent) 聚合：pass 率、平均分、平均 token、平均钱

用法：
    normalize.py extract --agent lux --model deepseek-v4-pro --log agent.log --err agent.err \
                         --test-log test.log --patch patch.diff --wall-ms 12345 --test-rc 0
    normalize.py report  --runs bench/runs
    normalize.py summary --runs bench/runs
"""

from __future__ import annotations

import argparse
import json
import os
import re
import statistics
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PRICES_PATH = os.path.join(HERE, "prices.json")


# ---------------------------------------------------------------- 基础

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


# ---------------------------------------------------------------- 各家 usage

def extract_lux_like(text: str) -> dict:
    """lux / pi / pi-ext 的 --mode json 事件流。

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
    # 注意：claude 自报的 total_cost_usd 不计入 cost —— 它按自己的价目表算，且对
    # deepseek 这类不认识的模型会套默认价（stderr 有 unrecognized_model）。口径见 cost_from_prices()。
    m["turns"] = int(num(result.get("num_turns")))
    return m


def extract_codex(text: str) -> dict:
    """codex exec --json：JSONL 事件，用量在 turn.completed 的 usage 上。

    实测形状：{"type":"turn.completed","usage":{"input_tokens":0,"cached_input_tokens":0,
    "cache_write_input_tokens":0,"output_tokens":14}}
    """
    m = blank()
    for obj in json_lines(text):
        if obj.get("type") == "turn.completed" and isinstance(obj.get("usage"), dict):
            add_usage(m, obj["usage"])
        if obj.get("type") == "item.completed":
            item = obj.get("item") or {}
            if item.get("type") in ("command_execution", "mcp_tool_call", "file_change"):
                m["tool_calls"] += 1
    return m


def extract_opencode(text: str) -> dict:
    """opencode --format json：事件流。字段名不稳定，凡是带 token 计数的都收。"""
    m = blank()
    for obj in json_lines(text):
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


# ---------------------------------------------------------------- 质量：部分分 + 反作弊

def parse_test_counts(text: str):
    """从测试输出里数出「过了几个 / 一共几个」。

    两个 runner 的输出形状：
      node --test（node 22）  `# pass 4` / `# fail 0`
      node --test（node 25）  `ℹ pass 4` / `ℹ fail 0`
      unittest               `Ran 5 tests` + `OK` / `FAILED (failures=4)`
    解析不出来就返回 None（调用方退回二值）。
    """
    if not text:
        return None
    passed = re.findall(r"^[#\u2139]\s*pass\s+(\d+)\s*$", text, re.M)
    failed = re.findall(r"^[#\u2139]\s*fail\s+(\d+)\s*$", text, re.M)
    if passed:
        p = int(passed[-1])
        f = int(failed[-1]) if failed else 0
        return p, p + f

    # pytest：`105 passed in 2.50s` / `1 failed, 79 passed in 1.01s`
    mp = re.search(r"(\d+) passed", text)
    if mp and "==" in text or mp:
        p = int(mp.group(1))
        f = int(re.search(r"(\d+) (?:failed|error)", text).group(1)) if re.search(r"(\d+) (?:failed|error)", text) else 0
        e = re.search(r"(\d+) error", text)
        if e:
            f = max(f, int(e.group(1)))
        if p + f > 0:
            return p, p + f

    ran = re.search(r"^Ran (\d+) tests?", text, re.M)
    if ran:
        total = int(ran.group(1))
        if re.search(r"^OK", text, re.M):
            return total, total
        bad = 0
        for key in ("failures", "errors"):
            m = re.search(rf"{key}=(\d+)", text)
            if m:
                bad += int(m.group(1))
        return max(0, total - bad), total
    return None


def touched_tests(patch_text: str) -> bool:
    """patch 里有没有动测试文件 —— 任务都说「别改测试」，得有人查。"""
    if not patch_text:
        return False
    return bool(re.search(r"^\+\+\+ b/(?:tests?|spec)/", patch_text, re.M))


# ---------------------------------------------------------------- 成本：价格表

def load_prices() -> dict:
    try:
        with open(PRICES_PATH, encoding="utf-8") as f:
            return json.load(f).get("models", {})
    except Exception:
        return {}


def cost_from_prices(model: str, m: dict, prices: dict):
    """按价格表算钱（表里的单位是「每百万 token」）。没价就返回 None —— 不要报假的 0。"""
    p = prices.get(model)
    if not p:
        return None
    need = ("input", "output", "cacheRead", "cacheWrite")
    if any(p.get(k) is None for k in need):
        return None
    return round(
        (
            m["input"] * p["input"]
            + m["output"] * p["output"]
            + m["cacheRead"] * p["cacheRead"]
            + m["cacheWrite"] * p["cacheWrite"]
        )
        / 1_000_000,
        6,
    )


# ---------------------------------------------------------------- extract

def extract(args) -> dict:
    text = ""
    for p in (args.log, args.err):
        if p and os.path.isfile(p):
            with open(p, "r", encoding="utf-8", errors="replace") as f:
                text += f.read()

    agent = args.agent
    if agent in ("lux", "pi") or agent.startswith("pi-"):
        m = extract_lux_like(text)
    elif agent == "claude":
        m = extract_claude(text)
    elif agent == "opencode":
        m = extract_opencode(text)
    elif agent == "codex":
        m = extract_codex(text)
    else:
        m = blank()

    test_text = ""
    if args.test_log and os.path.isfile(args.test_log):
        with open(args.test_log, "r", encoding="utf-8", errors="replace") as f:
            test_text = f.read()
    counts = parse_test_counts(test_text)

    patch_text = ""
    if args.patch and os.path.isfile(args.patch):
        with open(args.patch, "r", encoding="utf-8", errors="replace") as f:
            patch_text = f.read()
    cheated = touched_tests(patch_text)

    passed = args.test_rc == 0
    if counts and counts[0] < counts[1]:
        # 计数里有挂的就不算过 —— 判分脚本用管道时退出码会被 tail 吃掉（实测：codex
        # 的 "1 failed, 104 passed" 当初被记成了 pass）
        passed = False
    if counts:
        tests_passed, tests_total = counts
        score = tests_passed / tests_total if tests_total else (1.0 if passed else 0.0)
    else:
        tests_passed, tests_total, score = (None, None, 1.0 if passed else 0.0)
    # 手写题：改了测试就不算数（prompt 写着「别改测试」）。SWE-bench 题不是这样 ——
    # 判分脚本会先把测试文件 reset 回 base 再打 test_patch，agent 改测试不算作弊，
    # 分只能来自测试结果（--kind swe 时不压 score，只留 touched_tests 这个标记）。
    if cheated and args.kind != "swe":
        score = 0.0

    price = cost_from_prices(args.model, m, load_prices())

    return {
        "agent": agent,
        "model": args.model,
        "wall_ms": args.wall_ms,
        "test_rc": args.test_rc,
        "passed": passed,
        "score": round(score, 4),
        "tests_passed": tests_passed,
        "tests_total": tests_total,
        "touched_tests": cheated,
        "kind": args.kind,
        "input": int(m["input"]),
        "output": int(m["output"]),
        "cacheRead": int(m["cacheRead"]),
        "cacheWrite": int(m["cacheWrite"]),
        "cost": price,          # None = 没有价格表 / 拉不到价
        "cost_reported": round(m["cost"], 6) or None,   # 引擎/客户端自己报的（仅参考）
        "turns": m["turns"],
        "tool_calls": m["tool_calls"],
        "usage_reported": m["reported"],
    }


# ---------------------------------------------------------------- report / summary

def load_runs(runs_dir: str) -> list[dict]:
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
        task, agent, model, i = (rel + ["", "", "", ""])[:4]
        m.update({"task": task, "agent": agent, "model": model or m.get("model"), "run": i})
        rows.append(m)
    rows.sort(key=lambda r: (r["task"], r["model"] or "", r["agent"], r["run"]))
    return rows


def fmt(v) -> str:
    return f"{v:,}" if isinstance(v, int) else str(v)


def report(runs_dir: str) -> None:
    rows = load_runs(runs_dir)
    if not rows:
        print("（没有跑出任何结果）")
        return
    print("| task | model | agent | pass | score | in | out | cacheRead | cost | wall | tools | turns | tests | flags |")
    print("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|")
    for r in rows:
        tests = (
            f'{r["tests_passed"]}/{r["tests_total"]}'
            if r.get("tests_passed") is not None
            else "n/a"
        )
        flags = []
        if r.get("touched_tests"):
            flags.append("touched-tests")
        if not r.get("usage_reported"):
            flags.append("no-usage")
        print(
            "| {task} | {model} | {agent} | {pass} | {score} | {inp} | {out} | {cr} | {cost} | {wall}s | {tools} | {turns} | {tests} | {flags} |".format(
                task=r["task"],
                model=r["model"],
                agent=r["agent"],
                inp=fmt(r["input"]),
                out=fmt(r["output"]),
                cr=fmt(r["cacheRead"]),
                cost=f'${r["cost"]:.4f}' if r.get("cost") is not None else "n/a",
                wall=round(r["wall_ms"] / 1000),
                tools=r["tool_calls"],
                turns=r["turns"],
                score=f'{r.get("score", 0):.2f}',
                tests=tests,
                flags=",".join(flags) or "-",
                **{"pass": "✅" if r["passed"] else "❌"},
            )
        )


def summary(runs_dir: str) -> None:
    """按 (model, agent) 聚合 —— 这才是能直接读的结论。"""
    rows = load_runs(runs_dir)
    if not rows:
        print("（没有跑出任何结果）")
        return
    groups: dict[tuple[str, str], list[dict]] = {}
    for r in rows:
        groups.setdefault((r["model"] or "?", r["agent"]), []).append(r)

    print("| model | agent | n | pass | mean score | mean in | mean out | mean cache | mean cost | median wall |")
    print("|---|---|---|---|---|---|---|---|---|---|")
    for (model, agent), rs in sorted(groups.items()):
        n = len(rs)
        pass_rate = sum(1 for r in rs if r["passed"]) / n
        scores = statistics.mean(r.get("score", 0) for r in rs)
        cost_vals = [r["cost"] for r in rs if r.get("cost") is not None]
        print(
            "| {model} | {agent} | {n} | {pr:.0%} | {sc:.2f} | {i:,.0f} | {o:,.0f} | {c:,.0f} | {cost} | {w}s |".format(
                model=model,
                agent=agent,
                n=n,
                pr=pass_rate,
                sc=scores,
                i=statistics.mean(r["input"] for r in rs),
                o=statistics.mean(r["output"] for r in rs),
                c=statistics.mean(r["cacheRead"] for r in rs),
                cost=f"${statistics.mean(cost_vals):.4f}" if cost_vals else "n/a",
                w=round(statistics.median(r["wall_ms"] for r in rs) / 1000),
            )
        )


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)

    e = sub.add_parser("extract")
    e.add_argument("--agent", required=True)
    e.add_argument("--model", default="")
    e.add_argument("--log", required=True)
    e.add_argument("--err", default="")
    e.add_argument("--test-log", default="")
    e.add_argument("--patch", default="")
    e.add_argument("--kind", default="local", choices=["local", "swe"])
    e.add_argument("--wall-ms", type=int, default=0)
    e.add_argument("--test-rc", type=int, default=1)

    r = sub.add_parser("report")
    r.add_argument("--runs", required=True)
    s = sub.add_parser("summary")
    s.add_argument("--runs", required=True)

    args = ap.parse_args()
    if args.cmd == "extract":
        print(json.dumps(extract(args)))
    elif args.cmd == "report":
        report(args.runs)
    else:
        summary(args.runs)


if __name__ == "__main__":
    sys.exit(main())
