"""TAP-02 circuit netlist format: decoder, encoder and one-beat evaluator.

Implements the TapeOut TAP-02 draft semantics (github.com/TapeOutProtocol/TAPs):
signals are numbered 0 = const 0, 1 = const 1, 2..2+nIn-1 = inputs, then
each element appends its output signal(s) in order; the circuit outputs are
the last nOut signals. Element records:
    NAND  0x00 + 2 x uint24 big-endian signal indices
    LATCH 0x01 + 1 x uint24
    REF   0x02 + 20B processor + 8B circuit id + 1B nIn + 1B nOut + nIn x uint24
Bit packing (section 5): bit i of a value is circuit pin i, stored
little-endian (byte i/8, bit i%8).
"""
from __future__ import annotations

from dataclasses import dataclass, field

NAND, LATCH, REF = 0x00, 0x01, 0x02


class IllFormed(ValueError):
    pass


@dataclass
class Element:
    op: int
    ins: list
    cpu: bytes = b""
    cid: int = 0
    n_out: int = 1
    first_out: int = 0


@dataclass
class Circuit:
    n_in: int
    n_out: int
    elements: list
    n_signals: int = 0
    subs: dict = field(default_factory=dict)
    n_state: int = 0
    n_gates: int = 0
    state_base: list = field(default_factory=list)


def decode(data: bytes, n_in: int) -> list:
    p, nxt, els = 0, 2 + n_in, []

    def take(k: int) -> bytes:
        nonlocal p
        if p + k > len(data):
            raise IllFormed(f"truncated record at byte {p}")
        b = data[p:p + k]
        p += k
        return b

    def u24() -> int:
        return int.from_bytes(take(3), "big")

    while p < len(data):
        op = take(1)[0]
        if op == NAND:
            e = Element(NAND, [u24(), u24()])
        elif op == LATCH:
            e = Element(LATCH, [u24()])
        elif op == REF:
            cpu = take(20)
            cid = int.from_bytes(take(8), "big")
            ni, no = take(1)[0], take(1)[0]
            e = Element(REF, [u24() for _ in range(ni)], cpu, cid, no)
        else:
            raise IllFormed(f"unknown opcode 0x{op:02x} at byte {p - 1}")
        e.first_out = nxt
        nxt += e.n_out
        els.append(e)
    return els


def encode(els) -> bytes:
    """els: list of (op, ins) or Element."""
    out = bytearray()
    for e in els:
        if isinstance(e, Element):
            op, ins, cpu, cid, n_out = e.op, e.ins, e.cpu, e.cid, e.n_out
        else:
            op, ins = e
            cpu, cid, n_out = b"", 0, 1
        out.append(op)
        if op == REF:
            out += cpu + cid.to_bytes(8, "big") + bytes([len(ins), n_out])
        for s in ins:
            out += s.to_bytes(3, "big")
    return bytes(out)


def load(data: bytes, n_in: int, n_out: int, resolve=None) -> Circuit:
    els = decode(data, n_in)
    n_sig = 2 + n_in + sum(e.n_out for e in els)
    if n_sig - 2 - n_in < n_out:
        raise IllFormed("too few signals for outputs")
    c = Circuit(n_in, n_out, els, n_sig)
    for e in els:
        for s in e.ins:
            limit = n_sig if e.op == LATCH else e.first_out
            if s >= limit:
                raise IllFormed(f"signal {s} referenced by element at {e.first_out} is not available")
        c.state_base.append(c.n_state)
        if e.op == LATCH:
            c.n_state += 1
        elif e.op == REF:
            if resolve is None:
                raise IllFormed("REF without a resolver")
            sub = resolve(e.cpu, e.cid)
            if sub is None:
                raise IllFormed("REF target is not a circuit of a registered processor")
            if (sub.n_in, sub.n_out) != (len(e.ins), e.n_out):
                raise IllFormed("REF arity does not match the target circuit")
            c.subs[(e.cpu, e.cid)] = sub
            c.n_state += sub.n_state
            c.n_gates += sub.n_gates
    c.n_gates += sum(1 for e in els if e.op != REF)
    return c


def beat(c: Circuit, state: list, inputs: list):
    """One beat. Returns (new_state, outputs)."""
    assert len(state) == c.n_state and len(inputs) == c.n_in
    a = [0, 1] + list(inputs)
    new_state = list(state)
    for e, base in zip(c.elements, c.state_base):
        if e.op == NAND:
            a.append(1 - (a[e.ins[0]] & a[e.ins[1]]))
        elif e.op == LATCH:
            a.append(state[base])
        else:
            sub = c.subs[(e.cpu, e.cid)]
            ns, outs = beat(sub, state[base:base + sub.n_state], [a[s] for s in e.ins])
            new_state[base:base + sub.n_state] = ns
            a.extend(outs)
    for e, base in zip(c.elements, c.state_base):
        if e.op == LATCH:
            new_state[base] = a[e.ins[0]]
    return new_state, a[len(a) - c.n_out:]


def pack_bits(bits: list) -> bytes:
    out = bytearray((len(bits) + 7) // 8)
    for i, b in enumerate(bits):
        if b:
            out[i // 8] |= 1 << (i % 8)
    return bytes(out)


def unpack_bits(data: bytes, n: int) -> list:
    return [((data[i // 8] >> (i % 8)) & 1) if i // 8 < len(data) else 0 for i in range(n)]
