/**
 * The method catalogue. Importing this module defines every method; adapters
 * and plugins call them through `methods['group.name']` or the exports.
 */
import './auth.js';
import './meta.js';
import './account.js';
import './settings.js';
import './wallets.js';
import './addresses.js';
import './tokens.js';
import './deposits.js';
import './sends.js';
import './notifications.js';
import './setup.js';

export { methods, MethodError, type Ctx, type Method } from './define.js';
export { sessionCtx, apiKeyCtx } from './auth.js';
