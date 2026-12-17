// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";

/// @title A small ERC-7984-shaped token for local tests and for a self-contained testnet demo.
/// @notice Balances and amounts are encrypted. A transfer larger than the balance moves zero
/// instead of reverting, as ERC-7984 does, so a failed transfer reveals nothing.
/// Anyone may mint: this token has no value and exists for tests only.
contract MockConfidentialToken is ZamaMultiChainConfig {
    string public constant name = "Mock Confidential USD";
    string public constant symbol = "mcUSD";
    uint8 public constant decimals = 6;

    mapping(address account => euint64 balance) private _balances;

    event ConfidentialTransfer(address indexed from, address indexed to, euint64 indexed amount);

    error UnauthorizedUseOfEncryptedAmount(euint64 amount, address user);

    function confidentialBalanceOf(address account) external view returns (euint64) {
        return _balances[account];
    }

    /// @notice Test faucet: mints a clear amount to `to`.
    function mint(address to, uint64 amount) external {
        _credit(to, FHE.asEuint64(amount));
        emit ConfidentialTransfer(address(0), to, _balances[to]);
    }

    function confidentialTransfer(
        address to,
        externalEuint64 encryptedAmount,
        bytes calldata inputProof
    ) external returns (euint64) {
        return _transfer(msg.sender, to, FHE.fromExternal(encryptedAmount, inputProof));
    }

    function confidentialTransfer(address to, euint64 amount) external returns (euint64) {
        require(FHE.isAllowed(amount, msg.sender), UnauthorizedUseOfEncryptedAmount(amount, msg.sender));
        return _transfer(msg.sender, to, amount);
    }

    function _transfer(address from, address to, euint64 amount) private returns (euint64 transferred) {
        euint64 balance = _balances[from];
        ebool covered = FHE.le(amount, balance);
        transferred = FHE.select(covered, amount, FHE.asEuint64(0));

        euint64 newFrom = FHE.sub(balance, transferred);
        _balances[from] = newFrom;
        FHE.allowThis(newFrom);
        FHE.allow(newFrom, from);

        _credit(to, transferred);

        FHE.allowThis(transferred);
        FHE.allow(transferred, from);
        FHE.allow(transferred, to);
        FHE.allowTransient(transferred, msg.sender);
        emit ConfidentialTransfer(from, to, transferred);
    }

    function _credit(address to, euint64 amount) private {
        euint64 newTo = FHE.add(_balances[to], amount);
        _balances[to] = newTo;
        FHE.allowThis(newTo);
        FHE.allow(newTo, to);
    }
}
