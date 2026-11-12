/**
 * Transports and formats — the two replaceable halves of a notification.
 *
 * A **format** turns a domain event into a message: the body, the signatures,
 * the headers, and what counts as delivered. Everything the recipient sees is
 * in its one file (`formats/ccapi.ts` for the cryptocurrencyapi.net IPN).
 *
 * A **transport** delivers a message: HTTP POST, SMTP, a messenger API. It
 * knows nothing about the body.
 *
 * Both declare their settings as a JSON Schema; a channel's settings form is the
 * transport's schema plus the format's, so a new transport or format needs no
 * frontend change. Plugins register their own with `defineTransport` /
 * `defineFormat` (see `plugins.ts`).
 */

import { type TObject, type Static } from '@sinclair/typebox';
import type { DomainEvent } from '../events/bus.js';

/** What a format produces and a transport delivers. */
export interface Message {
  /** Body to send, already serialised. */
  body: string;
  /** For transports with a subject line (e-mail). */
  subject?: string;
  contentType?: string;
  headers?: Record<string, string>;
}

/** What a transport reports after one attempt. */
export interface DeliveryResult {
  /** The transport got through; whether it counts as delivered is the format's call (`delivered`). */
  code: number | null;
  response: string | null;
  /** Transport-level failure worth retrying (timeout, 5xx, SMTP 4xx). */
  retry: boolean;
  /** Transport-level success: for HTTP — a response was received. */
  ok: boolean;
}

/** Context a format gets when rendering. */
export interface FormatContext {
  /** Channel settings (transport + format fields). */
  settings: Record<string, any>;
  /** The newest merchant API key, or '' — the default IPN signing key of ccapi. */
  newestApiKey: string;
}

export interface FormatDef<S extends TObject = TObject> {
  id: string;
  name: string;
  description?: string;
  /** Transports this format can be sent by. */
  transports: string[];
  /** Format-specific settings, shown in the channel form. */
  settings?: S;
  /** Settings shown masked in the interface. */
  secret_fields?: string[];
  /** Whether the recipient gets this event at all (on top of the channel's event list). */
  select?(event: DomainEvent): boolean;
  /** Event → message. Called on every attempt, so a fixed format applies to resends. */
  render(event: DomainEvent, ctx: FormatContext): Message;
  /** Did the recipient accept it? Default: transport said ok. */
  delivered?(result: DeliveryResult): boolean;
  /** A sample event for documentation and the channel "test" button. */
  example?: Partial<DomainEvent>;
}

export interface TransportDef<S extends TObject = TObject> {
  id: string;
  name: string;
  description?: string;
  settings: S;
  secret_fields?: string[];
  /** Formats this transport understands; `*` — any. */
  formats: string[];
  retry: { max_attempts: number; delay_ms: number };
  /** What is wrong with the channel settings beyond their schema; `null` — nothing. */
  validate?(settings: Static<S> & Record<string, any>): string | null;
  /**
   * Where a message for this event goes, from channel settings and the
   * event. Returning '' skips the event (logged). The webhook transport also
   * honours the per-address `callback_url` override here.
   */
  destination(settings: Static<S> & Record<string, any>, event: DomainEvent): string;
  deliver(settings: Static<S> & Record<string, any>, destination: string, message: Message): Promise<DeliveryResult>;
}

const transports = new Map<string, TransportDef<any>>();
const formats = new Map<string, FormatDef<any>>();

export function defineTransport<S extends TObject>(def: TransportDef<S>): TransportDef<S> {
  transports.set(def.id, def);
  return def;
}

export function defineFormat<S extends TObject>(def: FormatDef<S>): FormatDef<S> {
  formats.set(def.id, def);
  return def;
}

export function getTransport(id: string): TransportDef<any> | undefined { return transports.get(id); }
export function getFormat(id: string): FormatDef<any> | undefined { return formats.get(id); }
export function allTransports(): TransportDef<any>[] { return [...transports.values()]; }
export function allFormats(): FormatDef<any>[] { return [...formats.values()]; }

/** Settings schema of a channel: transport fields + format fields (plain JSON Schema). */
export function channelSettingsSchema(transport: TransportDef<any>, format: FormatDef<any> | undefined): {
  type: 'object'; properties: Record<string, any>; required: string[];
} {
  return {
    type: 'object',
    properties: { ...(transport.settings?.properties || {}), ...(format?.settings?.properties || {}) },
    required: [...((transport.settings as any)?.required || []), ...((format?.settings as any)?.required || [])],
  };
}

/**
 * Check flat channel settings against a JSON Schema — TypeBox from the cabinet or
 * a plain object from a plugin. Applies defaults, converts numeric/boolean strings,
 * drops unknown fields. Returns the cleaned settings or a list of problems.
 */
export function checkFlatSettings(schema: { properties: Record<string, any>; required?: string[] }, value: Record<string, unknown>):
  { ok: true; value: Record<string, unknown> } | { ok: false; errors: string[] } {
  const out: Record<string, unknown> = {};
  const errors: string[] = [];
  const required = new Set(schema.required || []);
  for (const [name, prop] of Object.entries(schema.properties || {})) {
    let v = value[name];
    if ((v === undefined || v === null || v === '') && prop.default !== undefined) v = prop.default;
    if (v === undefined || v === null || (v === '' && required.has(name))) {
      if (required.has(name)) errors.push(`${name}: required`);
      continue;
    }
    const t = prop.type;
    if (t === 'integer' || t === 'number') {
      const n = typeof v === 'number' ? v : Number(v);
      if (!isFinite(n) || (t === 'integer' && !Number.isInteger(n))) { errors.push(`${name}: must be ${t === 'integer' ? 'an integer' : 'a number'}`); continue; }
      v = n;
    } else if (t === 'boolean') {
      v = v === true || v === 'true' || v === '1' || v === 1 || v === 'on';
    } else if (t === 'string') {
      if (typeof v !== 'string') v = String(v);
      if (prop.pattern && !new RegExp(prop.pattern).test(v as string)) { errors.push(`${name}: wrong format`); continue; }
    }
    out[name] = v;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: out };
}

export function secretFieldsOf(transport: TransportDef<any> | undefined, format: FormatDef<any> | undefined): string[] {
  return [...(transport?.secret_fields || []), ...(format?.secret_fields || [])];
}
