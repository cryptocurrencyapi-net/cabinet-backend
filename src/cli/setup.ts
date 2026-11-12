/**
 * `npm run setup` — install from the terminal: the same steps and checks as the
 * web wizard (`setup.*` methods), for servers without a frontend yet and for
 * automation.
 */
import { isConfigured } from '../config.js';
import '../methods/index.js';
import { methods, MethodError, type Ctx } from '../methods/define.js';
import { closeDb } from '../db/connection.js';
import { DEFAULT_CORE_URL } from '../methods/settings.js';
import { ask, askSecret, fail } from './common.js';

if (isConfigured()) fail('The cabinet is already installed (.env with ENCRYPTION_KEY exists).');

const ctx: Ctx = { actor: { kind: 'setup' }, ip: '127.0.0.1', user_agent: 'cli', via: 'cli' };
const call = async (name: string, input: Record<string, unknown>) => {
  try { return await methods[name](ctx, input); } catch (err) {
    if (err instanceof MethodError) fail(`${err.code}: ${err.message}`);
    throw err;
  }
};

console.log('Cabinet setup. Press Enter to accept a [default].\n');

const dbType = (await ask('Database type (sqlite/mysql)', 'sqlite')).toLowerCase() === 'mysql' ? 'mysql' : 'sqlite';
const db: Record<string, unknown> = { type: dbType };
if (dbType === 'sqlite') {
  db.path = await ask('SQLite file', './data/cabinet.db');
} else {
  db.host = await ask('MySQL host', 'localhost');
  db.port = parseInt(await ask('MySQL port', '3306'), 10);
  db.name = await ask('Database name', 'cabinet');
  db.user = await ask('User', 'root');
  db.pass = await askSecret('Password');
}
const state: any = await call('setup.checkDatabase', { db });

if (!state.empty) fail('That database already holds a cabinet: use an empty one.');
const email = await ask('Owner e-mail');
const password = await askSecret('Owner password (8+ characters)');
if (password !== await askSecret('Repeat it')) fail('Passwords do not match.');

const coreUrl = await ask('Service URL', DEFAULT_CORE_URL);
const coreKey = await askSecret('Service API key');
const credits: any = await call('setup.checkCore', { core_url: coreUrl, core_api_key: coreKey });
console.log(`  key works, credits: ${credits.credits}`);
const signature = await ask('Callback signature key from your service account (empty — skip)', '');

console.log('\nHow will the service deliver events?');
console.log('  - a public HTTPS URL of this backend (instant, recommended), or');
console.log('  - nothing: the cabinet polls the service every 10 seconds.');
const callback = await ask('Public URL (empty — polling)', '');
if (callback) {
  console.log('  (the URL is checked when the backend runs: it must reach /hook/_probe of this process)');
}

const webhook = await ask('Your webhook URL for payment notifications (IPN), empty — later', '');
const input: Record<string, unknown> = {
  db,
  owner: { email, password },
  core: { url: coreUrl, api_key: coreKey, signature_secret: signature },
  callback_base_url: callback,
};
if (webhook) input.webhook = { url: webhook };
await call('setup.apply', input);
console.log('\nInstalled. Start the backend: npm start, then sign in.');
await closeDb();
process.exit(0);
