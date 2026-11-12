import { registerEvmChain } from './evm.js';

export function register() {
  registerEvmChain('polygon', {
    code: 'pol',
    symbol: 'POL',
    confirmations: 64,
    blockTime: 2,
    explorerAddress: 'https://polygonscan.com/address/',
    explorerTx: 'https://polygonscan.com/tx/',
    coinType: 60,
    addressRegex: /^0x[0-9a-fA-F]{40}$/,
    addressHint: '0x...',
    txHint: '0x + 64 hex',
    addressScan: true,
    tokenStandard: 'ERC-20',
    feeInfo: { label: 'Gas', unit: 'Gwei', method: 'getGasPrice', decimals: 0 },
  });
}
