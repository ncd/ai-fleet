/** A safe relative path: not absolute, no '.'/'..'/empty segments, no NUL or backslash, bounded. */
export function safeRelPath(p: unknown, max = 512): p is string {
  if (typeof p !== 'string' || !p || p.length > max || p.includes('\0') || p.includes('\\') || p.startsWith('/')) return false;
  return p.split('/').every((seg) => seg !== '' && seg !== '.' && seg !== '..');
}
