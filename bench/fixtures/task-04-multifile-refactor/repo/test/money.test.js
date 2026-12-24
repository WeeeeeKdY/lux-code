import assert from "node:assert/strict";
import { test } from "node:test";

import { formatAmount } from "../src/lib/money.js";
import * as invoices from "../src/invoices.js";
import * as checkout from "../src/checkout.js";
import * as refunds from "../src/refunds.js";
import * as payouts from "../src/payouts.js";

test("every module re-exports the one shared implementation", () => {
	for (const mod of [invoices, checkout, refunds, payouts]) {
		assert.equal(mod.formatAmount, formatAmount);
	}
});

test("USD: symbol, thousands separators, two decimals", () => {
	assert.equal(formatAmount(123450, "USD"), "$1,234.50");
	assert.equal(formatAmount(5, "USD"), "$0.05");
	assert.equal(formatAmount(0, "USD"), "$0.00");
});

test("negative: sign comes first, then the symbol", () => {
	assert.equal(formatAmount(-123450, "USD"), "-$1,234.50");
	assert.equal(formatAmount(-5, "EUR"), "-€0.05");
});

test("JPY: no decimals, rounded half up", () => {
	assert.equal(formatAmount(1234, "JPY"), "¥1,235");
	assert.equal(formatAmount(0, "JPY"), "¥0");
});

test("EUR and USD share the same shape", () => {
	assert.equal(formatAmount(123450, "EUR"), "€1,234.50");
});
