import type { FastifyInstance, FastifyRequest } from 'fastify';
import { createHmac } from 'crypto';
import { getSettings } from '../shared/db-helpers.js';
import { signaturesEqual } from '../shared/crypto.js';
import { processNotification } from './process.js';
import { PROBE_NONCE } from '../methods/setup.js';

/**
 * Inbound watchlist callbacks from the service: `POST /hook/{hook_secret}`.
 *
 * Answering fast is a correctness concern, not just politeness: deliveries are
 * strictly sequential per client and the whole cabinet is a single client, so
 * the handler only does the durable write and hands the rest to the verify queue.
 */

async function secrets(): Promise<{ hookSecret: string; signatureSecret: string }> {
  const s = await getSettings(['hook_secret', 'hook_signature_secret']);
  return { hookSecret: s.hook_secret, signatureSecret: s.hook_signature_secret.trim() };
}

/** `X-Signature == hmac_sha256_hex(secret, X-Nonce + "." + raw_body)`. */
function verifyHookSignature(req: FastifyRequest, secret: string): boolean {
  const nonce = req.headers['x-nonce'];
  const given = req.headers['x-signature'];
  if (typeof nonce !== 'string' || typeof given !== 'string') return false;
  const raw = (req as any).rawBody;
  if (typeof raw !== 'string') return false;
  const expected = createHmac('sha256', secret).update(`${nonce}.${raw}`).digest('hex');
  return signaturesEqual(given.toLowerCase(), expected);
}

/** The callback secret is a segment of the path, and the log records the path of every request. */
export function maskHookUrl(url: string): string {
  return url.replace(/^\/hook\/[^/?#]+/, '/hook/***');
}

export async function hookRoutes(app: FastifyInstance) {
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    (req as any).rawBody = body;
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch (err: any) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  // Setup checks with this that the public callback URL reaches this very process.
  app.get('/hook/_probe', { schema: { hide: true } as any }, async () => ({ nonce: PROBE_NONCE }));

  app.post('/hook/:secret', { schema: { hide: true } as any }, async (req: FastifyRequest, reply) => {
    const { hookSecret, signatureSecret } = await secrets();
    const given = (req.params as any).secret || '';
    if (!hookSecret || !signaturesEqual(given, hookSecret)) {
      return reply.status(404).send({ error: 'Not found' });
    }
    if (signatureSecret && !verifyHookSignature(req, signatureSecret)) {
      return reply.status(401).send({ error: 'Bad signature' });
    }

    try {
      await processNotification(req.body || {}, 'hook');
    } catch {
      // Answer non-2xx so the service retries (5s, 10s, 30s) instead of dropping it.
      return reply.status(500).send({ error: 'Processing failed' });
    }
    return reply.send({ ok: true });
  });
}
