import { PassThrough } from 'node:stream';

import { runMcpServer } from '../src/mcpServer.js';

/** A client of the server: `call` sends a request and gives its answer, `heard` holds the notifications. */
export function connect(paths, options = {}) {
  const [input, output] = [new PassThrough(), new PassThrough()];
  const waiting = new Map();
  const heard = [];
  let buffer = '';
  output.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop();
    for (const message of lines.map((line) => JSON.parse(line))) {
      if (message.id === undefined) heard.push(message);
      else waiting.get(message.id)?.(message);
    }
  });
  const closed = runMcpServer(paths, { input, output, ...options });
  let id = 0;
  const call = (method, params) =>
    new Promise((resolve) => {
      id += 1;
      waiting.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result;
  return { call, tool, heard, close: () => (input.end(), closed) };
}
