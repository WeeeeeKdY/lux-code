`parseDuration` in `src/duration.js` only understands a single `<number><unit>` pair, so
everything else — composites like `1h30m`, optional whitespace, weeks, empty input — either
returns the wrong number or silently succeeds.

Make `npm test` pass. Do not modify the test file.
