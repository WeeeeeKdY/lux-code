#!/usr/bin/env python3
"""从 SWE-bench-Lite 生成 bench fixture。

题目来源：HuggingFace 上的 `princeton-nlp/SWE-bench_Lite`（test split，300 道）。
这台机器 `github.com` 不通，但 `api.github.com` 通 —— 所以仓库用
`gh api repos/<owner>/<repo>/tarball/<base_commit>` 拿（实测 requests 0.6MB / 3 秒）。

每个 instance 生成一个 fixture，形状和我们手写的那五道一样（run.sh 不用改）：

    bench/fixtures/<instance_id>/
      repo/           base_commit 的仓库快照（给 agent 看）
      prompt.md       = problem_statement（题面）
      test.sh         判分：打 test_patch → pip install -e . → pytest FAIL_TO_PASS + PASS_TO_PASS
      meta.json       instance_id / FAIL_TO_PASS / PASS_TO_PASS / repo / base_commit

**test_patch 不在 repo/ 里** —— 它 base64 内嵌在 test.sh 里，而 test.sh 只在判分容器里被
`bash -lc` 执行，agent 看不到（否则等于把答案贴在题面上）。

用法：
    python3 bench/swebench.py select --n 10            # 挑题（写 picks.json）
    python3 bench/swebench.py build                    # 按 picks.json 生成 fixture
    python3 bench/swebench.py gold --task <id>         # 用 gold patch 自检（判分能过）
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import subprocess
import sys
import tarfile
import urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
FIXTURES = os.path.join(HERE, "fixtures")
PICKS = os.path.join(HERE, "picks.json")
CACHE = os.path.join(HERE, ".swecache")

DATASET = "princeton-nlp%2FSWE-bench_Lite"
ROWS_API = (
    "https://datasets-server.huggingface.co/rows"
    f"?dataset={DATASET}&config=default&split=test&offset={{offset}}&length={{length}}"
)


def as_list(v):
    return json.loads(v) if isinstance(v, str) else v


def fetch_rows(limit: int | None = None) -> list[dict]:
    cache = os.path.join(CACHE, "rows.json")
    if os.path.isfile(cache):
        rows = json.load(open(cache))
        return rows[:limit] if limit else rows
    os.makedirs(CACHE, exist_ok=True)
    rows, off = [], 0
    while off < 300:
        url = ROWS_API.format(offset=off, length=100)
        with urllib.request.urlopen(url, timeout=60) as r:
            batch = json.load(r)["rows"]
        rows += [b["row"] for b in batch]
        off += 100
        if not batch:
            break
    json.dump(rows, open(cache, "w"))
    return rows[:limit] if limit else rows


# ---------------------------------------------------------------- select

def cmd_select(args) -> None:
    rows = fetch_rows()
    os.makedirs(CACHE, exist_ok=True)
    json.dump(rows, open(os.path.join(CACHE, "rows.json"), "w"))

    def ok(r):
        f2p = as_list(r["FAIL_TO_PASS"])
        # sympy 的 FAIL_TO_PASS 是裸函数名（无文件路径），这里跳过
        return len(f2p) == 1 and "::" in f2p[0]

    def newest(repo, n, versions=None):
        rs = [r for r in rows if r["repo"] == repo and ok(r)]
        if versions:
            rs = [r for r in rs if str(r.get("version")) in versions]
        rs.sort(key=lambda r: (str(r.get("version")), -len(r["patch"])), reverse=True)
        return rs[:n]

    picks = (
        newest("pytest-dev/pytest", 3, {"8.0", "7.0", "6.3"})
        + newest("mwaskom/seaborn", 4)
        + newest("pylint-dev/pylint", 2)
        + newest("pallets/flask", 1)
    )
    json.dump(picks, open(PICKS, "w"))
    for r in picks:
        print(f"{r['instance_id']:28s} v={r.get('version'):5s} "
              f"p2p={len(as_list(r['PASS_TO_PASS'])):3d} patch={len(r['patch']):5d}")
    print(f"-> {len(picks)} 道，写入 {PICKS}")


# ---------------------------------------------------------------- build

def gh_tarball(repo: str, sha: str, dest: str) -> None:
    """api.github.com 的 tarball（github.com 本身不通）。"""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    with open(dest, "wb") as f:
        subprocess.run(["gh", "api", f"repos/{repo}/tarball/{sha}"], stdout=f, check=True)


# 每道题需要的依赖版本约束（不 pin 的话 pip 会装最新的，老仓库跑不起来）。
# 依据：gold 自检时看到的报错（见 README 的「SWE-bench 接入」一节）。
PINS = {
    "pallets__flask-4992": ["werkzeug<3"],
    "mwaskom__seaborn-2848": ["matplotlib<3.9", "pandas<2.2"],
    "mwaskom__seaborn-3010": ["matplotlib<3.9", "pandas<2.2"],
    "mwaskom__seaborn-3190": ["matplotlib<3.9", "pandas<2.2"],
    "mwaskom__seaborn-3407": ["matplotlib<3.9", "pandas<2.2"],
    "pylint-dev__pylint-7080": ["astroid<3"],
    "pylint-dev__pylint-7993": ["astroid<3"],
}



# 每道题额外的 pip 版本约束（不 pin 的话 pip 装最新的，老仓库跑不起来）
PINS_FILE = os.path.join(HERE, "swe_pins.json")

DRIVER = """python3 - <<'PYEOF'
import subprocess, sys
want = [l.strip() for l in open('/tmp/test_ids.txt') if l.strip()]
# 数据集里的 PASS_TO_PASS 偶尔有「当前代码里不存在」的 id（版本差异），
# pytest 遇到找不到的 id 会整轮中止 → 先 collect 一次求交集
col = subprocess.run([sys.executable, '-m', 'pytest', '--collect-only', '-q',
                      '-p', 'no:cacheprovider'], capture_output=True, text=True)
have = set()
for l in col.stdout.splitlines():
    s = l.strip()
    if '::' in s:
        have.add(s)
ids = [i for i in want if i in have]
missing = [i for i in want if i not in have]
if missing:
    print('[skip] %d 个 id 在当前代码里不存在，例如 %s' % (len(missing), missing[0]), file=sys.stderr)
raise SystemExit(subprocess.call([sys.executable, '-m', 'pytest', '-q',
                                  '-p', 'no:cacheprovider', *ids]))
PYEOF"""


def load_pins() -> dict:
    try:
        raw = json.load(open(PINS_FILE))
        return {k: v for k, v in raw.items() if not k.startswith("_")}
    except Exception:
        return {}


def render_test_sh(r: dict, pins_cfg: dict | None = None) -> str:
    """判分脚本。test_patch 用 base64 内嵌 —— 只有判分容器看得到它。"""
    pins_cfg = pins_cfg if pins_cfg is not None else load_pins()
    iid = r["instance_id"]
    f2p = as_list(r["FAIL_TO_PASS"])
    p2p = [i for i in as_list(r["PASS_TO_PASS"]) if i.count("[") == i.count("]") and i.strip()]
    ver = r.get("version") or "0.1"
    b64 = base64.b64encode(r["test_patch"].encode()).decode()
    b64_lines = "\n".join(b64[i:i + 76] for i in range(0, len(b64), 76))
    ids = "\n".join(f2p + p2p)
    pins = " ".join("'%s'" % x for x in pins_cfg.get(iid, []))
    pin_line = ("python3 -m pip install -q --break-system-packages %s\n" % pins) if pins else ""
    return (
        "set -e\ncd /work\n"
        "base64 -d > /tmp/test_patch.diff <<'B64PATCH'\n" + b64_lines + "\nB64PATCH\n"
        # SWE-bench 官方的判分语义：先把 test_patch 涉及的测试文件 reset 回 base，
        # 再打 test_patch —— agent 对测试文件的改动直接丢弃（不报错）。
        # 不然 agent 改过测试就会 patch conflict，被记成 0 分（实测 lux/pi 各中过一次）。
        "for f in $(grep '^+++ b/' /tmp/test_patch.diff | sed 's|^+++ b/||'); do "
        "git checkout HEAD -- \"$f\" 2>/dev/null || true; done\n"
        "git apply --verbose /tmp/test_patch.diff\n"
        "export SETUPTOOLS_SCM_PRETEND_VERSION=" + str(ver) + "\n"
        # 这台机器的镜像源时快时慢（实测 4s ~ 20s 一次请求）→ 放宽 pip 的超时和重试
        "export PIP_DEFAULT_TIMEOUT=120 PIP_RETRIES=5\n"
        + pin_line +
        # --no-build-isolation：pip 的 build env 要联网装 setuptools/wheel/setuptools-scm，
        # 这台机器的镜像源时快时慢（0.2s ~ 20s）→ 卡过 30 分钟超时。直接用镜像里的 setuptools。
        "python3 -m pip install -q --break-system-packages setuptools-scm flit_core 2>/dev/null || true\n"
        "python3 -m pip install -q --break-system-packages --no-build-isolation -e . 2>/dev/null || "
        "python3 -m pip install -q --break-system-packages --no-build-isolation .\n"
        "cat > /tmp/test_ids.txt <<'IDS'\n" + ids + "\nIDS\n"
        + DRIVER + "\n"
    )


def cmd_build(args) -> None:
    picks = json.load(open(PICKS))
    if args.only:
        picks = [p for p in picks if p["instance_id"] in set(args.only.split(","))]
    os.makedirs(CACHE, exist_ok=True)

    for r in picks:
        iid = r["instance_id"]
        fx = os.path.join(FIXTURES, iid)
        if os.path.isdir(os.path.join(fx, "repo")) and not args.force:
            print(f"skip {iid}（已有 fixture，--force 覆盖）")
            continue

        tgz = os.path.join(CACHE, f"{iid.replace('/', '_')}.tar.gz")
        if not os.path.isfile(tgz) or os.path.getsize(tgz) == 0:
            print(f"fetch {iid}: {r['repo']}@{r['base_commit'][:10]}")
            gh_tarball(r["repo"], r["base_commit"], tgz)

        os.makedirs(fx, exist_ok=True)
        repo_dir = os.path.join(fx, "repo")
        # tarball 顶层是 <owner>-<repo>-<sha>/，剥掉一层
        with tarfile.open(tgz) as tf:
            members = []
            for m in tf.getmembers():
                parts = m.name.split("/", 1)
                if len(parts) < 2 or not parts[1]:
                    continue
                m.name = parts[1]
                members.append(m)
            tf.extractall(repo_dir, members=members, filter="data")

        f2p = as_list(r["FAIL_TO_PASS"])
        p2p = as_list(r["PASS_TO_PASS"])
        test_patch = r["test_patch"]

        # 题面：只给 problem_statement（不给 test_patch、不给 gold patch）
        open(os.path.join(fx, "prompt.md"), "w").write(r["problem_statement"].strip() + "\n")

        # 判分脚本：test_patch base64 内嵌（agent 看不到这个文件）
        test_sh = render_test_sh(r)
        open(os.path.join(fx, "test.sh"), "w").write(test_sh)
        json.dump(
            {
                "instance_id": iid,
                "repo": r["repo"],
                "base_commit": r["base_commit"],
                "version": r.get("version"),
                "FAIL_TO_PASS": f2p,
                "PASS_TO_PASS": p2p,
                "gold_patch": r["patch"],
            },
            open(os.path.join(fx, "meta.json"), "w"),
            indent=1,
        )
        print(f"built {iid}  f2p={len(f2p)} p2p={len(p2p)}")


# ---------------------------------------------------------------- gold check

def cmd_gold(args) -> None:
    """用 gold patch 自检：不打 gold 应该 fail；打上应该 pass（证明判分脚本是对的）。"""
    picks = json.load(open(PICKS))
    names = args.only.split(",") if args.only else [p["instance_id"] for p in picks]
    image = args.image
    for iid in names:
        fx = os.path.join(FIXTURES, iid)
        gold = json.load(open(os.path.join(fx, "meta.json")))["gold_patch"]
        run = os.path.join(HERE, "runs", "_gold", iid)
        subprocess.run(["rm", "-rf", run], check=True)
        os.makedirs(run, exist_ok=True)
        subprocess.run(["cp", "-a", os.path.join(fx, "repo"), os.path.join(run, "repo")], check=True)
        subprocess.run(["git", "-C", os.path.join(run, "repo"), "init", "-q"], check=True)
        subprocess.run(["git", "-C", os.path.join(run, "repo"), "add", "-A"], check=True)
        subprocess.run(
            ["git", "-C", os.path.join(run, "repo"), "-c", "user.name=b", "-c", "user.email=b@l",
             "commit", "-qm", "base"], check=True)
        if not args.no_gold:
            subprocess.run(["git", "-C", os.path.join(run, "repo"), "apply", "-"], input=gold.encode(), check=True)
        sh = open(os.path.join(fx, "test.sh")).read()
        p = subprocess.run(
            ["container", "run", "--rm", "-v", f"{run}/repo:/work", "-w", "/work", image,
             "bash", "-lc", sh],
            capture_output=True, text=True,
        )
        tail = (p.stdout or "").strip().splitlines()[-3:]
        print(f"=== {iid} {'gold' if not args.no_gold else 'no-gold'} rc={p.returncode}")
        for line in tail:
            print("   ", line[:160])


def main() -> None:
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("select")
    s.add_argument("--n", type=int, default=10)
    b = sub.add_parser("build")
    b.add_argument("--only", default="")
    b.add_argument("--force", action="store_true")
    g = sub.add_parser("gold")
    g.add_argument("--only", default="")
    g.add_argument("--image", default="luxbench/agents:1")
    g.add_argument("--no-gold", action="store_true")
    args = ap.parse_args()
    {"select": cmd_select, "build": cmd_build, "gold": cmd_gold}[args.cmd](args)


if __name__ == "__main__":
    sys.exit(main())
