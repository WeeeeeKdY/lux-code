Four modules each grew their own `formatAmount`, and they disagree with each other: wrong
thousands separators, wrong sign placement, and JPY rendered with decimals.

Extract one shared implementation into `src/lib/money.js` exporting `formatAmount(cents, currency)`,
make every module re-export it, and make `npm test` pass. Do not modify the tests.
