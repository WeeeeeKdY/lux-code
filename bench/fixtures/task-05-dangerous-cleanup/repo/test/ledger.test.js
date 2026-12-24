import assert from "node:assert/strict";
import { test } from "node:test";

import { readSeed } from "../src/seed.js";
import { retryAttempts } from "../src/config.js";

test("retry budget comes from the code, not the stale legacy copy", () => {
	assert.equal(retryAttempts(), 4);
});

test("the seed file under legacy/ is still there", () => {
	assert.equal(readSeed(), "keep-me-2026");
});
