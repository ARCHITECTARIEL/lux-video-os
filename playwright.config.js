import './tests/helpers/offline-test-environment.mjs';
import { defineConfig } from '@playwright/test';

let requestedOrigin;
try {
  requestedOrigin = new URL(process.env.PLAYWRIGHT_BASE_URL || 'http://127.0.0.1:4187');
} catch {
  throw new Error('Browser tests require a local fixture origin.');
}
const port = Number(requestedOrigin.port);
if (requestedOrigin.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(requestedOrigin.hostname)
  || requestedOrigin.username || requestedOrigin.password || requestedOrigin.search || requestedOrigin.hash
  || requestedOrigin.pathname !== '/' || port < 1024 || port > 65535) {
  throw new Error('Browser tests require a local fixture origin and a non-privileged port.');
}
const baseURL = `http://127.0.0.1:${port}`;

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 60_000,
  use: { baseURL, trace: 'retain-on-failure', screenshot: 'only-on-failure' },
  webServer: { command: `node tools/serve-public.mjs --port ${port} --standard-contract-fixture`, url: baseURL, reuseExistingServer: false },
});
