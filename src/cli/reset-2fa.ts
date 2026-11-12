/**
 * `npm run reset-2fa` — turn two-factor authentication off from the server
 * console, for a lost authenticator. All sessions are ended.
 */
import { isConfigured } from '../config.js';
import { getDb, closeDb } from '../db/connection.js';
import { fail } from './common.js';

if (!isConfigured()) fail('The cabinet is not installed: run `npm run setup` first.');
const db = getDb();
const user = await db('users').orderBy('id', 'asc').first();
if (!user) fail('No owner in the database.');
await db('users').where('id', user.id).update({ totp_secret: null, totp_enabled: false, updated_at: Date.now() });
await db('sessions').where('user_id', user.id).delete();
console.log(`2FA of ${user.email} is off; all sessions ended. Enable it again in the account settings.`);
await closeDb();
