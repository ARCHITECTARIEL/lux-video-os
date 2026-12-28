// Routed through the consolidated workspace function to stay within the Vercel function limit.
import { jobDto } from '../../db/dto.js';
import { getOwnedJob, listAccountJobs } from '../../db/repositories.js';
import { reviewRetryDraft } from '../../lib/render-retry.js';
import { handleOptions, send, sessionFromRequest } from '../../lib/video-os-account.js';

export function createResultsHandler({
  readSession = sessionFromRequest,
  readOwnedJob = getOwnedJob,
  readJobs = listAccountJobs,
} = {}) {
  return async function handler(req, res) {
    if (handleOptions(req, res)) return;
    if (req.method !== 'GET') return send(res, 405, { ok: false, error: 'Use GET for results.' });
    try {
      const session = readSession(req);
      const query = new URL(req.url || '', 'https://video-os.invalid').searchParams;
      if (query.has('retryJobId')) {
        const jobId = query.get('retryJobId').trim();
        if (!jobId || jobId.length > 160) return send(res, 400, { ok: false, error: 'A valid render reference is required.' });
        const job = await readOwnedJob(session.accountId, jobId);
        if (!job) return send(res, 404, { ok: false, error: 'Render not found.' });
        const draft = reviewRetryDraft(job);
        if (!draft) return send(res, 409, { ok: false, error: 'This render does not have a retry draft available.' });
        return send(res, 200, { ok: true, draft });
      }
      return send(res, 200, { ok: true, accountId: session.accountId, results: (await readJobs(session.accountId)).map(jobDto) });
    } catch (error) {
      return send(res, error.statusCode || 401, { ok: false, error: error.statusCode === 401 ? error.message : 'Results unavailable.', results: [] });
    }
  };
}

export default createResultsHandler();
