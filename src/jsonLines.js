import { StringDecoder } from 'node:string_decoder';

/** Calls `onLine` for every newline-terminated line of `stream`, tolerating `\r\n` and split chunks. */
export function readLines(stream, onLine, onEnd = () => {}) {
  const decoder = new StringDecoder('utf8');
  let buffer = '';
  const feed = (text) => {
    buffer += text;
    let at;
    while ((at = buffer.indexOf('\n')) !== -1) {
      const line = buffer.slice(0, at).replace(/\r$/, '');
      buffer = buffer.slice(at + 1);
      if (line !== '') onLine(line);
    }
  };
  stream.on('data', (chunk) => feed(typeof chunk === 'string' ? chunk : decoder.write(chunk)));
  stream.on('end', () => {
    feed(decoder.end());
    const rest = buffer.replace(/\r$/, '');
    buffer = '';
    if (rest !== '') onLine(rest);
    onEnd();
  });
}

/** The JSON object or array on a line, or null. */
export function parseLine(line) {
  try {
    const value = JSON.parse(line);
    return value !== null && typeof value === 'object' ? value : null;
  } catch {
    return null;
  }
}
