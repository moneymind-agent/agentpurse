// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {euint64} from "@fhevm/solidity/lib/FHE.sol";

/// @title The part of ERC-7984 (confidential fungible token) that AgentPurse calls.
/// @notice Signatures follow OpenZeppelin Confidential Contracts' IERC7984.
interface IERC7984Minimal {
    /// @notice Encrypted balance handle of `account`.
    function confidentialBalanceOf(address account) external view returns (euint64);

    /// @notice Transfers an encrypted amount the caller is already allowed to use.
    /// @return transferred the amount actually moved (zero when the balance did not cover it)
    function confidentialTransfer(address to, euint64 amount) external returns (euint64 transferred);
}
