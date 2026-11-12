/**
 * Plugins — the one way to extend the cabinet without a fork.
 *
 * A plugin is an ES module listed in `PLUGINS` (comma-separated paths) whose
 * default export is `{ name, register(cabinet) }`. Through `cabinet` it can:
 *
 * - add HTTP routes in its own API format (`cabinet.http`, a Fastify
 *   instance), authenticate the caller (`cabinet.auth`) and call methods
 *   (`cabinet.methods['addresses.create'](ctx, input)`);
 * - add a notification transport or format (`cabinet.transports.register`,
 *   `cabinet.formats.register`);
 * - react to domain events (`cabinet.events.on`).
 */

import type { FastifyInstance, FastifyRequest } from 'fastify';
import { resolve } from 'path';
import { pathToFileURL } from 'url';
import { methods, MethodError, type Ctx } from './methods/define.js';
import { sessionCtx, apiKeyCtx } from './methods/auth.js';
import { onDomainEvent, onUiEvent } from './events/bus.js';
import { defineTransport, defineFormat } from './notify/registry.js';
import { ctxOf } from './adapters/v1/index.js';

export interface Cabinet {
  http: FastifyInstance;
  methods: typeof methods;
  MethodError: typeof MethodError;
  auth: {
    /** Context from a request the way `/v1` reads it: Bearer session or `CCAPI-Key`. */
    fromRequest(req: FastifyRequest, via?: string): Promise<Ctx>;
    session(token: string, ip: string, userAgent?: string, via?: string): Promise<Ctx | null>;
    apiKey(key: string, ip: string, userAgent?: string, via?: string): Promise<Ctx>;
  };
  events: { on: typeof onDomainEvent; onUi: typeof onUiEvent };
  transports: { register: typeof defineTransport };
  formats: { register: typeof defineFormat };
  log: FastifyInstance['log'];
}

export interface CabinetPlugin {
  name: string;
  register(cabinet: Cabinet): void | Promise<void>;
}

export async function loadPlugins(app: FastifyInstance, paths: string[]): Promise<string[]> {
  const loaded: string[] = [];
  for (const p of paths) {
    const mod = await import(pathToFileURL(resolve(p)).href);
    const plugin: CabinetPlugin = mod.default;
    if (!plugin || typeof plugin.register !== 'function') throw new Error(`Plugin ${p}: default export must be { name, register(cabinet) }`);
    const name = plugin.name || p;
    await app.register(async (child) => {
      await plugin.register({
        http: child,
        methods,
        MethodError,
        auth: {
          fromRequest: (req, via = name) => ctxOf(req, via),
          session: (token, ip, ua = '', via = name) => sessionCtx(token, ip, ua, via),
          apiKey: (key, ip, ua = '', via = name) => apiKeyCtx(key, ip, ua, via),
        },
        events: { on: onDomainEvent, onUi: onUiEvent },
        transports: { register: defineTransport },
        formats: { register: defineFormat },
        log: child.log,
      });
    });
    loaded.push(name);
  }
  return loaded;
}
