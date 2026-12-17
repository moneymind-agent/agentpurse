// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {FHE, ebool, euint64, externalEuint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaMultiChainConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {IERC7984Minimal} from "./interfaces/IERC7984Minimal.sol";

/// @title AgentPurse: a spending account for AI agents whose rules the agent cannot read.
/// @notice An owner holds a confidential token (ERC-7984) in this contract and lets software agents
/// pay from it. Every limit is encrypted: the cap per payment, the budget per period, the amount
/// above which a payment to an unknown payee is held back, and the running total spent. A payment
/// that breaks a rule does not revert. It moves an encrypted zero, so the chain shows the same
/// transaction either way and nobody watching can learn where the limits are.
///
/// The agent itself is not given the limits. It learns one thing per payment: how much went
/// through. Each refusal adds to an encrypted strike count, and at `maxStrikes` the agent is locked
/// without being told. An attacker who takes over an agent (a stolen key, a prompt injection)
/// cannot read the size of the purse or the limits, and cannot search for them by trial and error
/// for longer than the strike count allows.
///
/// What is public: the owner, the agents' addresses, the payees' addresses, the list of trusted
/// payees, the period length, the veto window, and the fact that a payment was attempted.
/// What is encrypted: every amount, every limit, the strike count, and whether a payment passed.
contract AgentPurse is ZamaMultiChainConfig {
    struct Agent {
        bool active;
        uint48 period; // seconds; the budget refills when a period ends
        uint48 periodStart;
        euint64 cap; // most one payment may move
        euint64 budget; // most one period may move
        euint64 spent; // moved or reserved in the current period
        euint64 strikes; // refused payments since the owner last cleared them
    }

    enum HoldState {
        Pending,
        Released,
        Vetoed
    }

    struct Hold {
        address agent;
        address payee;
        uint48 releaseAt;
        uint48 periodStart; // the agent's period the reservation was booked in
        HoldState state;
        euint64 amount; // may be an encrypted zero: every payment to an unknown payee opens a hold
    }

    address public owner;
    address public pendingOwner;
    /// @notice An address that may decrypt every agent's limits, spending and strikes; zero for none.
    address public auditor;
    IERC7984Minimal public immutable token;
    /// @notice Seconds a held payment waits before anyone may release it.
    uint48 public vetoWindow;
    /// @notice Refusals after which an agent is locked until the owner clears its strikes.
    uint64 public maxStrikes;

    /// @dev Payments to an unknown payee at or below this go out at once; above it they are held.
    euint64 private _payeeThreshold;

    mapping(address agent => Agent) private _agents;
    address[] private _agentList;
    mapping(address payee => bool) public trustedPayee;
    /// @dev Every payee whose trust was ever set, so a wallet can list them without reading logs.
    address[] private _payeeList;
    mapping(address payee => bool) private _payeeListed;
    Hold[] private _holds;

    event OwnershipTransferStarted(address indexed from, address indexed to);
    event OwnershipTransferred(address indexed from, address indexed to);
    event AuditorSet(address indexed auditor);
    event AgentSet(address indexed agent, uint48 period);
    event AgentRevoked(address indexed agent);
    event StrikesCleared(address indexed agent);
    event PayeeTrustSet(address indexed payee, bool trusted);
    event PayeeThresholdSet();
    event VetoWindowSet(uint48 vetoWindow);
    event MaxStrikesSet(uint64 maxStrikes);
    /// @param sent handle of the amount that left at once (the agent, the owner and the auditor may decrypt)
    /// @param held handle of the amount put on hold; `holdId` is `type(uint256).max` for a trusted payee
    event Payment(address indexed agent, address indexed payee, uint256 holdId, euint64 sent, euint64 held);
    event HoldReleased(uint256 indexed holdId, euint64 sent);
    event HoldVetoed(uint256 indexed holdId);
    event Withdrawn(address indexed to, euint64 sent);

    error NotOwner();
    error NotPendingOwner();
    error NotAgent();
    error ZeroAddress();
    error ZeroPeriod();
    error ZeroStrikes();
    error HoldNotPending(uint256 holdId);
    error HoldNotDue(uint256 holdId, uint48 releaseAt);
    error PayeeIsPurse();

    modifier onlyOwner() {
        require(msg.sender == owner, NotOwner());
        _;
    }

    /// @param token_ the ERC-7984 token the purse pays in
    /// @param vetoWindow_ seconds a held payment waits
    /// @param maxStrikes_ refusals before an agent is locked
    constructor(IERC7984Minimal token_, uint48 vetoWindow_, uint64 maxStrikes_) {
        require(address(token_) != address(0), ZeroAddress());
        require(maxStrikes_ != 0, ZeroStrikes());
        owner = msg.sender;
        token = token_;
        vetoWindow = vetoWindow_;
        maxStrikes = maxStrikes_;
        // Until the owner sets a threshold it is zero: every payment to an unknown payee is held.
        _payeeThreshold = FHE.asEuint64(0);
        FHE.allowThis(_payeeThreshold);
        FHE.allow(_payeeThreshold, msg.sender);
        emit OwnershipTransferred(address(0), msg.sender);
    }

    // ───────────────────────────── owner: policy ─────────────────────────────

    /// @notice Adds an agent or replaces its limits. Spending and strikes of the current period are kept
    /// when the agent exists already, so tightening a limit takes effect at once.
    /// @param cap encrypted most-per-payment, with its own proof
    /// @param budget encrypted most-per-period, with its own proof
    /// @param period seconds after which the budget refills
    function setAgent(
        address agent,
        externalEuint64 cap,
        bytes calldata capProof,
        externalEuint64 budget,
        bytes calldata budgetProof,
        uint48 period
    ) external onlyOwner {
        require(agent != address(0), ZeroAddress());
        require(period != 0, ZeroPeriod());
        Agent storage a = _agents[agent];
        if (!a.active) {
            if (a.period == 0) _agentList.push(agent);
            a.active = true;
            a.periodStart = uint48(block.timestamp);
            a.spent = FHE.asEuint64(0);
            a.strikes = FHE.asEuint64(0);
        }
        a.period = period;
        a.cap = FHE.fromExternal(cap, capProof);
        a.budget = FHE.fromExternal(budget, budgetProof);
        _grantPolicy(a);
        _grantCounters(a);
        emit AgentSet(agent, period);
    }

    /// @notice Stops an agent. Its holds stay as they are: veto them one by one if they should not go out.
    function revokeAgent(address agent) external onlyOwner {
        _agents[agent].active = false;
        emit AgentRevoked(agent);
    }

    /// @notice Clears an agent's strikes, which unlocks it if it was locked.
    function clearStrikes(address agent) external onlyOwner {
        Agent storage a = _agents[agent];
        a.strikes = FHE.asEuint64(0);
        _grantCounters(a);
        emit StrikesCleared(agent);
    }

    function setTrustedPayee(address payee, bool trusted) external onlyOwner {
        require(payee != address(0), ZeroAddress());
        trustedPayee[payee] = trusted;
        if (!_payeeListed[payee]) {
            _payeeListed[payee] = true;
            _payeeList.push(payee);
        }
        emit PayeeTrustSet(payee, trusted);
    }

    /// @notice Sets the encrypted amount above which a payment to an unknown payee is held.
    function setPayeeThreshold(externalEuint64 threshold, bytes calldata proof) external onlyOwner {
        _payeeThreshold = FHE.fromExternal(threshold, proof);
        FHE.allowThis(_payeeThreshold);
        FHE.allow(_payeeThreshold, owner);
        if (auditor != address(0)) FHE.allow(_payeeThreshold, auditor);
        emit PayeeThresholdSet();
    }

    function setVetoWindow(uint48 vetoWindow_) external onlyOwner {
        vetoWindow = vetoWindow_;
        emit VetoWindowSet(vetoWindow_);
    }

    function setMaxStrikes(uint64 maxStrikes_) external onlyOwner {
        require(maxStrikes_ != 0, ZeroStrikes());
        maxStrikes = maxStrikes_;
        emit MaxStrikesSet(maxStrikes_);
    }

    /// @notice Names the auditor and lets it decrypt the current limits and counters of every agent.
    /// A former auditor keeps access to the handles it was given, as with any disclosed number,
    /// and gets none of the later ones.
    function setAuditor(address auditor_) external onlyOwner {
        auditor = auditor_;
        if (auditor_ != address(0)) {
            FHE.allow(_payeeThreshold, auditor_);
            uint256 n = _agentList.length;
            for (uint256 i = 0; i < n; ++i) {
                Agent storage a = _agents[_agentList[i]];
                FHE.allow(a.cap, auditor_);
                FHE.allow(a.budget, auditor_);
                FHE.allow(a.spent, auditor_);
                FHE.allow(a.strikes, auditor_);
            }
        }
        emit AuditorSet(auditor_);
    }

    // ───────────────────────────── owner: money ─────────────────────────────

    /// @notice Lets the owner (and the auditor) decrypt the purse's current token balance.
    /// To fund the purse, send the token to this contract's address; no call here is needed.
    function shareBalance() external onlyOwner returns (euint64 balance) {
        balance = token.confidentialBalanceOf(address(this));
        if (FHE.isInitialized(balance)) {
            FHE.allow(balance, owner);
            if (auditor != address(0)) FHE.allow(balance, auditor);
        }
    }

    /// @notice Sends an encrypted amount from the purse to `to`. Moves zero when the balance is short.
    function withdraw(address to, externalEuint64 amount, bytes calldata proof) external onlyOwner {
        require(to != address(0), ZeroAddress());
        euint64 sent = _send(to, FHE.fromExternal(amount, proof));
        FHE.allow(sent, owner);
        emit Withdrawn(to, sent);
    }

    function transferOwnership(address newOwner) external onlyOwner {
        pendingOwner = newOwner;
        emit OwnershipTransferStarted(owner, newOwner);
    }

    /// @notice The new owner takes over and gets access to the limits and counters as they stand.
    function acceptOwnership() external {
        require(msg.sender == pendingOwner, NotPendingOwner());
        emit OwnershipTransferred(owner, msg.sender);
        owner = msg.sender;
        pendingOwner = address(0);
        FHE.allow(_payeeThreshold, msg.sender);
        uint256 n = _agentList.length;
        for (uint256 i = 0; i < n; ++i) {
            Agent storage a = _agents[_agentList[i]];
            FHE.allow(a.cap, msg.sender);
            FHE.allow(a.budget, msg.sender);
            FHE.allow(a.spent, msg.sender);
            FHE.allow(a.strikes, msg.sender);
        }
    }

    // ───────────────────────────── agent ─────────────────────────────

    /// @notice An agent pays `payee` an encrypted amount. Never reverts on a broken limit.
    /// The amount goes out at once when it is within the cap and the budget, the agent is not locked,
    /// and the payee is trusted or the amount is at or below the payee threshold. Within the limits but
    /// above the threshold, it is held for the veto window. Otherwise nothing moves and a strike is
    /// counted. The agent may decrypt `sent` and `held` and nothing else.
    /// @return holdId id of the hold opened for an unknown payee, or `type(uint256).max` for a trusted one
    function pay(address payee, externalEuint64 amount, bytes calldata proof) external returns (uint256 holdId) {
        Agent storage a = _agents[msg.sender];
        require(a.active, NotAgent());
        require(payee != address(0), ZeroAddress());
        require(payee != address(this), PayeeIsPurse());
        _rollPeriod(a);

        (euint64 approved, ebool ok) = _check(a, FHE.fromExternal(amount, proof));

        euint64 sent;
        euint64 held;
        if (trustedPayee[payee]) {
            sent = _send(payee, approved);
            held = FHE.asEuint64(0);
            holdId = type(uint256).max;
        } else {
            euint64 instant = FHE.select(FHE.le(approved, _payeeThreshold), approved, FHE.asEuint64(0));
            held = FHE.sub(approved, instant);
            sent = _send(payee, instant);
            holdId = _openHold(msg.sender, payee, a.periodStart, held);
        }

        // What left or is reserved counts against the budget; a refusal counts as a strike.
        a.spent = FHE.add(a.spent, FHE.add(sent, held));
        a.strikes = FHE.add(a.strikes, FHE.asEuint64(FHE.not(ok)));
        _grantCounters(a);

        _grantOutcome(sent, msg.sender);
        _grantOutcome(held, msg.sender);
        emit Payment(msg.sender, payee, holdId, sent, held);
    }

    /// @dev The three rules, evaluated under encryption: cap, budget, not locked.
    function _check(Agent storage a, euint64 asked) private returns (euint64 approved, ebool ok) {
        ebool withinCap = FHE.le(asked, a.cap);
        ebool withinBudget = FHE.le(FHE.add(a.spent, asked), a.budget);
        ebool unlocked = FHE.lt(a.strikes, maxStrikes);
        ok = FHE.and(FHE.and(withinCap, withinBudget), unlocked);
        approved = FHE.select(ok, asked, FHE.asEuint64(0));
    }

    function _openHold(address agent, address payee, uint48 periodStart, euint64 held) private returns (uint256 id) {
        id = _holds.length;
        Hold storage h = _holds.push();
        h.agent = agent;
        h.payee = payee;
        h.releaseAt = uint48(block.timestamp) + vetoWindow;
        h.periodStart = periodStart;
        h.amount = held;
        FHE.allowThis(held);
    }

    // ───────────────────────────── holds ─────────────────────────────

    /// @notice The owner cancels a held payment; its amount returns to the agent's budget
    /// when the agent is still in the period the hold was booked in.
    function veto(uint256 holdId) external onlyOwner {
        Hold storage h = _holds[holdId];
        require(h.state == HoldState.Pending, HoldNotPending(holdId));
        h.state = HoldState.Vetoed;
        Agent storage a = _agents[h.agent];
        if (a.periodStart == h.periodStart) {
            a.spent = FHE.sub(a.spent, h.amount);
            _grantCounters(a);
        }
        emit HoldVetoed(holdId);
    }

    /// @notice Sends a held payment once its veto window has passed. Anyone may call: the payee
    /// should not depend on the owner or the agent being online. The owner may release early.
    function release(uint256 holdId) external {
        Hold storage h = _holds[holdId];
        require(h.state == HoldState.Pending, HoldNotPending(holdId));
        require(msg.sender == owner || block.timestamp >= h.releaseAt, HoldNotDue(holdId, h.releaseAt));
        h.state = HoldState.Released;
        euint64 sent = _send(h.payee, h.amount);
        _grantOutcome(sent, h.agent);
        emit HoldReleased(holdId, sent);
    }

    // ───────────────────────────── views ─────────────────────────────

    function agentCount() external view returns (uint256) {
        return _agentList.length;
    }

    function agentAt(uint256 index) external view returns (address) {
        return _agentList[index];
    }

    /// @notice An agent's public settings and the handles of its encrypted limits and counters.
    /// The handles decrypt for the owner and the auditor only.
    function agentInfo(
        address agent
    )
        external
        view
        returns (
            bool active,
            uint48 period,
            uint48 periodStart,
            euint64 cap,
            euint64 budget,
            euint64 spent,
            euint64 strikes
        )
    {
        Agent storage a = _agents[agent];
        return (a.active, a.period, a.periodStart, a.cap, a.budget, a.spent, a.strikes);
    }

    /// @notice Number of payees whose trust was ever set; read `trustedPayee` for the current answer.
    function payeeCount() external view returns (uint256) {
        return _payeeList.length;
    }

    function payeeAt(uint256 index) external view returns (address) {
        return _payeeList[index];
    }

    function payeeThreshold() external view returns (euint64) {
        return _payeeThreshold;
    }

    function holdCount() external view returns (uint256) {
        return _holds.length;
    }

    function holdInfo(
        uint256 holdId
    ) external view returns (address agent, address payee, uint48 releaseAt, HoldState state, euint64 amount) {
        Hold storage h = _holds[holdId];
        return (h.agent, h.payee, h.releaseAt, h.state, h.amount);
    }

    // ───────────────────────────── internals ─────────────────────────────

    /// @dev Starts a new period when the current one has ended: the budget refills, strikes stay.
    function _rollPeriod(Agent storage a) private {
        uint48 nowTs = uint48(block.timestamp);
        if (nowTs >= a.periodStart + a.period) {
            // Align to period boundaries so the refill time does not drift with the agent's activity.
            a.periodStart += ((nowTs - a.periodStart) / a.period) * a.period;
            a.spent = FHE.asEuint64(0);
            FHE.allowThis(a.spent);
        }
    }

    function _send(address to, euint64 amount) private returns (euint64 sent) {
        FHE.allowTransient(amount, address(token));
        sent = token.confidentialTransfer(to, amount);
    }

    function _grantPolicy(Agent storage a) private {
        FHE.allowThis(a.cap);
        FHE.allowThis(a.budget);
        FHE.allow(a.cap, owner);
        FHE.allow(a.budget, owner);
        if (auditor != address(0)) {
            FHE.allow(a.cap, auditor);
            FHE.allow(a.budget, auditor);
        }
    }

    function _grantCounters(Agent storage a) private {
        FHE.allowThis(a.spent);
        FHE.allowThis(a.strikes);
        FHE.allow(a.spent, owner);
        FHE.allow(a.strikes, owner);
        if (auditor != address(0)) {
            FHE.allow(a.spent, auditor);
            FHE.allow(a.strikes, auditor);
        }
    }

    function _grantOutcome(euint64 value, address agent) private {
        FHE.allowThis(value);
        FHE.allow(value, agent);
        FHE.allow(value, owner);
        if (auditor != address(0)) FHE.allow(value, auditor);
    }
}
