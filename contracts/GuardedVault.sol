// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ITapeOutProcessor} from "./interfaces/ITapeOutProcessor.sol";
import {TapeOutGate} from "./libraries/TapeOutGate.sol";

/// @title GuardedVault
/// @notice A savings vault whose withdrawal rules are TapeOut circuits, not
///         Solidity constants. Every withdrawal must pass two policy
///         circuits before funds move:
///           1. cap circuit      — withdrawal size (in 0.0001 OKB units)
///                                 must be at or below the cap baked into
///                                 the netlist;
///           2. cooldown circuit — seconds since the user's last withdrawal
///                                 must be at or above the floor baked
///                                 into the netlist.
///         A rejection reverts with `CircuitGateRejected(diagnosticBits)`:
///         bit 0 = cap failed, bit 1 = cooldown failed. Anyone can audit
///         the rules by reading the netlists and re-running `eval` — the
///         vault owner cannot quietly change them.
contract GuardedVault {
    ITapeOutProcessor public immutable processor;
    uint256 public immutable capCircuitId;
    uint256 public immutable cooldownCircuitId;

    /// @notice Circuit inputs are denominated in 0.0001 OKB units so a
    ///         16-bit circuit covers withdrawals up to 6.5535 OKB.
    uint256 public constant UNIT = 0.0001 ether;

    mapping(address => uint256) public balances;
    mapping(address => uint256) public lastWithdrawalAt;

    event Deposited(address indexed user, uint256 amount);
    event Withdrawn(address indexed user, uint256 amount);
    event CircuitGateRejected(address indexed user, uint256 amount, uint32 diagnosticBits);

    error CircuitGateRejectedError(uint32 diagnosticBits);
    error InsufficientBalance();
    error TransferFailed();

    constructor(ITapeOutProcessor processor_, uint256 capCircuitId_, uint256 cooldownCircuitId_) {
        processor = processor_;
        capCircuitId = capCircuitId_;
        cooldownCircuitId = cooldownCircuitId_;
    }

    function deposit() external payable {
        balances[msg.sender] += msg.value;
        emit Deposited(msg.sender, msg.value);
    }

    /// @notice The diagnostic bits a withdrawal would produce right now
    ///         (0 = allowed). Read-only preview for UIs and agents.
    function previewWithdraw(address user, uint256 amount) public view returns (uint32 diagnosticBits) {
        TapeOutGate.Check[] memory checks = new TapeOutGate.Check[](2);
        checks[0] = TapeOutGate.Check(processor, capCircuitId, amount / UNIT);
        uint256 last = lastWithdrawalAt[user];
        uint256 since = last == 0 ? type(uint256).max : block.timestamp - last;
        checks[1] = TapeOutGate.Check(processor, cooldownCircuitId, since);
        return TapeOutGate.checkAll(checks);
    }

    function withdraw(uint256 amount) external {
        if (balances[msg.sender] < amount) revert InsufficientBalance();
        uint32 bits = previewWithdraw(msg.sender, amount);
        if (bits != 0) {
            emit CircuitGateRejected(msg.sender, amount, bits);
            revert CircuitGateRejectedError(bits);
        }
        balances[msg.sender] -= amount;
        lastWithdrawalAt[msg.sender] = block.timestamp;
        (bool ok,) = msg.sender.call{value: amount}("");
        if (!ok) revert TransferFailed();
        emit Withdrawn(msg.sender, amount);
    }
}
