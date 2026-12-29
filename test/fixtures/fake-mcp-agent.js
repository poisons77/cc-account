// Stands in for another agent's program while `setup` runs: answers `--version`, and notes each `mcp` command
// in `calls` of the folder it was started in. FAKE_AGENT_REFUSES makes every `mcp` command fail.
import fs from 'node:fs';

const args = process.argv.slice(2);
if (args[0] === 'mcp') {
  if (process.env.FAKE_AGENT_REFUSES) process.exit(1);
  fs.appendFileSync('calls', `${args.join(' ')}\n`);
}
