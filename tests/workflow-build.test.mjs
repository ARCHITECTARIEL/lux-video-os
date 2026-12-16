import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { PRESENTER_FONT_ASSET } from '../services/premium-presenter-finishing.js';
import { stagePresenterFont } from '../tools/stage-presenter-font.mjs';

const root = resolve(import.meta.dirname, '..');
const cli = join(root, 'node_modules', 'workflow', 'bin', 'run.js');

test('production workflow build step bundles offline into an isolated output directory', { skip: !existsSync(cli) && 'workflow CLI is not installed' }, async () => {
  const parent = join(root, '.omx', 'workflow-build-tests');
  await mkdir(parent, { recursive: true });
  const temp = await mkdtemp(join(parent, 'build-'));
  try {
    await copyFile(join(root, 'package.json'), join(temp, 'package.json'));
    for (const name of ['workflows', 'db', 'lib', 'services', 'routes', 'public', 'api', 'config', 'node_modules']) {
      await symlink(join(root, name), join(temp, name), 'junction');
    }
    const result = spawnSync(process.execPath, [cli, 'build', '--target', 'vercel-build-output-api'], {
      cwd: temp,
      env: { ...process.env, WORKFLOW_OBSERVABILITY_CWD: temp },
      encoding: 'utf8',
      timeout: 60_000,
      windowsHide: true,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.ok(existsSync(join(temp, '.vercel', 'output', 'diagnostics', 'workflows-manifest.json')));
    const steps = join(temp, '.vercel', 'output', 'functions', '.well-known', 'workflow', 'v1', 'step.func');
    assert.ok(existsSync(join(steps, '.vc-config.json')));
    await stagePresenterFont(pathToFileURL(root + sep), pathToFileURL(steps + sep));
    assert.deepEqual(await readFile(join(steps, PRESENTER_FONT_ASSET)), await readFile(join(root, PRESENTER_FONT_ASSET)));
  } finally {
    assert.ok(resolve(temp).startsWith(resolve(parent) + sep));
    await rm(temp, { recursive: true, force: true });
  }
});
