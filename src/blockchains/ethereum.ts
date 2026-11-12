import { registerEvmChain } from './evm.js';

export function register() {
  registerEvmChain('ethereum', {
    code: 'eth',
    symbol: 'ETH',
    confirmations: 12,
    blockTime: 12,
    explorerAddress: 'https://etherscan.io/address/',
    explorerTx: 'https://etherscan.io/tx/',
    coinType: 60,
    addressRegex: /^0x[0-9a-fA-F]{40}$/,
    addressHint: '0x...',
    txHint: '0x + 64 hex',
    addressScan: true,
    tokenStandard: 'ERC-20',
    feeInfo: { label: 'Gas', unit: 'Gwei', method: 'getGasPrice', decimals: 0 },
  });
}
