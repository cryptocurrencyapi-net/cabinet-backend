import { registerEvmChain } from './evm.js';

export function register() {
  registerEvmChain('bsc', {
    code: 'bsc',
    symbol: 'BNB',
    confirmations: 64,
    blockTime: 0.45,
    explorerAddress: 'https://bscscan.com/address/',
    explorerTx: 'https://bscscan.com/tx/',
    coinType: 60,
    addressRegex: /^0x[0-9a-fA-F]{40}$/,
    addressHint: '0x...',
    txHint: '0x + 64 hex',
    addressScan: true,
    tokenStandard: 'BEP-20',
    feeInfo: { label: 'Gas', unit: 'Gwei', method: 'getGasPrice', decimals: 0 },
  });
}
