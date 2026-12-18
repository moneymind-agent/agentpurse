// Every address and endpoint the app uses. Edit here, or override per visit in the URL:
//   ?purse=0x…   the AgentPurse to load
//   ?from=123    the block the purse was deployed in (where the event scan starts)
//   ?rpc=https://…   another BSC testnet RPC
//   ?logs=https://…  another RPC for event history
//   ?permit=legacy   sign the older (v1) decryption permit instead of the unified one
import { getAddress, isAddress, type Address } from 'viem';

export type AppConfig = {
  readonly chainId: 97;
  readonly chainName: string;
  readonly rpcUrl: string;
  /**
   * RPC used for event history only. The main public node prunes logs after about an hour
   * (checked 2026-12-17); this one keeps them and answers 5000 blocks per query.
   */
  readonly logsRpcUrl: string;
  readonly logsChunk: bigint;
  /** Ethereum Sepolia RPC: the SDK checks the FHE public key against KMSGeneration there. */
  readonly keyVerificationRpcUrl: string;
  readonly relayerUrl: string;
  readonly explorerUrl: string;
  /**
   * Lowest gas price a key held by the page offers. The public node sometimes answers
   * eth_gasPrice with 0 (seen 2026-12-18); a transaction priced at that is not mined.
   */
  readonly minGasPrice: bigint;
  /** AgentPurse address; empty until one is deployed. */
  readonly purse: Address | '';
  /** Block the purse was deployed in; 0 = unknown, scan the most recent blocks only. */
  readonly purseFromBlock: bigint;
  /** cUSDCMock, the ERC-7984 wrapper the purse pays in (6 decimals). */
  readonly token: Address;
  /** USDCMock, its plain ERC-20 underlying with an open mint. */
  readonly underlying: Address;
  readonly decimals: number;
  readonly symbol: string;
  /** FHEVM host contracts on chain 97; used for display and for the ACL read. */
  readonly fhevm: {
    readonly acl: Address;
    readonly fhevmExecutor: Address;
    readonly inputVerifier: Address;
    readonly kmsVerifier: Address;
    readonly decryption: Address;
    readonly inputVerification: Address;
  };
  readonly permit: 'unified' | 'legacy';
  /** Defaults offered in the "deploy your own purse" form. */
  readonly deployDefaults: { readonly vetoWindowSeconds: number; readonly maxStrikes: number };
};

export const defaultConfig: AppConfig = {
  chainId: 97,
  chainName: 'BNB Smart Chain Testnet',
  rpcUrl: 'https://bsc-testnet-rpc.publicnode.com',
  logsRpcUrl: 'https://bsc-prebsc-dataseed.bnbchain.org',
  logsChunk: 5000n,
  keyVerificationRpcUrl: 'https://ethereum-sepolia-rpc.publicnode.com',
  relayerUrl: 'https://relayer.testnet.zama.org',
  explorerUrl: 'https://testnet.bscscan.com',
  minGasPrice: 100_000_000n,
  purse: '',
  purseFromBlock: 0n,
  token: '0xbD875FBC6048461f703691793049Da082CeF9e78',
  underlying: '0xF468c93b4F9c5Fc72698d0674B7C5c61ceD124DC',
  decimals: 6,
  symbol: 'cUSDC',
  fhevm: {
    acl: '0x9Adac873Ae2f737AF011f0778305Cff0B220ac36',
    fhevmExecutor: '0x24f6bBCd97E2FE90E43cb9C32B89A9828d8Ece08',
    inputVerifier: '0xDd378841F0125656b97818d9d371e1027Df4c424',
    kmsVerifier: '0x1F7CAD0c05fDED5F988683AdfDB4F242b310cdcB',
    decryption: '0x5D8BD78e2ea6bbE41f26dFe9fdaEAa349e077478',
    inputVerification: '0x483b9dE06E4E4C7D35CCf5837A1668487406D955',
  },
  permit: 'unified',
  deployDefaults: { vetoWindowSeconds: 3600, maxStrikes: 3 },
};

/** Applies the URL overrides. `search` is `location.search`; pass '' under node. */
export function resolveConfig(search: string, base: AppConfig = defaultConfig): AppConfig {
  const q = new URLSearchParams(search);
  const purseParam = q.get('purse');
  const from = q.get('from');
  const rpc = q.get('rpc');
  const logs = q.get('logs');
  return {
    ...base,
    purse: purseParam && isAddress(purseParam, { strict: false }) ? getAddress(purseParam) : base.purse,
    purseFromBlock: from && /^\d+$/.test(from) ? BigInt(from) : base.purseFromBlock,
    rpcUrl: rpc && /^https?:\/\//.test(rpc) ? rpc : base.rpcUrl,
    logsRpcUrl: logs && /^https?:\/\//.test(logs) ? logs : base.logsRpcUrl,
    permit: q.get('permit') === 'legacy' ? 'legacy' : base.permit,
  };
}
