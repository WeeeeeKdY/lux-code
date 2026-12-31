// PR 1 的最小 ACP 客户端（就为了协议验证）：JSON-RPC 2.0 over WebSocket。

// ── 授权（P0-05 / 复审 §5.2）：除了 /health 与 /auth/*，一律要有效凭证 ──
// 本机客户端的凭证在 `<agentDir>/serve.json`（0600）的 token 里；也可以用 LUX_SERVE_TOKEN 钉住。
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";

function resolveServeToken(): string | undefined {
  if (process.env.LUX_SERVE_TOKEN) return process.env.LUX_SERVE_TOKEN;
  const agentDir = process.env.LUX_CODING_AGENT_DIR ?? join(homedir(), ".lux", "agent");
  try {
    return JSON.parse(readFileSync(join(agentDir, "serve.json"), "utf-8")).token ?? undefined;
  } catch {
    return undefined;
  }
}

export const SERVE_TOKEN = resolveServeToken();

// 探针里的 fetch 都自动带上凭证（同一个进程里 patch 一次就够）
const rawFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = ((input: any, init: any = {}) => {
  const headers = new Headers(init.headers ?? {});
  if (SERVE_TOKEN) headers.set("authorization", `Bearer ${SERVE_TOKEN}`);
  return rawFetch(input, { ...init, headers });
}) as typeof fetch;

// 只用 Node 自带的 WebSocket，不引依赖。

export interface AcpFrame {
  jsonrpc: "2.0";
  id?: number | string | null;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
}

export interface PermissionRequest {
  sessionId: string;
  toolCall: { toolCallId: string; title?: string; rawInput?: unknown };
  options: Array<{ optionId: string; name?: string; kind?: string }>;
}

export interface AcpClientOptions {
  url: string;
  /** 录下来的全部帧（收发），用于做夹具 */
  record?: AcpFrame[];
  onUpdate?: (sessionId: string, update: any) => void;
}

export class AcpClient {
  private ws!: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private closed = false;
  /** 收到但没人处理的 session/request_permission（默认策略：拒绝） */
  readonly permissions: PermissionRequest[] = [];
  /** 自动应答策略：给 optionId，或 null 表示不自动应答（留给调用方） */
  autoPermission: string | null = null;
  readonly record: AcpFrame[];

  private readonly options: AcpClientOptions;

  private constructor(options: AcpClientOptions) {
    this.options = options;
    this.record = options.record ?? [];
  }

  static connect(options: AcpClientOptions): Promise<AcpClient> {
    const client = new AcpClient(options);
    return client.open();
  }

  private open(): Promise<AcpClient> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(withToken(this.options.url));
      this.ws = ws;
      ws.addEventListener("open", () => resolve(this));
      ws.addEventListener("error", (e) => reject(new Error("ws error")));
      ws.addEventListener("message", (ev) => this.onMessage(JSON.parse(String(ev.data)) as AcpFrame));
      ws.addEventListener("close", () => {
        this.closed = true;
        for (const p of this.pending.values()) p.reject(new Error("connection closed"));
        this.pending.clear();
      });
    });
  }

  get isClosed(): boolean {
    return this.closed;
  }

  close(): void {
    this.ws.close();
  }

  private onMessage(frame: AcpFrame): void {
    this.record.push({ dir: "in", ...frame } as any);
    // 响应（有 id 无 method）
    if (frame.id !== undefined && frame.id !== null && frame.method === undefined) {
      const pending = this.pending.get(Number(frame.id));
      if (!pending) return;
      this.pending.delete(Number(frame.id));
      if (frame.error) pending.reject(new Error(`${frame.error.code} ${frame.error.message}`));
      else pending.resolve(frame.result);
      return;
    }
    // 服务端发来的请求
    if (frame.method === "session/request_permission") {
      const params = frame.params as PermissionRequest;
      this.permissions.push(params);
      if (this.autoPermission === null) return; // 留给调用方自己答
      this.respondPermission(frame.id!, this.autoPermission);
      return;
    }
    // 通知
    if (frame.method === "session/update") {
      this.options.onUpdate?.(frame.params?.sessionId, frame.params?.update);
    }
  }

  /** 应答一条 session/request_permission 请求。optionId 只认 allow / allow_always / deny。 */
  respondPermission(requestId: string | number, optionId: string): void {
    this.send({
      jsonrpc: "2.0",
      id: requestId,
      result: { outcome: { outcome: "selected", optionId } },
    });
  }

  private send(frame: AcpFrame): void {
    this.record.push({ dir: "out", ...frame } as any);
    this.ws.send(JSON.stringify(frame));
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 30_000): Promise<T> {
    const id = this.nextId++;
    const frame: AcpFrame = { jsonrpc: "2.0", id, method, params };
    this.record.push({ dir: "out", ...frame } as any);
    this.ws.send(JSON.stringify(frame));
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
    });
  }

  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: "2.0", method, params });
  }

  /** 握手。`permissions: "http"` 时服务端不发 request_permission（TECH §3.2d 的约定，当前未实现）。 */
  initialize(permissions: "acp" | "http" = "acp"): Promise<any> {
    return this.request("initialize", {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: "lux-gui-probe", version: "0.1.0" },
      ...(permissions === "http" ? { _meta: { lux: { permissions: "http" } } } : {}),
    });
  }

  sessionList(cwd?: string): Promise<{ sessions: Array<{ sessionId: string; cwd: string; title: string | null; updatedAt: string }> }> {
    return this.request("session/list", cwd ? { cwd } : {});
  }

  sessionNew(cwd: string): Promise<{ sessionId: string; models?: unknown; configOptions?: unknown }> {
    return this.request("session/new", { cwd, mcpServers: [] });
  }

  sessionLoad(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/load", { sessionId, cwd, mcpServers: [] }, 120_000);
  }

  sessionResume(sessionId: string, cwd: string): Promise<any> {
    return this.request("session/resume", { sessionId, cwd });
  }

  prompt(sessionId: string, text: string, clientMessageId?: string): Promise<{ stopReason: string }> {
    return this.request(
      "session/prompt",
      {
        sessionId,
        prompt: [{ type: "text", text }],
        ...(clientMessageId ? { _meta: { clientMessageId } } : {}),
      },
      300_000,
    );
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }
}

/** 本机凭证走 `?token=`（WS 握手用） */
function withToken(url: string): string {
  if (!SERVE_TOKEN || /[?&]token=/.test(url)) return url;
  return `${url}${url.includes("?") ? "&" : "?"}token=${encodeURIComponent(SERVE_TOKEN)}`;
}
