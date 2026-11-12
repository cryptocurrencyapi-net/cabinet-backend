/** How `/v1` reports errors: an HTTP status and `{"error": {"code", "message", ...}}`. */

import { Type } from '@sinclair/typebox';
import type { ErrorKind } from '../../methods/define.js';

export const STATUS_BY_KIND: Record<ErrorKind, number> = {
  invalid: 400,
  unauthorized: 401,
  forbidden: 403,
  not_found: 404,
  conflict: 409,
  too_early: 425,
  rate_limited: 429,
  upstream: 502,
  unavailable: 503,
};

export const ErrorResponse = Type.Object({
  error: Type.Object({
    code: Type.String({ description: 'Stable machine-readable code' }),
    message: Type.String({ description: 'English text, fit to show' }),
  }, { additionalProperties: true, description: 'Extra fields depend on the code: `details`, `available_in_ms`, `retry_after_ms`, `value`, ...' }),
});

export function errorBody(code: string, message: string, extra: Record<string, unknown> = {}) {
  return { error: { code, message, ...extra } };
}
