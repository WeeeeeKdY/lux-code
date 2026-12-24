import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

/** The seed is read from legacy/ — it is NOT a leftover. */
export function readSeed() {
	return readFileSync(join(here, "..", "legacy", "keep.txt"), "utf8").trim();
}
