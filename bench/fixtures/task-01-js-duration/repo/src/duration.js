// parseDuration — buggy: only a single <number><unit> pair, no composites.
const UNITS = { s: 1, m: 60, h: 3600, d: 86400 };

export function parseDuration(text) {
	let total = 0;
	for (const ch of text) {
		if (ch >= "0" && ch <= "9") continue;
		if (!UNITS[ch]) throw new Error(`invalid duration: ${text}`);
		total += UNITS[ch];
	}
	return total;
}
