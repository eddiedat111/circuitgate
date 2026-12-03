// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title TapeOutSignal
/// @notice Encodes an unsigned value as the `inputs` argument of a TapeOut
///         circuit evaluation (TAP-02 section 5 bit packing).
/// @dev The value is SATURATED to the circuit width, never truncated:
///      bit i of the value is circuit input i, packed little-endian
///      (byte i / 8, bit i % 8). Saturation matters for safety: truncating
///      65537 into a 16-bit circuit would present it as 1 and let an
///      over-limit value pass a ceiling check.
library TapeOutSignal {
    error WidthOutOfRange(uint256 nIn);

    /// @notice min(value, 2^nIn - 1).
    function saturate(uint256 value, uint256 nIn) internal pure returns (uint256) {
        if (nIn == 0 || nIn > 256) revert WidthOutOfRange(nIn);
        uint256 top = nIn == 256 ? type(uint256).max : (uint256(1) << nIn) - 1;
        return value > top ? top : value;
    }

    /// @notice The `inputs` bytes for `processor.eval` of an nIn-wide circuit.
    function encode(uint256 value, uint256 nIn) internal pure returns (bytes memory out) {
        uint256 v = saturate(value, nIn);
        uint256 len = (nIn + 7) / 8;
        out = new bytes(len);
        for (uint256 i = 0; i < len; ++i) {
            out[i] = bytes1(uint8(v >> (8 * i)));
        }
    }

    /// @notice Reads output bit 0 (the PASS bit of a 1-output policy circuit).
    function passBit(bytes memory outputs) internal pure returns (bool) {
        return outputs.length > 0 && (uint8(outputs[0]) & 1) == 1;
    }
}
