// SPDX-License-Identifier: MIT
pragma solidity ^0.8.29;

/// @title MockTapeOutProcessor
/// @notice A TAP-02 circuit processor implemented in Solidity, for networks
///         where the real TapeOut factory is not deployed (e.g. X Layer
///         testnet, chain 1952). It stores netlists and evaluates them with
///         exactly the TAP-02 semantics the mainnet processors use:
///         signal 0 = const 0, signal 1 = const 1, signals 2..2+nIn-1 are
///         the inputs, every element appends its output signal(s), and the
///         circuit outputs are the last nOut signals.
/// @dev Supports NAND (0x00) and LATCH (0x01) elements. REF (0x02) elements
///      are rejected at tapeout time; cross-processor composition is a
///      mainnet-only feature of the real factory. The same netlist bytes
///      that run on X Layer mainnet run here unchanged, which the test
///      suite proves against recorded mainnet test vectors.
contract MockTapeOutProcessor {
    struct Circuit {
        bytes netlist;
        uint32 nIn;
        uint32 nOut;
        uint32 nState;
        uint32 gateCount;
        address owner;
    }

    uint8 internal constant OP_NAND = 0x00;
    uint8 internal constant OP_LATCH = 0x01;
    uint8 internal constant OP_REF = 0x02;

    mapping(uint256 => Circuit) internal _circuits;
    uint256 internal _nextId = 1;

    event CircuitTapedOut(uint256 indexed id, address indexed owner, uint32 nIn, uint32 nOut, uint32 gateCount);

    error UnknownCircuit(uint256 id);
    error MalformedNetlist();
    error UnsupportedRef();
    error BadShape();

    /// @notice Stores a circuit netlist, mirroring the real processor's
    ///         `tapeout(netlist, nIn, nOut)`. Returns the new circuit id.
    function tapeout(bytes calldata netlistBytes, uint32 nIn, uint32 nOut)
        external
        payable
        returns (uint256 id)
    {
        if (nIn == 0 || nOut == 0) revert BadShape();
        (uint32 nState, uint32 gateCount, uint32 totalSignals) = _validate(netlistBytes, nIn);
        if (totalSignals - 2 - nIn < nOut) revert BadShape();

        id = _nextId++;
        _circuits[id] = Circuit({
            netlist: netlistBytes,
            nIn: nIn,
            nOut: nOut,
            nState: nState,
            gateCount: gateCount,
            owner: msg.sender
        });
        emit CircuitTapedOut(id, msg.sender, nIn, nOut, gateCount);
    }

    /// @notice One TAP-02 beat with zero state (stateless circuits: the eval
    ///         the mainnet processors expose).
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory outputs) {
        Circuit storage c = _get(id);
        (, outputs) = _beat(c, new bytes(0), inputs);
    }

    /// @notice One TAP-02 beat with explicit state, for LATCH circuits.
    function step(uint256 id, bytes calldata state, bytes calldata inputs)
        external
        view
        returns (bytes memory newState, bytes memory outputs)
    {
        Circuit storage c = _get(id);
        return _beat(c, state, inputs);
    }

    function circuitInfo(uint256 id)
        external
        view
        returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount)
    {
        Circuit storage c = _get(id);
        return (c.nIn, c.nOut, c.nState, c.gateCount);
    }

    function netlist(uint256 id) external view returns (bytes memory) {
        return _get(id).netlist;
    }

    function nextId() external view returns (uint256) {
        return _nextId;
    }

    function ownerOf(uint256 id) external view returns (address) {
        return _get(id).owner;
    }

    // ------------------------------------------------------------------
    // TAP-02 evaluation
    // ------------------------------------------------------------------

    function _get(uint256 id) internal view returns (Circuit storage c) {
        c = _circuits[id];
        if (c.owner == address(0)) revert UnknownCircuit(id);
    }

    function _validate(bytes calldata data, uint32 nIn)
        internal
        pure
        returns (uint32 nState, uint32 gateCount, uint32 totalSignals)
    {
        uint256 p = 0;
        uint32 nextSignal = 2 + nIn;
        while (p < data.length) {
            uint8 op = uint8(data[p]);
            p += 1;
            if (op == OP_NAND) {
                if (p + 6 > data.length) revert MalformedNetlist();
                uint32 a = _u24(data, p);
                uint32 b = _u24(data, p + 3);
                if (a >= nextSignal || b >= nextSignal) revert MalformedNetlist();
                p += 6;
                gateCount += 1;
                nextSignal += 1;
            } else if (op == OP_LATCH) {
                if (p + 3 > data.length) revert MalformedNetlist();
                p += 3;
                gateCount += 1;
                nState += 1;
                nextSignal += 1;
            } else if (op == OP_REF) {
                revert UnsupportedRef();
            } else {
                revert MalformedNetlist();
            }
        }
        totalSignals = nextSignal;
    }

    function _beat(Circuit storage c, bytes memory state, bytes calldata inputs)
        internal
        view
        returns (bytes memory newState, bytes memory outputs)
    {
        (uint8[] memory sig, uint32 totalSignals) = _runSignals(c, state, inputs);
        newState = _nextState(c, sig);
        outputs = _packOutputs(c, sig, totalSignals);
    }

    function _runSignals(Circuit storage c, bytes memory state, bytes calldata inputs)
        internal
        view
        returns (uint8[] memory sig, uint32 totalSignals)
    {
        bytes memory data = c.netlist;
        bytes memory inputsMem = inputs;
        uint32 nIn = c.nIn;

        // Count signals first so the array is sized exactly.
        (, , totalSignals) = _validateMem(data, nIn);
        sig = new uint8[](totalSignals);
        sig[0] = 0;
        sig[1] = 1;
        for (uint32 i = 0; i < nIn; ++i) {
            sig[2 + i] = _bit(inputsMem, i);
        }

        uint32 stateIdx = 0;
        uint256 p = 0;
        uint32 nextSignal = 2 + nIn;
        while (p < data.length) {
            uint8 op = uint8(data[p]);
            p += 1;
            if (op == OP_NAND) {
                uint32 a = _u24Mem(data, p);
                uint32 b = _u24Mem(data, p + 3);
                p += 6;
                sig[nextSignal] = (sig[a] & sig[b]) == 1 ? 0 : 1;
                nextSignal += 1;
            } else if (op == OP_LATCH) {
                // LATCH output is the current state bit; its next state is
                // resolved in _nextState.
                p += 3;
                sig[nextSignal] = _bit(state, stateIdx);
                stateIdx += 1;
                nextSignal += 1;
            } else {
                revert MalformedNetlist();
            }
        }
    }

    /// @dev LATCH new state = value of its input signal this beat.
    function _nextState(Circuit storage c, uint8[] memory sig) internal view returns (bytes memory newState) {
        bytes memory data = c.netlist;
        newState = new bytes((c.nState + 7) / 8);
        uint256 p = 0;
        uint32 stateIdx = 0;
        while (p < data.length) {
            uint8 op = uint8(data[p]);
            p += 1;
            if (op == OP_NAND) {
                p += 6;
            } else if (op == OP_LATCH) {
                uint32 d = _u24Mem(data, p);
                p += 3;
                if (sig[d] == 1) {
                    newState[stateIdx / 8] =
                        bytes1(uint8(newState[stateIdx / 8]) | uint8(1 << (stateIdx % 8)));
                }
                stateIdx += 1;
            } else {
                revert MalformedNetlist();
            }
        }
    }

    function _packOutputs(Circuit storage c, uint8[] memory sig, uint32 totalSignals)
        internal
        view
        returns (bytes memory outputs)
    {
        outputs = new bytes((c.nOut + 7) / 8);
        for (uint32 i = 0; i < c.nOut; ++i) {
            if (sig[totalSignals - c.nOut + i] == 1) {
                outputs[i / 8] = bytes1(uint8(outputs[i / 8]) | uint8(1 << (i % 8)));
            }
        }
    }

    function _validateMem(bytes memory data, uint32 nIn)
        internal
        pure
        returns (uint32 nState, uint32 gateCount, uint32 totalSignals)
    {
        uint256 p = 0;
        uint32 nextSignal = 2 + nIn;
        while (p < data.length) {
            uint8 op = uint8(data[p]);
            p += 1;
            if (op == OP_NAND) {
                p += 6;
                gateCount += 1;
                nextSignal += 1;
            } else if (op == OP_LATCH) {
                p += 3;
                gateCount += 1;
                nState += 1;
                nextSignal += 1;
            } else {
                revert MalformedNetlist();
            }
        }
        totalSignals = nextSignal;
    }

    function _bit(bytes memory packed, uint32 i) internal pure returns (uint8) {
        uint32 byteIdx = i / 8;
        if (byteIdx >= packed.length) return 0;
        return (uint8(packed[byteIdx]) >> (i % 8)) & 1;
    }

    function _u24(bytes calldata data, uint256 p) internal pure returns (uint32) {
        return (uint32(uint8(data[p])) << 16) | (uint32(uint8(data[p + 1])) << 8) | uint32(uint8(data[p + 2]));
    }

    function _u24Mem(bytes memory data, uint256 p) internal pure returns (uint32) {
        return (uint32(uint8(data[p])) << 16) | (uint32(uint8(data[p + 1])) << 8) | uint32(uint8(data[p + 2]));
    }
}
