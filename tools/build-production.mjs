import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { videoRenderWorkflowMetadata } from '../workflows/video-render-metadata.js';
import { stageHeygenRuntimeFiles } from './stage-heygen-runtime-files.mjs';
import { loadPinnedHeygenSpaceAnchorIdentity, loadPinnedHeygenSpaceAnchorProjection } from '../lib/heygen-space-anchor.js';
import { assertHeygenRefreshReleaseWindow } from '../lib/heygen-space-refresh.js';
import { assertConfiguredHeygenSpaceMarker, loadPinnedHeygenSpaceMarkerManifest } from '../lib/heygen-space-marker.js';
import { identityEnrollmentHashWorkflowMetadata, identityEnrollmentExtractionWorkflowMetadata, identityEnrollmentCleanupWorkflowMetadata, identityEnrollmentExpiryWorkflowMetadata } from '../workflows/identity-enrollment-metadata.js';
import { writeReleaseBuildManifest, assertProductionWorkflowBoundary, captureSourceIdentity, assertStableDatabase, assertUnchangedBuildSource, quarantineBuildOutput, assertNoDefaultBuildOutput } from './release-build-manifest.mjs';
import { assertDiagnosticBuildInputs, diagnosticChangedPaths, diagnosticDatabaseEvidence } from './db-binding-diagnostic-build-policy.mjs';
import { stampWorkspaceGitIdentity } from './release-git-identity.mjs';
import { stagePresenterFont } from './stage-presenter-font.mjs';
import { assertStepFunctionFfmpeg } from './assert-step-ffmpeg.mjs';
import { FFMPEG_LINUX_ARCHES, FFMPEG_LINUX_BINS, FFMPEG_LINUX_RELEASE } from '../services/ffmpeg-linux-bins.js';

const root = new URL('../', import.meta.url);
const output = new URL('../.vercel/output/', import.meta.url);
const vercelCli = new URL('../node_modules/vercel/dist/index.js', import.meta.url);
const workflowCli = new URL('../node_modules/workflow/bin/run.js', import.meta.url);

function run(cli, args, env = process.env) {
  const result = spawnSync(process.execPath, [fileURLToPath(cli), ...args], { cwd: fileURLToPath(root), stdio: 'inherit', env });
  if (result.status !== 0) throw new Error('Build subprocess failed; inspect the preceding diagnostic.');
}

async function directoryBytes(directory) {
  const { readdir, stat } = await import('node:fs/promises');
  const { join } = await import('node:path');
  let total = 0;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const pathname = join(directory, entry.name);
    if (entry.isDirectory()) total += await directoryBytes(pathname);
    else if (entry.isFile()) total += (await stat(pathname)).size;
  }
  return total;
}

async function stageWorkflowFfmpeg(stepFunction) {
  const cacheDirectory = new URL('../.vercel/ffmpeg-cache/', import.meta.url);
  const installer = new URL('../node_modules/ffmpeg-static/install.js', import.meta.url);
  await mkdir(cacheDirectory, { recursive: true });
  for (const arch of FFMPEG_LINUX_ARCHES) {
    const pin = FFMPEG_LINUX_BINS[arch];
    const cached = new URL(pin.file, cacheDirectory);
    if (!existsSync(cached)) {
      run(installer, [], {
        ...process.env,
        CI: '1',
        FFMPEG_BINARY_RELEASE: FFMPEG_LINUX_RELEASE,
        FFMPEG_BIN: fileURLToPath(cached),
        npm_config_platform: 'linux',
        npm_config_arch: arch,
      });
    }
    const target = new URL(pin.file, stepFunction);
    await copyFile(cached, target);
    await chmod(target, 0o755);
  }
  await rm(new URL('ffmpeg', stepFunction), { force: true });
  const found = await assertStepFunctionFfmpeg(fileURLToPath(stepFunction), { verifyFingerprint: true });
  const stepBytes = await directoryBytes(fileURLToPath(stepFunction));
  console.log(JSON.stringify({
    ffmpegRelease: FFMPEG_LINUX_RELEASE,
    ffmpeg: found,
    stepBytes,
    stepLimitBytes: 250 * 1024 * 1024,
  }));
}

const target = process.argv.includes('--preview') ? 'preview' : 'production';
const preflightOnly = process.argv.includes('--preflight-only');
const diagnosticOnly = process.argv.includes('--diagnostic-db-binding');
async function build() {
if (target === 'production' && !preflightOnly && !diagnosticOnly) {
  const origin = await loadPinnedHeygenSpaceAnchorIdentity();
  const marker = await loadPinnedHeygenSpaceMarkerManifest(origin);
  if (marker) {
    assertConfiguredHeygenSpaceMarker(marker);
  } else {
    const now = new Date();
    const anchor = await loadPinnedHeygenSpaceAnchorProjection({ now });
    assertHeygenRefreshReleaseWindow(anchor, { now });
  }
}
let diagnosticSource = null;
if (diagnosticOnly) {
  if (target !== 'production' || preflightOnly) throw new Error('Diagnostic packaging requires a full production-target build.');
  const source = await captureSourceIdentity(fileURLToPath(root));
  assertDiagnosticBuildInputs({ root: fileURLToPath(root), env: process.env, changedPaths: diagnosticChangedPaths(fileURLToPath(root)), source });
  diagnosticSource = source;
}
if (!preflightOnly) await quarantineBuildOutput(fileURLToPath(output), 'previous');
else await assertNoDefaultBuildOutput(fileURLToPath(output));

// Production preparation requires an independently reviewed target manifest and
// exact live migration/schema evidence. Never pull secrets or skip this gate.
const preflightReceipt = new URL('../.vercel/database-preflight.json', import.meta.url);
await mkdir(new URL('../.vercel/', import.meta.url), { recursive: true });
await rm(preflightReceipt, { force: true });
const migrationCheck = new URL('check-migrations.mjs', import.meta.url);
run(migrationCheck, target === 'production' && !diagnosticOnly
  ? ['--strict', '--environment', 'production', '--receipt', fileURLToPath(preflightReceipt)]
  : diagnosticOnly ? ['--snapshot-only', '--environment', 'production'] : ['--snapshot-only']);
const databaseEvidence = diagnosticOnly ? diagnosticDatabaseEvidence() : target === 'production'
  ? JSON.parse(await readFile(preflightReceipt, 'utf8'))
  : { verified: false, scope: 'snapshots-only', environment: 'preview' };
if (preflightOnly) {
  console.log(JSON.stringify({ target, database: databaseEvidence, releaseAuthorized: false }));
  return;
}

run(new URL('build-browser-clients.mjs', import.meta.url), []);
const expectedSource = await captureSourceIdentity(fileURLToPath(root));
if (target === 'production' && expectedSource.dirty) throw new Error('Production packaging requires a clean exact Git source.');
if (diagnosticSource) {
  assertUnchangedBuildSource(diagnosticSource, expectedSource);
  if (expectedSource.dirty) throw new Error('Diagnostic browser build dirtied the reviewed source.');
}
await rm(new URL('../.vercel/release-build-manifest.json', import.meta.url), { force: true });
await rm(output, { recursive: true, force: true });
run(vercelCli, ['build', '--target', target]);
const configUrl = new URL('config.json', output);
const appConfig = JSON.parse(await readFile(configUrl, 'utf8'));
const expectedCrons = [{ path: '/api/video-os-lite/watchdog-cron', schedule: '*/15 * * * *' }];
if (JSON.stringify(appConfig.crons) !== JSON.stringify(expectedCrons)) {
  throw new Error('Vercel build output omitted or changed the reviewed native watchdog cron.');
}
run(workflowCli, ['build', '--target', 'vercel-build-output-api']);
const workflowConfig = JSON.parse(await readFile(configUrl, 'utf8'));
const routes = [...(workflowConfig.routes || []), ...(appConfig.routes || [])].filter((route, index, all) => index === all.findIndex((candidate) => JSON.stringify(candidate) === JSON.stringify(route)));
await writeFile(configUrl, `${JSON.stringify({ ...appConfig, ...workflowConfig, crons: expectedCrons, routes }, null, 2)}\n`, 'utf8');

const workflowManifest = new URL('diagnostics/workflows-manifest.json', output);
const renderFunction = new URL('functions/api/video-os-lite/render-v2.func/', output);
const workspaceFunction = new URL('functions/api/video-os-lite/workspace.func/', output);
const workflowFlowFunction = new URL('functions/.well-known/workflow/v1/flow.func/', output);
const workflowStepFunction = new URL('functions/.well-known/workflow/v1/step.func/', output);
if (!existsSync(workflowManifest) || !existsSync(renderFunction) || !existsSync(workflowFlowFunction) || !existsSync(workflowStepFunction)
  || !existsSync(new URL('.vc-config.json', workspaceFunction))
  || !existsSync(new URL('api/video-os-lite/workspace.js', workspaceFunction))) {
  throw new Error(`${target} build is incomplete: render function, workflow handlers, or workflow manifest is missing.`);
}
// Prebuilt deployments omit Vercel's Git system variables. Seal the reviewed
// source SHA into the workspace function that serves /api/health before output
// hashing, so the GitHub fallback can bind a sweep to the deployed source.
if (target === 'production') await stampWorkspaceGitIdentity(fileURLToPath(workspaceFunction), expectedSource.head);
await stageWorkflowFfmpeg(workflowStepFunction);
await stageHeygenRuntimeFiles(fileURLToPath(root), fileURLToPath(workflowStepFunction), { bundled: true });
await stageHeygenRuntimeFiles(fileURLToPath(root), fileURLToPath(workspaceFunction));
for (const functionRoot of [workflowStepFunction, workspaceFunction]) {
  await stagePresenterFont(root, functionRoot);
}

const manifest = JSON.parse(await readFile(workflowManifest, 'utf8'));
const registeredWorkflowId = manifest.workflows?.['workflows/video-render.js']?.videoRenderWorkflow?.workflowId;
if (registeredWorkflowId !== videoRenderWorkflowMetadata.workflowId) {
  throw new Error(`Workflow metadata drift: caller uses ${videoRenderWorkflowMetadata.workflowId} but the build registered ${registeredWorkflowId || 'nothing'}.`);
}

let rollbackBaseline = null;
try { rollbackBaseline = JSON.parse(await readFile(new URL('../config/release-baseline.json', import.meta.url), 'utf8')); }
catch { console.warn('Rollback baseline unavailable or malformed; release remains blocked.'); }
let finalDatabaseEvidence = databaseEvidence;
if (target === 'production' && !diagnosticOnly) {
  run(migrationCheck, ['--strict', '--environment', 'production', '--receipt', fileURLToPath(preflightReceipt)]);
  finalDatabaseEvidence = JSON.parse(await readFile(preflightReceipt, 'utf8'));
  assertStableDatabase(databaseEvidence, finalDatabaseEvidence);
}
for (const [name, metadata] of Object.entries({ identityEnrollmentHashWorkflow: identityEnrollmentHashWorkflowMetadata, identityEnrollmentExtractionWorkflow: identityEnrollmentExtractionWorkflowMetadata, identityEnrollmentCleanupWorkflow: identityEnrollmentCleanupWorkflowMetadata, identityEnrollmentExpiryWorkflow: identityEnrollmentExpiryWorkflowMetadata })) {
  const registered = manifest.workflows?.['workflows/identity-enrollment.js']?.[name]?.workflowId;
  if (registered !== metadata.workflowId) throw new Error(`Enrollment workflow metadata drift: ${name} is not registered under its caller ID.`);
}
for (const name of ['enrollments', 'enrollment-upload', 'scripted-photo']) {
  if (!routes.some(route => route.src === `^/api/video-os-lite/${name}$` && route.dest === '/api/video-os-lite/workspace.js') || !existsSync(new URL('functions/api/video-os-lite/workspace.func/', output))) throw new Error(`Missing enrollment/script API route: ${name}.`);
}
const receiptPath = fileURLToPath(new URL('../.vercel/release-build-manifest.json', import.meta.url));
const releaseManifest = await writeReleaseBuildManifest({ root: fileURLToPath(root), outputRoot: fileURLToPath(output), target, database: finalDatabaseEvidence, receiptPath, rollbackBaseline, expectedSource });
if (diagnosticOnly) {
  releaseManifest.diagnosticOnly = true;
  releaseManifest.routineDeployAuthorized = false;
  releaseManifest.releaseAuthorized = false;
  releaseManifest.exceptionGranted = false;
}
if (target === 'production') assertProductionWorkflowBoundary(releaseManifest.workflowBoundary);
// Every artifact from this preparation command is review-only. A future authorized
// release must recheck all gates before making anything available to --prebuilt.
releaseManifest.output.location = await quarantineBuildOutput(fileURLToPath(output), 'review');
const manifestBytes = JSON.stringify(releaseManifest, null, 2) + '\n';
const manifestSha256 = createHash('sha256').update(manifestBytes).digest('hex');
await writeFile(receiptPath, manifestBytes);
await writeFile(`${releaseManifest.output.location}.release-build-manifest.json`, manifestBytes);
await writeFile(`${releaseManifest.output.location}.packaging-success.json`, JSON.stringify({ packagingComplete: true, releaseAuthorized: false, manifestSha256, sourceSha256: releaseManifest.source.sha256, outputSha256: releaseManifest.output.sha256 }) + '\n');
console.log(`${target} packaging complete: ${routes.length} routes. Review-only manifest written; no deployment authorization or P0 approval is implied.`);
if (!releaseManifest.workflowBoundary.verified) console.warn('Known Sandbox workflow boundary remains unverified; this diagnostic build cannot clear release.');
}
try { await build(); }
catch (error) {
  if (!preflightOnly) await quarantineBuildOutput(fileURLToPath(output), 'rejected');
  console.error(error.message);
  process.exitCode = 1;
}
