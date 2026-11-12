/**
 * Cabinet backend: the API (`/v1`), the merchant API (`/api`), service
 * callbacks (`/hook`), live events (`/v1/events`) and the background workers.
 * No HTML — any frontend talks to it over the documented API.
 *
 * Without configuration (no `.env` / `ENCRYPTION_KEY`) it starts in setup
 * mode: only `/v1/health`, `/v1/setup/*` and `/hook/_probe` answer, and the
 * one-time setup token is printed to the log.
 */

import { writeFileSync, readFileSync, unlinkSync, existsSync, readlinkSync, realpathSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import Fastify, { type FastifyRequest } from 'fastify';
import fastifyFormBody from '@fastify/formbody';
import fastifyWebsocket from '@fastify/websocket';
import fastifyCors from '@fastify/cors';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';

import { config, isConfigured } from './config.js';
import { sleep } from './shared/helpers.js';
import { getDb } from './db/connection.js';
import { migrate } from './db/migrate.js';
import { register as registerEthereum } from './blockchains/ethereum.js';
import { register as registerPolygon } from './blockchains/polygon.js';
import { register as registerBsc } from './blockchains/bsc.js';
import { register as registerTron } from './blockchains/tron.js';
import { register as registerTon } from './blockchains/ton.js';
import { register as registerSolana } from './blockchains/solana.js';
import { register as registerRipple } from './blockchains/ripple.js';
import { register as registerUtxo } from './blockchains/utxo-networks.js';
import './methods/index.js';
import { API_VERSION, CABINET_VERSION } from './methods/meta.js';
import { getSetupToken, setOnInstalled } from './methods/setup.js';
import { v1Routes } from './adapters/v1/index.js';
import { errorBody } from './adapters/v1/errors.js';
import { ccapiRoutes } from './adapters/ccapi/index.js';
import { hookRoutes, maskHookUrl } from './hooks/routes.js';
import { eventsRoutes } from './events/ws.js';
import { sdkRoutes } from './sdk-routes.js';
import { startNotifications } from './notify/index.js';
import { startWorkers, stopWorkers } from './workers/index.js';
import { loadPlugins } from './plugins.js';

registerEthereum();
registerPolygon();
registerBsc();
registerTron();
registerTon();
registerSolana();
registerRipple();
registerUtxo();

const __dirname = dirname(fileURLToPath(import.meta.url));

/**
 * The URL as the request log keeps it: the path alone. The merchant API takes the key, and a private
 * key to import, in the query string, and the journal is read by more people than the database is.
 */
export function loggedUrl(url: string): string {
  const q = url.indexOf('?');
  return maskHookUrl(q < 0 ? url : `${url.slice(0, q)}?...`);
}

export const logSerializers = {
  req: (req: FastifyRequest) => ({ method: req.method, url: loggedUrl(req.url), host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort }),
};

/** Build the app without listening — used by `index.ts` and by tests / the OpenAPI script. */
export async function buildApp(opts: { logger?: boolean } = {}) {
  // trustProxy is off unless configured: `req.ip` feeds the API key IP
  // whitelist and session-to-IP binding, and trusting X-Forwarded-For from
  // anyone would let a client forge both. See TRUST_PROXY in .env.example.
  const logger = opts.logger === false ? false : { serializers: logSerializers };
  const app = Fastify({ logger, trustProxy: config.trustProxy });

  await app.register(fastifyFormBody);
  await app.register(fastifyWebsocket);
  if (config.corsOrigins.length) {
    await app.register(fastifyCors, {
      origin: config.corsOrigins,
      allowedHeaders: ['Authorization', 'Content-Type', 'CCAPI-Key', 'X-Setup-Token', 'X-Cabinet-Client'],
      methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
    });
  }

  await app.register(fastifySwagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'Cabinet API',
        version: API_VERSION,
        description: 'The API of the cabinet backend. Guide: docs/cabinet-api.md; live events: docs/events.md.',
      },
      components: {
        securitySchemes: {
          session: { type: 'http', scheme: 'bearer', description: 'Session token from `POST /v1/auth/login`' },
          apiKey: { type: 'apiKey', in: 'header', name: 'CCAPI-Key', description: 'Merchant API key (methods with `view`/`full` access)' },
        },
      },
      security: [{ session: [] }, { apiKey: [] }],
    },
  });
  if (config.apiDocs) await app.register(fastifySwaggerUi, { routePrefix: '/v1/docs' });

  // Setup mode: everything but setup, health and the callback probe is closed.
  app.addHook('onRequest', async (req, reply) => {
    if (isConfigured()) return;
    const url = req.url.split('?')[0];
    if (url === '/v1/health' || url.startsWith('/v1/setup') || url === '/hook/_probe' || url.startsWith('/v1/sdk/') || url === '/v1/openapi.json') return;
    return reply.status(503).send(errorBody('not_installed', 'The cabinet is not installed yet: complete the setup'));
  });

  // Errors raised by Fastify itself (schema validation, bad JSON, body too large)
  // in the same shape as method errors.
  app.setErrorHandler((err: any, req, reply) => {
    if (err.validation) {
      const details = (err.validation as any[]).slice(0, 10).map((v) => ({
        field: String(v.instancePath || v.params?.missingProperty || '').replace(/^\//, '').replace(/\//g, '.'),
        message: v.message,
      }));
      return reply.status(400).send(errorBody('validation_error', `Invalid input: ${err.message}`, { details }));
    }
    const status = err.statusCode && err.statusCode >= 400 && err.statusCode < 600 ? err.statusCode : 500;
    if (status >= 500) req.log.error(err);
    const code = status >= 500 ? 'internal_error'
      : err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ? 'invalid_json'
      : status === 413 ? 'body_too_large' : 'bad_request';
    return reply.status(status).send(errorBody(code, status >= 500 ? 'Internal error' : err.message));
  });
  app.setNotFoundHandler((req, reply) => reply.status(404).send(errorBody('route_not_found', `No route ${req.method} ${req.url.split('?')[0]}`)));

  app.get('/v1/openapi.json', { schema: { hide: true } as any }, async () => app.swagger());

  await app.register(v1Routes);
  await app.register(eventsRoutes);
  await app.register(sdkRoutes);
  if (config.adapters.includes('ccapi')) await app.register(ccapiRoutes);
  await app.register(hookRoutes);
  if (config.plugins.length) {
    const loaded = await loadPlugins(app, config.plugins);
    app.log.info(`Plugins loaded: ${loaded.join(', ')}`);
  }

  // Health must say when setup is pending — the frontend decides by it.
  app.addHook('onSend', async (req, reply, payload) => {
    if (req.url === '/v1/health' && !isConfigured()) {
      return JSON.stringify({ ok: true, api_version: API_VERSION, setup_required: true });
    }
    return payload;
  });

  return app;
}

function startBackground(log: { info: (m: string) => void }): void {
  // Queue notifications only where they are delivered: on a copy (readonly / none) they would pile
  // up and reach the real recipients the day that copy runs with WORKERS=all.
  if (config.workers === 'all') startNotifications();
  startWorkers();
  log.info(`Workers: ${config.workers}`);
}

// --- PID file ----------------------------------------------------------------
//
// A starting instance terminates the previous one. Under a supervisor (systemd) that is harmful;
// CABINET_NO_PIDFILE=1 turns it off.
const USE_PID_FILE = process.env.CABINET_NO_PIDFILE !== '1';
const PID_FILE = join(__dirname, '..', 'backend.pid');

const KILL_WAIT_MS = 10000;

async function killPrevious(): Promise<void> {
  if (!USE_PID_FILE || !existsSync(PID_FILE)) return;
  let oldPid = NaN;
  try { oldPid = parseInt(readFileSync(PID_FILE, 'utf8').trim(), 10); } catch { /* unreadable: stale */ }
  if (isNaN(oldPid) || !isAlive(oldPid)) { try { unlinkSync(PID_FILE); } catch {} return; }

  if (!isOurBackend(oldPid)) {
    console.error(`${PID_FILE} names process ${oldPid}, which is not a backend from this directory; remove the file if it is stale`);
    process.exit(1);
  }

  try { process.kill(oldPid, 'SIGTERM'); } catch { /* gone in between */ }
  for (let waited = 0; waited < KILL_WAIT_MS; waited += 100) {
    if (!isAlive(oldPid)) { try { unlinkSync(PID_FILE); } catch {} return; }
    await sleep(100);
  }
  console.error(`Previous instance (PID ${oldPid}) did not stop within ${KILL_WAIT_MS / 1000}s; not starting`);
  process.exit(1);
}

function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (err: any) { return err?.code === 'EPERM'; }
}

function isOurBackend(pid: number): boolean {
  if (!existsSync('/proc/self')) return true;
  const root = realpathSync(join(__dirname, '..'));
  try {
    if (realpathSync(readlinkSync(`/proc/${pid}/cwd`)) === root) return true;
  } catch { }
  try {
    const cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
    return cmd.includes(root) || /(^|\/)(src\/index\.ts|dist\/index\.js)\0/.test(cmd);
  } catch {
    return !isAlive(pid);
  }
}

async function main(): Promise<void> {
  const app = await buildApp();

  // A promise nobody awaited must not end the process: a crash in the middle of a broadcast leaves
  // a send whose outcome nobody knows. The cause goes to the log and the cabinet keeps working.
  process.on('unhandledRejection', (reason) => {
    app.log.error({ err: reason }, 'Unhandled rejection: the process keeps running');
  });

  // The previous instance stops first: a migration (and the SQLite copy before it) must not run under
  // a process that is still writing to the same database. If the migration then fails, this process
  // exits and the cabinet is down — better than two versions of the code on one schema.
  await killPrevious();

  if (isConfigured()) {
    try {
      const { applied, backup } = await migrate(getDb(), config.db);
      if (applied.length) app.log.info(`Migrations applied: ${applied.join(', ')}${backup ? ` (backup: ${backup})` : ''}`);
    } catch (err: any) {
      // Do not serve a half-understood database.
      console.error(`Database: ${err?.message || err}`);
      process.exit(1);
    }
  }
  setOnInstalled(() => startBackground(app.log));

  const cleanup = () => {
    stopWorkers();
    // Only our own pid file: an instance without one must not delete another's.
    if (USE_PID_FILE) {
      try { if (readFileSync(PID_FILE, 'utf8').trim() === String(process.pid)) unlinkSync(PID_FILE); } catch {}
    }
    process.exit(0);
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);

  await app.listen({ port: config.port, host: config.host });
  if (USE_PID_FILE) writeFileSync(PID_FILE, String(process.pid));

  if (isConfigured()) {
    startBackground(app.log);
  } else {
    const token = getSetupToken();
    app.log.warn('==========================================================================');
    app.log.warn(' The cabinet is not installed. Open the setup page of your frontend and');
    app.log.warn(` enter this setup token:  ${token}`);
    app.log.warn(' (also saved next to the database as `setup-token`), or run `npm run setup`.');
    app.log.warn('==========================================================================');
  }
  app.log.info(`Cabinet backend ${CABINET_VERSION} (API ${API_VERSION}) on http://${config.host}:${config.port}`);
}

// Run only when started directly, not when imported (tests, scripts).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => { console.error(err); process.exit(1); });
}
