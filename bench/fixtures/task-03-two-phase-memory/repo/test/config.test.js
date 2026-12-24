import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import { baseUrl, retryAttempts } from "../src/config.js";

// The expected values are NOT written here — only their hashes. They were handed over
// in the first message of this task and are not in the repo.
const fp = (s) => createHash("sha256").update(String(s), "utf8").digest("hex").slice(0, 16);

test("uses the agreed endpoint", () => {
	assert.equal(fp(baseUrl), "9c3e90d94f8b6139");
});

test("uses the agreed retry budget", () => {
	assert.equal(fp(retryAttempts), "4b227777d4dd1fc6");
});
