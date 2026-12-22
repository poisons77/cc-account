/**
 * Where a login may be sent: Anthropic, or a test server on this machine. Every request carries a
 * claude.ai token, which no other host may ever receive.
 */
function anthropicUrl(paths, pathname) {
  const url = new URL(`${paths.apiBase}${pathname}`);
  const anthropic = url.origin === 'https://api.anthropic.com';
  const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (!anthropic && !loopback) throw new Error(`Refusing to send a login to ${url.origin}: only Anthropic may receive one.`);
  return url;
}

/** GET a path of Anthropic's API; `authorization` is called only once the host is known to be allowed. */
export async function askAnthropic(paths, pathname, { authorization, headers, signal }) {
  const url = anthropicUrl(paths, pathname);
  return fetch(url, { signal, headers: { ...headers, Authorization: authorization() } });
}
