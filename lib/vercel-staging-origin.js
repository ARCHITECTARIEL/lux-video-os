export function protectedStagingOrigin(canonicalOrigin, env) {
  const host = String(env.VERCEL_URL || '').trim().toLowerCase();
  if (env.VERCEL_ENV !== 'production'
    || !canonicalOrigin
    || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(host)
    || host === new URL(canonicalOrigin).host) return null;
  return `https://${host}`;
}

export function browserOriginAllowed(headers = {}, env, { staged = false, allowMissingOrigin = false } = {}) {
  const canonical = env.VIDEO_OS_PUBLIC_ORIGIN;
  if (!canonical || !['same-origin', 'none', undefined].includes(headers['sec-fetch-site'])) return false;
  let expected = canonical;
  if (staged) {
    const parsed = URL.canParse(canonical) ? new URL(canonical) : null;
    if (parsed?.protocol !== 'https:' || parsed.origin !== canonical) return false;
    expected = protectedStagingOrigin(canonical, env);
    if (!expected || `https://${String(headers.host || '').toLowerCase()}` !== expected) return false;
  }
  return headers.origin === expected || (allowMissingOrigin && headers.origin === undefined);
}
