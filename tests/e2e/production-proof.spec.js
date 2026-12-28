import { test } from '@playwright/test';

// Production proof is a separately authorized manual run. See docs/P0-RELEASE-GATE.md.
test.skip('new-job production receipt gate is performed outside the browser fixture suite', () => {});
