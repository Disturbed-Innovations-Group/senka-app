/** A worker whose code never finishes loading: it never says `ready`. */
const until = performance.now() + 60_000;
while (performance.now() < until) { /* an import that hangs */ }
