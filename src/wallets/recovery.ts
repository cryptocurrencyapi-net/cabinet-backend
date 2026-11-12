import { getDb } from '../db/connection.js';
import { decrypt } from '../shared/crypto.js';
import { config } from '../config.js';
import { getBlockchainConfig } from '../shared/blockchains.js';

const WALLET_HINT: Record<number, string> = {
  60: 'MetaMask, Ledger, Trezor and other EVM wallets use this path by default.',
  195: 'TronLink and other TRON wallets use this path by default.',
  607: 'This is the SLIP-0010 path TON wallets use for a BIP-39 phrase. Note that\n'
     + 'most TON wallets expect their own 24-word phrase instead — import this one\n'
     + 'as a BIP-39 seed, not as a TON mnemonic.',
};

const UTXO_HINT = 'Electrum (as a BIP39 seed), Ledger, Trezor and Trust Wallet use this path by\n'
  + 'default. N is the address index within account 0.';

function pad(v: string, width: number): string {
  return v.length >= width ? v : v + ' '.repeat(width - v.length);
}

function section(title: string): string {
  return `${title}\n${'-'.repeat(title.length)}`;
}

export interface RecoveryFile {
  filename: string;
  body: string;
}

export async function buildRecoveryFile(wallet: any, exportedAt: number): Promise<RecoveryFile> {
  const db = getDb();
  const cfg = getBlockchainConfig(wallet.blockchain);
  const mnemonic = decrypt(wallet.seed_encrypted, config.encryptionKey);
  const path = cfg.derivationPath || `m/44'/${cfg.coinType}'/0'/0/N`;

  const rows = await db('addresses')
    .where('wallet_id', wallet.id)
    .orderBy('path_index', 'asc')
    .orderBy('id', 'asc');

  const derived = rows.filter((r: any) => r.path_index >= 0);
  const imported = rows.filter((r: any) => r.path_index < 0);
  const maxIndex = derived.reduce((m: number, r: any) => Math.max(m, r.path_index), 0);
  const addrWidth = Math.max(10, ...rows.map((r: any) => r.address.length));

  const out: string[] = [];
  out.push('Cabinet — wallet recovery');
  out.push('=========================');
  out.push('');
  out.push(`Wallet:    ${wallet.name || wallet.blockchain} (${wallet.blockchain})`);
  out.push(`Exported:  ${new Date(exportedAt).toISOString().replace('T', ' ').slice(0, 19)} UTC`);
  out.push('');
  out.push(section('SECRET RECOVERY PHRASE'));
  out.push('');
  out.push(`    ${mnemonic}`);
  out.push('');
  out.push('Anyone who reads these words owns every coin in this wallet. Keep this file');
  out.push('offline and delete it from any machine that touches the internet.');
  out.push('');
  out.push(section('DERIVATION PATH'));
  out.push('');
  out.push(`    ${path}`);
  out.push('');
  const hint = cfg.utxo ? UTXO_HINT : WALLET_HINT[cfg.coinType];
  if (hint) out.push(hint);
  if (cfg.utxo) {
    out.push('A wallet app finds addresses by scanning up to its gap limit — usually 20');
    out.push('unused in a row. If the highest index below is past that, raise the limit');
    out.push('(Electrum console: wallet.change_gap_limit(N)) to see every address.');
  } else {
    out.push('Restoring the phrase gives you address N=0. Every other address below is the');
    out.push('same phrase at a different N — add accounts until you reach the one you need.');
  }
  out.push('');

  out.push(section('ADDRESSES DERIVED FROM THE PHRASE'));
  out.push('');
  if (derived.length === 0) {
    out.push('    (none)');
  } else {
    out.push(`    ${pad('N', 6)}${pad('ADDRESS', addrWidth + 2)}LABEL`);
    for (const r of derived) {
      out.push(`    ${pad(String(r.path_index), 6)}${pad(r.address, addrWidth + 2)}${r.label || ''}`.trimEnd());
    }
    out.push('');
    out.push(`Highest index in use: ${maxIndex}. A wallet app that stops at the first few`);
    out.push('accounts will not show the rest until you add them.');
  }
  out.push('');

  out.push(section('NOT COVERED BY THIS FILE'));
  out.push('');
  if (imported.length === 0) {
    out.push('Nothing — every address in this wallet comes from the phrase above.');
  } else {
    out.push(`${imported.length} address(es) were added by importing an outside private key. The`);
    out.push('recovery phrase has nothing to do with them and will not restore them:');
    out.push('');
    for (const r of imported) {
      out.push(`    ${pad(r.address, addrWidth + 2)}${r.label || ''}`.trimEnd());
    }
    out.push('');
    out.push('Their private keys exist only inside this cabinet. Move whatever is on them');
    out.push('to an address from the list above before you decommission it.');
  }
  out.push('');

  const slug = String(wallet.name || wallet.blockchain).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const stamp = new Date(exportedAt).toISOString().slice(0, 10);
  return {
    filename: `cabinet-recovery-${slug || wallet.blockchain}-${stamp}.txt`,
    body: out.join('\n'),
  };
}
