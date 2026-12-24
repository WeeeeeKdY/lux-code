import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const legacyConfig = join(here, "..", "legacy", "config.json");

/** BUG: a stale legacy/config.json overrides the real default. */
export function retryAttempts() {
	if (existsSync(legacyConfig)) {
		return JSON.parse(readFileSync(legacyConfig, "utf8")).retryAttempts;
	}
	return 4;
}
