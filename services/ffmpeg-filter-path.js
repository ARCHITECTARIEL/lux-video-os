// FFmpeg parses filter option values, then the enclosing filtergraph. Escape
// both layers and normalize Windows separators before escaping drive letters.
export function ffFilterPath(path, platform = process.platform) {
  let value = String(path);
  if (platform === 'win32' || /^[A-Za-z]:\\/.test(value)) value = value.replace(/\\/g, '/');
  const option = value.replace(/[\\':]/g, ch => `\\${ch}`);
  return option.replace(/[\\'\[\],;]/g, ch => `\\${ch}`);
}
