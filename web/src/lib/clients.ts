import { createPublicClient, defineChain, http, type Chain, type PublicClient } from 'viem';
import { sepolia } from 'viem/chains';
import type { AppConfig } from '../config.ts';

export function appChain(config: AppConfig): Chain {
  return defineChain({
    id: config.chainId,
    name: config.chainName,
    nativeCurrency: { name: 'tBNB', symbol: 'tBNB', decimals: 18 },
    rpcUrls: { default: { http: [config.rpcUrl] } },
    blockExplorers: { default: { name: 'BscScan', url: config.explorerUrl } },
    contracts: { multicall3: { address: '0xca11bde05977b3631167028862be2a173976ca11', blockCreated: 17422483 } },
    testnet: true,
  });
}

export type Clients = {
  readonly config: AppConfig;
  readonly chain: Chain;
  /** Reads BSC testnet over the public RPC; never asks a wallet. */
  readonly publicClient: PublicClient;
  /** Same chain, a node that keeps old logs; used for event history only. */
  readonly logsClient: PublicClient;
  /** Reads Ethereum Sepolia, only so the SDK can verify the FHE public key. */
  readonly keyVerificationClient: PublicClient;
};

export function createClients(config: AppConfig): Clients {
  const chain = appChain(config);
  const publicClient = createPublicClient({ chain, transport: http(config.rpcUrl, { retryCount: 2, timeout: 20_000 }) });
  const logsClient = createPublicClient({ chain, transport: http(config.logsRpcUrl, { retryCount: 2, timeout: 20_000 }) });
  const keyVerificationClient = createPublicClient({ chain: sepolia, transport: http(config.keyVerificationRpcUrl) });
  return { config, chain, publicClient: publicClient as PublicClient, logsClient: logsClient as PublicClient, keyVerificationClient: keyVerificationClient as PublicClient };
}
