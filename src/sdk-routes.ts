/**
 * `GET /v1/sdk/cabinet-client.js` and `.d.ts` — the client library, served by
 * the backend so it always matches this backend's protocol. No auth: it is code,
 * not data.
 */

import type { FastifyInstance } from 'fastify';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { CABINET_VERSION } from './methods/meta.js';

const FILES: Record<string, string> = {
  'cabinet-client.js': 'application/javascript; charset=utf-8',
  'cabinet-client.d.ts': 'application/typescript; charset=utf-8',
};

export async function sdkRoutes(app: FastifyInstance): Promise<void> {
  for (const [name, type] of Object.entries(FILES)) {
    const path = fileURLToPath(new URL(`../sdk/${name}`, import.meta.url));
    app.get(`/v1/sdk/${name}`, { schema: { hide: true } as any }, async (_req, reply) => {
      const body = readFileSync(path, 'utf8');
      return reply
        .header('Content-Type', type)
        .header('Cache-Control', 'public, max-age=300')
        .header('ETag', `"${CABINET_VERSION}-${body.length}"`)
        .header('Access-Control-Allow-Origin', '*')
        .send(body);
    });
  }
}
