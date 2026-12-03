// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

import {ITapeOutProcessor} from "../interfaces/ITapeOutProcessor.sol";
import {TapeOutSignal} from "./TapeOutSignal.sol";

/// @title TapeOutGate
/// @notice Policy gates backed by real TapeOut circuits. A policy is a list of
///         (processor, circuitId, value) checks; each check saturates the
///         value to the circuit's input width, evaluates the circuit on
///         chain, and reads its PASS bit. The limits live inside the NAND
///         netlists, not in Solidity constants, so anyone can audit exactly
///         what a gate enforces by reading the netlist and re-running eval.
library TapeOutGate {
    struct Check {
        ITapeOutProcessor processor;
        uint256 circuitId;
        uint256 value;
    }

    /// @notice Evaluates one policy circuit. Returns true when its PASS bit is 1.
    function checkOne(ITapeOutProcessor processor, uint256 circuitId, uint256 value)
        internal
        view
        returns (bool)
    {
        (uint32 nIn,,,) = processor.circuitInfo(circuitId);
        bytes memory outputs = processor.eval(circuitId, TapeOutSignal.encode(value, nIn));
        return TapeOutSignal.passBit(outputs);
    }

    /// @notice Evaluates a list of checks. Bit i of `diagnosticBits` is set
    ///         when check i failed, so a rejection says exactly which rule
    ///         stopped the action.
    function checkAll(Check[] memory checks) internal view returns (uint32 diagnosticBits) {
        for (uint256 i = 0; i < checks.length; ++i) {
            if (!checkOne(checks[i].processor, checks[i].circuitId, checks[i].value)) {
                diagnosticBits |= uint32(1 << i);
            }
        }
    }
}
