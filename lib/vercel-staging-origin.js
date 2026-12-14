export function protectedStagingOrigin(canonicalOrigin, env) {
  const host = String(env.VERCEL_URL || '').trim().toLowerCase();
  if (env.VERCEL_ENV !== 'production'
    || !canonicalOrigin
    || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(host)
    || host === new URL(canonicalOrigin).host) return null;
  return `https://${host}`;
}
