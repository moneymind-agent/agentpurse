import { parseAbi } from 'viem';

export { agentPurseAbi, agentPurseBytecode } from './generated/agentPurse.ts';

/** The part of OpenZeppelin's ERC7984ERC20Wrapper the app calls (selectors checked against the deployed cUSDCMock). */
export const confidentialTokenAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function underlying() view returns (address)',
  'function rate() view returns (uint256)',
  'function confidentialBalanceOf(address account) view returns (bytes32)',
  'function confidentialTransfer(address to, bytes32 encryptedAmount, bytes inputProof) returns (bytes32)',
  'function wrap(address to, uint256 amount) returns (bytes32)',
  'event ConfidentialTransfer(address indexed from, address indexed to, bytes32 indexed amount)',
]);

/** USDCMock: a plain ERC-20 anyone may mint. */
export const underlyingAbi = parseAbi([
  'function name() view returns (string)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
  'function balanceOf(address account) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function mint(address to, uint256 amount)',
]);

/** ACL.persistAllowed: whether an account holds a lasting permission on a ciphertext handle. */
export const aclAbi = parseAbi(['function persistAllowed(bytes32 handle, address account) view returns (bool)']);
