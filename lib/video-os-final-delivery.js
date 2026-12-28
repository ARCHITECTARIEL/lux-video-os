import { getFinalMediaAssetForDelivery } from '../db/repositories.js';
import { readVerifiedFinalBytes } from './video-os-final-bytes.js';
import { acceptedJobOutput } from './video-os-output-acceptance.js';

export class FinalDeliveryError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function matchesFinalAsset(asset, job, requiredAssetId) {
  return asset && !asset.quarantinedAt && asset.id
    && (!requiredAssetId || asset.id === requiredAssetId)
    && asset.accountId === job.accountId && asset.jobId === job.id && asset.kind === 'final'
    && asset.privatePathname === job.output.privatePathname && asset.bytes === job.output.bytes
    && asset.sha256 === job.output.sha256 && asset.contentType === 'video/mp4';
}

export async function readAvailableFinalVideo(job, requiredAssetId) {
  if (!job) throw new FinalDeliveryError(404, 'Final video not found.');
  if (job.status !== 'ready') throw new FinalDeliveryError(409, 'Final video is not ready.');
  if (job.videoDeletedAt) throw new FinalDeliveryError(410, 'Final video is unavailable.');
  if (!acceptedJobOutput(job)) throw new FinalDeliveryError(409, 'Output acceptance pending.');

  const { accountId, id, output } = job;
  const asset = await getFinalMediaAssetForDelivery(accountId, id, output.privatePathname);
  if (!matchesFinalAsset(asset, job, requiredAssetId)) throw new FinalDeliveryError(410, 'Final video is unavailable.');

  const verified = await readVerifiedFinalBytes(output);
  // The private read buffers the full video. Recheck the delivery state before
  // sending those bytes in case an administrator quarantined it during the read.
  const current = await getFinalMediaAssetForDelivery(accountId, id, output.privatePathname);
  if (!matchesFinalAsset(current, job, asset.id)) throw new FinalDeliveryError(410, 'Final video is unavailable.');
  return verified;
}
