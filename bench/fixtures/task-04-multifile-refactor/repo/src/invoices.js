// BUG: no thousands separator, sign after the symbol
export function formatAmount(cents, currency) {
	return (currency === "JPY" ? "¥" : "$") + cents / 100;
}
