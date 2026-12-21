// LIVE mode client: talks to the Hub that served this page (same origin) over its MCP endpoint.
// The owner token lives only in sessionStorage for this browser tab session: it is never logged,
// never put in a URL, never persisted elsewhere, and only sent to this Hub.
const KEY = 'fleet-owner-token';

export class AuthError extends Error {}
export class ToolError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

export const token = {
  get: () => sessionStorage.getItem(KEY),
  set: (t) => sessionStorage.setItem(KEY, t),
  clear: () => sessionStorage.removeItem(KEY),
};

let nextId = 1;

/** Call a Hub MCP tool. Throws AuthError on 401, ToolError when the tool reports an error. */
export async function call(name, args = {}, { signal } = {}) {
  const t = token.get();
  if (!t) throw new AuthError('not signed in');
  const res = await fetch('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json', authorization: `Bearer ${t}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name, arguments: args } }),
    signal,
    cache: 'no-store',
  });
  if (res.status === 401) {
    token.clear();
    throw new AuthError('token rejected');
  }
  if (!res.ok) throw new Error(`hub http ${res.status}`);
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  if (body.result?.isError) throw new ToolError(body.result.structuredContent?.error ?? 'tool_error', body.result.structuredContent?.message);
  return body.result.structuredContent.result;
}

/** Verify a token without storing anything if it is wrong. */
export async function signIn(candidate) {
  const res = await fetch('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${candidate}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: nextId++, method: 'tools/call', params: { name: 'fleet_nodes_list', arguments: {} } }),
    cache: 'no-store',
  });
  if (res.status === 401) throw new AuthError('This token is not valid for this Hub.');
  if (!res.ok) throw new Error(`hub http ${res.status}`);
  token.set(candidate);
}
