import { copyFile, mkdir } from 'node:fs/promises';
import { PRESENTER_FONT_ASSET } from '../services/premium-presenter-finishing.js';

export async function stagePresenterFont(sourceRoot, functionRoot) {
  const destination = new URL(PRESENTER_FONT_ASSET, functionRoot);
  await mkdir(new URL('.', destination), { recursive: true });
  for (const asset of [PRESENTER_FONT_ASSET, 'public/assets/fonts/geist-bold-OFL-LICENSE.txt']) {
    await copyFile(new URL(asset, sourceRoot), new URL(asset, functionRoot));
  }
}
