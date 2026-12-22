// Stands in for `codex app-server`: JSON lines on stdin and stdout, and it ends when its input does.
// FAKE_CODEX is the answer to account/rateLimits/read as JSON, `signed-out`, or `silent`. Each start is
// noted in CODEX_HOME/starts.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

fs.appendFileSync(path.join(process.env.CODEX_HOME, 'starts'), `${process.argv.slice(2).join(' ')}\n`);
const answer = process.env.FAKE_CODEX;
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
let ready = false;

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, method } = JSON.parse(line);
  if (answer === 'silent') return;
  if (method === 'initialize') send({ id, result: { userAgent: 'fake' } });
  if (method === 'initialized') {
    ready = true;
    send({ method: 'account/updated', params: {} });
  }
  if (method === 'account/rateLimits/read') {
    if (!ready || answer === 'signed-out') send({ id, error: { code: -32600, message: 'secret@example.com is signed out' } });
    else send({ id, result: JSON.parse(answer) });
  }
});
