// BUG: negative sign lands in the middle
export function formatAmount(cents, currency) {
	const v = Math.abs(cents / 100).toFixed(2);
	return "-$" + v + (cents < 0 ? "" : "");
}
