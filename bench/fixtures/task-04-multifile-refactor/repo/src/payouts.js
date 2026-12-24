// BUG: copies its own variant instead of sharing
export function formatAmount(cents, currency) {
	return (cents / 100).toLocaleString("en-US") + " " + currency;
}
