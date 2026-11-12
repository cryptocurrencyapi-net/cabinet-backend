/**
 * `npm run reset-password` — set a new owner password from the server console.
 * There is no reset by e-mail: one owner, and whoever has the console has the
 * cabinet anyway. All sessions are ended.
 *
 *   npm run reset-password                       (asks)
 *   CABINET_NEW_PASSWORD=... npm run reset-password   (non-interactive)
 */
import { isConfigured } from '../config.js';
import { getDb, closeDb } from '../db/connection.js';
import { hashPassword } from '../shared/crypto.js';
import { MIN_PASSWORD } from '../methods/account.js';
import { askSecret, fail } from './common.js';

if (!isConfigured()) fail('The cabinet is not installed: run `npm run setup` first.');
const db = getDb();
const user = await db('users').orderBy('id', 'asc').first();
if (!user) fail('No owner in the database.');

let password = process.env.CABINET_NEW_PASSWORD || '';
if (!password) {
  password = await askSecret(`New password for ${user.email}`);
  if (password !== await askSecret('Repeat it')) fail('Passwords do not match.');
}
if (password.length < MIN_PASSWORD) fail(`At least ${MIN_PASSWORD} characters.`);

await db('users').where('id', user.id).update({ password_hash: await hashPassword(password), updated_at: Date.now() });
await db('sessions').where('user_id', user.id).delete();
console.log(`Password of ${user.email} changed; all sessions ended.`);
await closeDb();
