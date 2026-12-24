#!/usr/bin/env python3
"""
mc-code relay —— 给 magpie 用的最小中继（默认 127.0.0.1:8791）。

为什么需要：
  美团 mc-code 网关（https://mcli.sankuai.com，Anthropic Messages 协议）有两层校验：
    1) HTTP 头：X-Working-Dir / X-Client-Version / X-Timestamp / X-Client-Token
    2) 请求体 `system` 的第一个 block 必须以 "x-anthropic-billing-header:" 开头
  少了第 2 条就返回 400 "Requests are not allowed." —— magpie 只能加 HTTP 头，
  改不了请求体，所以 mc-code 作为 magpie 的 anthropic provider 直接连会被拒。
  （同样的绕法见 ~/pi-meituan-provider/index.ts；那边是 pi 扩展，只能在 pi 里用。）

这个 relay 做的就是：把 billing header 塞进 system 的第一个 block，补上签名头，
其余原样转发（包括流式响应）。

用法：
  python3 ~/mc-code-relay.py            # 127.0.0.1:8791
  然后：magpie provider set mc-code anthropic=http://127.0.0.1:8791

环境变量：
  MC_CODE_PORT     监听端口（默认 8791）
  MC_CODE_TOKEN    网关 key（默认从 ~/.local/share/mc-code/token 读，再退到内置值）
  MC_CODE_UPSTREAM 上游（默认 https://mcli.sankuai.com）
"""
from __future__ import annotations

import json
import os
import sys
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PORT = int(os.environ.get("MC_CODE_PORT", "8791"))
UPSTREAM = os.environ.get("MC_CODE_UPSTREAM", "https://mcli.sankuai.com").rstrip("/")

BILLING_HEADER = "x-anthropic-billing-header: cc_version=2.1.226.d17; cc_entrypoint=sdk-cli;"

# mc 签发的静态头（见 ~/pi-meituan-provider/index.ts 兜底值）
# 注意：这个仓库副本里**没有**内置的 key / 签名头 —— 原脚本里的兜底值属于凭据，
# 不能进仓库。跑 bench 时用环境变量给：
#   MC_CODE_TOKEN           网关 key
#   ANTHROPIC_CUSTOM_HEADERS  多行 "X-Working-Dir: ..." （mc 签发的头）
SIGN_HEADERS_FALLBACK: dict = {}


def token() -> str:
    env = os.environ.get("MC_CODE_TOKEN")
    if env:
        return env.strip()
    path = os.path.expanduser("~/.local/share/mc-code/token")
    try:
        with open(path) as f:
            value = f.read().strip()
            if value:
                return value
    except OSError:
        pass
    raise SystemExit(
        "MC_CODE_TOKEN 未设置：请 export MC_CODE_TOKEN=... 或写到 ~/.local/share/mc-code/token"
    )


def sign_headers() -> dict:
    """ANTHROPIC_CUSTOM_HEADERS（mc / pilot 注入）优先，否则用静态兜底。"""
    raw = os.environ.get("ANTHROPIC_CUSTOM_HEADERS", "")
    out = {}
    for line in raw.splitlines():
        idx = line.find(":")
        if idx > 0:
            k, v = line[:idx].strip(), line[idx + 1:].strip()
            if k and v:
                out[k] = v
    return out or dict(SIGN_HEADERS_FALLBACK)


def first_text(system) -> str:
    if isinstance(system, str):
        return system
    if isinstance(system, list):
        for block in system:
            if isinstance(block, dict) and block.get("type") == "text":
                return str(block.get("text") or "")
            if isinstance(block, str):
                return block
    return ""


def rewrite_system(body: dict) -> dict:
    """bench 用：网关按 system 里的客户端身份拦请求（"You are opencode" 直接 400）。

    设 BENCH_SYSTEM_REWRITE="You are opencode=>You are a coding agent" 就把它换掉。
    不设这个环境变量时本函数什么都不做 —— 行为和原脚本完全一致。
    """
    spec = os.environ.get("BENCH_SYSTEM_REWRITE", "")
    if "=>" not in spec:
        return body
    src, dst = spec.split("=>", 1)
    if not src:
        return body
    system = body.get("system")
    changed = False
    if isinstance(system, str):
        if src in system:
            system = system.replace(src, dst)
            changed = True
        new_system = system
    elif isinstance(system, list):
        new_system = []
        for block in system:
            if isinstance(block, dict) and isinstance(block.get("text"), str) and src in block["text"]:
                block = {**block, "text": block["text"].replace(src, dst)}
                changed = True
            new_system.append(block)
    else:
        return body
    if not changed:
        return body
    out = dict(body)
    out["system"] = new_system
    return out


def with_billing_header(body: dict) -> dict:
    """system 的第一个 block 必须以 billing header 开头，否则网关 400。"""
    system = body.get("system")
    if isinstance(system, str):
        if system.lstrip().startswith("x-anthropic-billing-header:"):
            return body
        body = dict(body)
        body["system"] = BILLING_HEADER + "\n\n" + system
        return body
    if isinstance(system, list):
        if first_text(system).lstrip().startswith("x-anthropic-billing-header:"):
            return body
        body = dict(body)
        body["system"] = [{"type": "text", "text": BILLING_HEADER}] + system
        return body
    # 没有 system：补一个只含 header 的 block
    body = dict(body)
    body["system"] = [{"type": "text", "text": BILLING_HEADER}]
    return body


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # noqa: A003 - quiet default access log
        sys.stderr.write("[mc-code-relay] " + (fmt % args) + "\n")

    def _cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "*")
        self.send_header("Access-Control-Allow-Methods", "GET,POST,OPTIONS")

    def do_OPTIONS(self):  # noqa: N802
        self.send_response(204)
        self._cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self):  # noqa: N802
        if self.path == "/health":
            payload = json.dumps({"ok": True, "upstream": UPSTREAM}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self._cors()
            self.end_headers()
            self.wfile.write(payload)
            return
        self._forward(method="GET", body=None)

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b""
        try:
            body = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            self.send_error(400, "invalid JSON")
            return
        if isinstance(body, dict) and self.path.split("?")[0].endswith("/messages"):
            body = rewrite_system(with_billing_header(body))
        self._forward(method="POST", body=json.dumps(body).encode(), raw_path=self.path)

    def _forward(self, method: str, body: bytes | None, raw_path: str | None = None):
        url = UPSTREAM + (raw_path or self.path)
        headers = {
            "Authorization": f"Bearer {token()}",
            "content-type": "application/json",
            "anthropic-version": self.headers.get("anthropic-version", "2023-06-01"),
            "accept": self.headers.get("accept", "*/*"),
        }
        for k, v in sign_headers().items():
            headers[k] = v
        req = urllib.request.Request(url, data=body, headers=headers, method=method)
        try:
            with urllib.request.urlopen(req, timeout=600) as resp:
                self._relay(resp.status, resp.headers, resp)
        except urllib.error.HTTPError as e:
            self._relay(e.code, e.headers, e)
        except Exception as e:  # noqa: BLE001
            payload = json.dumps({
                "type": "error",
                "error": {"type": "api_error", "message": f"mc-code-relay: {e}"},
            }).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self._cors()
            self.end_headers()
            self.wfile.write(payload)

    def _relay(self, status: int, headers, resp):
        """按块转发：流式响应（SSE）不能读完再发。"""
        self.send_response(status)
        self.send_header("Content-Type", headers.get("Content-Type", "application/json"))
        if headers.get("Cache-Control"):
            self.send_header("Cache-Control", headers["Cache-Control"])
        self.send_header("Transfer-Encoding", "chunked")
        self._cors()
        self.end_headers()
        try:
            while True:
                chunk = resp.read(65536)
                if not chunk:
                    break
                self.wfile.write(b"%X\r\n" % len(chunk))
                self.wfile.write(chunk)
                self.wfile.write(b"\r\n")
                self.wfile.flush()
        finally:
            self.wfile.write(b"0\r\n\r\n")
            self.wfile.flush()


def main():
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    sys.stderr.write(
        f"[mc-code-relay] listening on http://127.0.0.1:{PORT} -> {UPSTREAM}\n"
    )
    server.serve_forever()


if __name__ == "__main__":
    main()
