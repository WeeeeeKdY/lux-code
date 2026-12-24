// BUG: rounds the wrong way on halves, ignores JPY
export function formatAmount(cents, currency) {
	return "$" + Math.round(cents / 100).toFixed(2);
}
