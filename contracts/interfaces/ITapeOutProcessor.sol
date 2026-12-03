// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title ITapeOutProcessor
/// @notice The TapeOut processor surface used by CircuitGate (TAP-02 / TAP-10,
///         github.com/TapeOutProtocol/TAPs), as deployed on X Layer mainnet
///         (chain 196) through the TapeOut factory
///         0x1f09daefa827f02cbb40967cc91b259763760761.
/// @dev A processor is an ERC-721 of circuits. `eval` is a read-only call:
///      anyone can evaluate a circuit for free, without a wallet or gas.
interface ITapeOutProcessor {
    /// @notice Evaluates circuit `id` on the packed input bits.
    /// @param id Circuit id inside this processor.
    /// @param inputs Packed input bits, TAP-02 section 5: bit i of the value
    ///        is circuit input i, stored little-endian (byte i/8, bit i%8).
    /// @return outputs Packed output bits in the same layout.
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory outputs);

    /// @notice Shape of a circuit: input pins, output pins, state bits, gate count.
    function circuitInfo(uint256 id)
        external
        view
        returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount);

    /// @notice The raw TAP-02 netlist bytes of a circuit.
    function netlist(uint256 id) external view returns (bytes memory);

    /// @notice Next circuit id that will be minted (ids start at 1).
    function nextId() external view returns (uint256);
}

/// @notice The TapeOut factory on X Layer mainnet (read-only subset).
interface ITapeOutFactory {
    function isCPU(address cpu) external view returns (bool);
    function cpuCount() external view returns (uint256);
    function cpuAt(uint256 i) external view returns (address);
}
