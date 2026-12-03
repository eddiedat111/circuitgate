#!/usr/bin/env python3
"""Generate TAP-02 NAND netlists for unsigned constant comparators.

    --max K   PASS = (x <= K)   ceilings (withdrawal cap)
    --min K   PASS = (x >= K)   floors (cooldown)

x is an n-bit input, least significant bit first (TAP-02 section 5).
K is baked into the netlist: the circuit has n inputs, 1 output, and
costs about 2 NAND gates per bit. Inputs wider than n bits must be
SATURATED to 2^n - 1 before eval (TapeOutSignal does this on chain);
truncation would let 65537 reach a 16-bit circuit as 1.

The scan runs LSB to MSB tracking le = (x[0..i] <= K[0..i]) in whichever
polarity is cheaper to extend:
    K_i = 1:  le_i = NOT x_i OR le_{i-1}   = NAND(x_i, NOT le_{i-1})
    K_i = 0:  le_i = NOT x_i AND le_{i-1}  -> NOT le_i = NAND(NOT x_i, le_{i-1})
x >= K is built as NOT(x <= K - 1), the opposite polarity of the same scan.

Usage:
    python3 scripts/gen_circuits.py --name withdraw_cap_le --bits 16 --max 5000
    python3 scripts/gen_circuits.py --name cooldown_ge --bits 16 --min 60

Writes circuits/<name>.json with the netlist and self-checked test vectors.
"""
from __future__ import annotations

import argparse
import json
import random
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
sys.path.insert(0, str(HERE))
from tap02 import Circuit, encode, load, beat  # noqa: E402

CONST0, CONST1 = 0, 1


class Builder:
    """Appends NAND elements; signal indices follow TAP-02 numbering."""

    def __init__(self, n_in: int):
        self.n_in = n_in
        self.els = []

    def inp(self, i: int) -> int:
        return 2 + i

    def nand(self, a: int, b: int) -> int:
        idx = 2 + self.n_in + len(self.els)
        self.els.append((0x00, [a, b], idx))
        return idx

    def inv(self, a: int) -> int:
        return self.nand(a, a)


def build_const_cmp(bits: int, k: int, want_le: bool) -> Builder:
    """Output (x <= K) when want_le, else NOT(x <= K) = (x > K)."""
    if not 1 <= bits <= 64:
        raise SystemExit("--bits must be between 1 and 64")
    if not 0 <= k < (1 << bits):
        raise SystemExit("threshold must fit in the given bits")
    b = Builder(bits)
    le, nle = CONST1, CONST0  # at most one is a live gate; the other is None
    for i in range(bits):
        x = b.inp(i)
        if (k >> i) & 1:
            if nle is None:
                nle = b.inv(le)
            le, nle = b.nand(x, nle), None
        else:
            if le is None:
                le = b.inv(nle)
            nle, le = b.nand(b.inv(x), le), None
    out = le if want_le else nle
    if out is None:
        out = b.inv(nle if want_le else le)
    # TAP-02 outputs are the LAST nOut signals: if the result is not the
    # final element output, append a buffer (double inversion) so it is.
    last_idx = 2 + bits + len(b.els) - 1
    if out != last_idx:
        out = b.inv(b.inv(out))
    return b


def pack_inputs(value: int, n_in: int) -> list[int]:
    top = (1 << n_in) - 1
    v = min(value, top)
    return [(v >> i) & 1 for i in range(n_in)]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--name", required=True)
    ap.add_argument("--bits", type=int, default=16)
    g = ap.add_mutually_exclusive_group(required=True)
    g.add_argument("--max", type=int)
    g.add_argument("--min", type=int)
    ap.add_argument("--samples", type=int, default=512)
    args = ap.parse_args()

    if args.max is not None:
        b = build_const_cmp(args.bits, args.max, want_le=True)
        expect = lambda x: x <= args.max  # noqa: E731
        kind, threshold = "le_const", args.max
    else:
        if args.min == 0:
            raise SystemExit("--min must be >= 1")
        b = build_const_cmp(args.bits, args.min - 1, want_le=False)
        expect = lambda x: x >= args.min  # noqa: E731
        kind, threshold = "ge_const", args.min

    els = [(op, ins) for (op, ins, _idx) in b.els]
    netlist = encode(els)
    circuit = load(netlist, args.bits, 1)

    # Self-check: exhaustive for <= 16 bits is 65536 beats (fast enough),
    # otherwise boundary values + random samples.
    vectors = []
    if args.bits <= 16:
        values = range(1 << args.bits)
    else:
        rng = random.Random(42)
        values = [0, 1, threshold - 1, threshold, threshold + 1, (1 << args.bits) - 1]
        values += [rng.randrange(1 << args.bits) for _ in range(args.samples)]
    for x in values:
        _, outs = beat(circuit, [], pack_inputs(x, args.bits))
        got = outs[0] == 1
        if got != expect(x):
            raise SystemExit(f"self-check failed at x={x}: got {got}, want {expect(x)}")
        if x in (0, 1, threshold - 1, threshold, threshold + 1) or (args.bits <= 16 and x % 8192 == 0):
            vectors.append({"input": x, "pass": got})

    out = {
        "name": args.name,
        "kind": kind,
        "bits": args.bits,
        "threshold": threshold,
        "nIn": args.bits,
        "nOut": 1,
        "gates": len(els),
        "netlist": "0x" + netlist.hex(),
        "vectors": vectors,
    }
    dest = ROOT / "circuits" / f"{args.name}.json"
    dest.parent.mkdir(exist_ok=True)
    dest.write_text(json.dumps(out, indent=2))
    print(f"{args.name}: {len(els)} NAND gates, {len(netlist)} netlist bytes -> {dest}")


if __name__ == "__main__":
    main()
