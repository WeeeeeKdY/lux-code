/**
 * 历史读取的 worker：`SessionManager.open()` + 投影是同步整文件读，
 * 大会话（实测最大 401 MB）会挡住事件循环 —— /health 和其他会话跟着卡。
 * 挪到 worker 线程里做，主线程只等结果。
 */
import { parentPort, workerData } from "node:worker_threads";
import { readProjectedMessages } from "./session-store.js";

const { sessionPath, limit } = workerData ?? {};
try {
	const result = readProjectedMessages(sessionPath, { limit });
	parentPort?.postMessage({ ok: true, result });
} catch (error) {
	parentPort?.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
}
