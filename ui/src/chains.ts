import { createConfig } from 'wagmi';
import { injected } from 'wagmi/connectors';
import { baseSepolia, unichainSepolia } from 'wagmi/chains';
import { defineChain } from 'viem';
import { API_BASE, proxyTransport } from './lib/proxy';

// Reactive Lasna is read-only for the UI. Confirm the RPC and explorer URLs with the developer.
export const reactiveLasna = defineChain({
  id: 5318007,
  name: 'Reactive Lasna',
  nativeCurrency: { name: 'Reactive', symbol: 'REACT', decimals: 18 },
  rpcUrls: { default: { http: [`${API_BASE}/rpc?chain=lasna`] } },
  testnet: true,
});

// Reads go through the cached Vercel proxy so the browser never talks to a rate-limited
// public node. Writes still use the wallet's own provider via the connector.
export const wagmiConfig = createConfig({
  chains: [baseSepolia, unichainSepolia],
  connectors: [injected()],
  transports: {
    [baseSepolia.id]: proxyTransport('base'),
    [unichainSepolia.id]: proxyTransport('unichain'),
  },
});

export const NETWORKS = [
  { chain: baseSepolia, sub: 'Testnet · deposits and orders', tx: 'https://sepolia.basescan.org/tx/' },
  { chain: unichainSepolia, sub: 'Testnet · cross-chain vault', tx: 'https://sepolia.uniscan.xyz/tx/' },
] as const;
