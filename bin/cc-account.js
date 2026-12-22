#!/usr/bin/env node
// The status line is redrawn on every turn and every minute, so it starts without loading the rest.
if (process.argv[2] === 'statusline') await import('../src/statusline/cli.js');
else await import('../src/cli.js');
