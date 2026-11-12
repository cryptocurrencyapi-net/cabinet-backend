import { registerUtxoChain, type UtxoNetwork } from './utxo.js';

const DUST = 'Outputs below 546 satoshi (dust) are not relayed by the network.';

export const UTXO_NETWORKS: UtxoNetwork[] = [
  {
    name: 'bitcoin', code: 'btc', symbol: 'BTC', confirmations: 6, blockTime: 600, coinType: 0,
    explorerAddress: 'https://mempool.space/address/', explorerTx: 'https://mempool.space/tx/',
    addressType: 'p2wpkh', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80, hrp: 'bc',
    feeUnit: 'sat/vB', replaceByFee: true, cpfp: true, addressHint: 'bc1q...',
    sendHint: `${DUST} Taproot (bc1p…) and P2WSH recipients are not supported by the service.`,
  },
  {
    name: 'litecoin', code: 'ltc', symbol: 'LTC', confirmations: 12, blockTime: 150, coinType: 2,
    explorerAddress: 'https://litecoinspace.org/address/', explorerTx: 'https://litecoinspace.org/tx/',
    addressType: 'p2wpkh', pubKeyHash: 0x30, scriptHash: 0x32, wif: 0xb0, hrp: 'ltc',
    feeUnit: 'litoshi/vB', replaceByFee: true, cpfp: true, addressHint: 'ltc1q...',
    sendHint: `${DUST} P2SH recipients only in the M… form; MWEB and P2WSH recipients are not supported by the service.`,
  },
  {
    name: 'dogecoin', code: 'doge', symbol: 'DOGE', confirmations: 40, blockTime: 60, coinType: 3,
    explorerAddress: 'https://blockchair.com/dogecoin/address/', explorerTx: 'https://blockchair.com/dogecoin/transaction/',
    addressType: 'p2pkh', pubKeyHash: 0x1e, scriptHash: 0x16, wif: 0x9e,
    feeUnit: 'koinu/B', replaceByFee: true, cpfp: true, addressHint: 'D...',
    sendHint: 'Outputs below 0.01 DOGE (dust) are not relayed by the network.',
  },
  {
    name: 'bitcoincash', title: 'Bitcoin Cash', code: 'bch', symbol: 'BCH', confirmations: 6, blockTime: 600, coinType: 145,
    explorerAddress: 'https://blockchair.com/bitcoin-cash/address/', explorerTx: 'https://blockchair.com/bitcoin-cash/transaction/',
    addressType: 'p2pkh', pubKeyHash: 0x00, scriptHash: 0x05, wif: 0x80, cashAddrPrefix: 'bitcoincash',
    feeUnit: 'sat/B', replaceByFee: false, cpfp: false, addressHint: 'bitcoincash:q...',
    sendHint: `${DUST} Addresses in CashAddr only (bitcoincash:q…, the prefix may be left out): a legacy 1… address is not accepted.`,
  },
  {
    name: 'dash', code: 'dash', symbol: 'DASH', confirmations: 6, blockTime: 150, coinType: 5,
    explorerAddress: 'https://blockchair.com/dash/address/', explorerTx: 'https://blockchair.com/dash/transaction/',
    addressType: 'p2pkh', pubKeyHash: 0x4c, scriptHash: 0x10, wif: 0xcc,
    feeUnit: 'duff/B', replaceByFee: false, cpfp: true, addressHint: 'X...',
    sendHint: DUST,
  },
];

export function register(): void {
  for (const net of UTXO_NETWORKS) registerUtxoChain(net);
}
