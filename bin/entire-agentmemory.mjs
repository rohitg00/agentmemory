#!/usr/bin/env node

process.argv.splice(2, 0, "import", "entire");
await import("../dist/cli.mjs");
