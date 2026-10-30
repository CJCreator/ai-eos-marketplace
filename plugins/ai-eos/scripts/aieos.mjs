#!/usr/bin/env node
// aieos: the deterministic engine behind AI-EOS.
// The model reasons; this CLI decides anything that must not be fabricated or bypassed.
// Exit codes: 0 ok · 1 rule violation / unmet gate · 2 usage or internal error.
import { main } from './lib/cli.mjs';

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
});
