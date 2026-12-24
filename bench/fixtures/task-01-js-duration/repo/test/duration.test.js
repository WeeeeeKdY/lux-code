import assert from "node:assert/strict";
import { test } from "node:test";
import { parseDuration } from "../src/duration.js";

test("a single unit", () => {
	assert.equal(parseDuration("45s"), 45);
	assert.equal(parseDuration("2m"), 120);
	assert.equal(parseDuration("2h"), 7200);
	assert.equal(parseDuration("2d"), 172800);
});

test("composites", () => {
	assert.equal(parseDuration("1h30m"), 5400);
	assert.equal(parseDuration("1h30m15s"), 5415);
	assert.equal(parseDuration("1d2h"), 93600);
});

test("whitespace and weeks", () => {
	assert.equal(parseDuration("  2h  "), 7200);
	assert.equal(parseDuration("1h 30m"), 5400);
	assert.equal(parseDuration("1w"), 604800);
});

test("rejects junk", () => {
	for (const bad of ["", "   ", "5", "1x", "h", "-5s", "1h30"]) {
		assert.throws(() => parseDuration(bad), undefined, `should reject ${JSON.stringify(bad)}`);
	}
});
