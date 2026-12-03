/**
 * TAP-02 circuit netlist format: decoder, encoder and one-beat evaluator.
 *
 * Implements the TapeOut TAP-02 draft semantics
 * (github.com/TapeOutProtocol/TAPs): signals are numbered 0 = const 0,
 * 1 = const 1, 2..2+nIn-1 = inputs, then each element appends its output
 * signal(s) in order; the circuit outputs are the last nOut signals.
 * Element records:
 *   NAND  0x00 + 2 x uint24 big-endian signal indices
 *   LATCH 0x01 + 1 x uint24
 *   REF   0x02 + 20B processor + 8B circuit id + 1B nIn + 1B nOut + nIn x uint24
 * Bit packing (section 5): bit i of a value is circuit pin i, stored
 * little-endian (byte i/8, bit i%8).
 */

export const OP_NAND = 0x00;
export const OP_LATCH = 0x01;
export const OP_REF = 0x02;

export interface Element {
  op: number;
  ins: number[];
  cpu?: string; // REF only, 0x address
  cid?: bigint; // REF only
  nOut: number;
  firstOut: number;
}

export interface Circuit {
  nIn: number;
  nOut: number;
  elements: Element[];
  nSignals: number;
  subs: Map<string, Circuit>;
  nState: number;
  nGates: number;
  stateBase: number[];
}

export class IllFormed extends Error {}

export function decode(data: Uint8Array, nIn: number): Element[] {
  let p = 0;
  let nxt = 2 + nIn;
  const els: Element[] = [];
  const take = (k: number): Uint8Array => {
    if (p + k > data.length) throw new IllFormed(`truncated record at byte ${p}`);
    const b = data.subarray(p, p + k);
    p += k;
    return b;
  };
  const u24 = (): number => {
    const b = take(3);
    return (b[0] << 16) | (b[1] << 8) | b[2];
  };
  while (p < data.length) {
    const op = take(1)[0];
    let e: Element;
    if (op === OP_NAND) {
      e = { op, ins: [u24(), u24()], nOut: 1, firstOut: nxt };
    } else if (op === OP_LATCH) {
      e = { op, ins: [u24()], nOut: 1, firstOut: nxt };
    } else if (op === OP_REF) {
      const cpu = "0x" + Buffer.from(take(20)).toString("hex");
      const cidBytes = take(8);
      let cid = 0n;
      for (const byte of cidBytes) cid = (cid << 8n) | BigInt(byte);
      const ni = take(1)[0];
      const no = take(1)[0];
      e = { op, ins: Array.from({ length: ni }, () => u24()), cpu, cid, nOut: no, firstOut: nxt };
    } else {
      throw new IllFormed(`unknown opcode 0x${op.toString(16)} at byte ${p - 1}`);
    }
    nxt += e.nOut;
    els.push(e);
  }
  return els;
}

export type Resolver = (cpu: string, cid: bigint) => Circuit | undefined;

export function load(data: Uint8Array, nIn: number, nOut: number, resolve?: Resolver): Circuit {
  const els = decode(data, nIn);
  const nSignals = 2 + nIn + els.reduce((s, e) => s + e.nOut, 0);
  if (nSignals - 2 - nIn < nOut) throw new IllFormed("too few signals for outputs");
  const c: Circuit = {
    nIn,
    nOut,
    elements: els,
    nSignals,
    subs: new Map(),
    nState: 0,
    nGates: 0,
    stateBase: [],
  };
  for (const e of els) {
    for (const s of e.ins) {
      const limit = e.op === OP_LATCH ? nSignals : e.firstOut;
      if (s >= limit) throw new IllFormed(`signal ${s} referenced by element at ${e.firstOut} is not available`);
    }
    c.stateBase.push(c.nState);
    if (e.op === OP_LATCH) {
      c.nState += 1;
    } else if (e.op === OP_REF) {
      if (!resolve) throw new IllFormed("REF without a resolver");
      const sub = resolve(e.cpu!, e.cid!);
      if (!sub) throw new IllFormed("REF target is not a circuit of a registered processor");
      if (sub.nIn !== e.ins.length || sub.nOut !== e.nOut)
        throw new IllFormed("REF arity does not match the target circuit");
      c.subs.set(`${e.cpu}:${e.cid}`, sub);
      c.nState += sub.nState;
      c.nGates += sub.nGates;
    }
  }
  c.nGates += els.filter((e) => e.op !== OP_REF).length;
  return c;
}

/** One beat. Returns [newState, outputs] as bit arrays. */
export function beat(c: Circuit, state: number[], inputs: number[]): [number[], number[]] {
  if (state.length !== c.nState || inputs.length !== c.nIn)
    throw new Error(`beat arity: state ${state.length}/${c.nState}, inputs ${inputs.length}/${c.nIn}`);
  const a: number[] = [0, 1, ...inputs];
  const newState = [...state];
  c.elements.forEach((e, i) => {
    const base = c.stateBase[i];
    if (e.op === OP_NAND) {
      a.push(1 - (a[e.ins[0]] & a[e.ins[1]]));
    } else if (e.op === OP_LATCH) {
      a.push(state[base]);
    } else {
      const sub = c.subs.get(`${e.cpu}:${e.cid}`)!;
      const [ns, outs] = beat(sub, state.slice(base, base + sub.nState), e.ins.map((s) => a[s]));
      newState.splice(base, sub.nState, ...ns);
      a.push(...outs);
    }
  });
  c.elements.forEach((e, i) => {
    if (e.op === OP_LATCH) newState[c.stateBase[i]] = a[e.ins[0]];
  });
  return [newState, a.slice(a.length - c.nOut)];
}

export function packBits(bits: number[]): Uint8Array {
  const out = new Uint8Array(Math.ceil(bits.length / 8));
  bits.forEach((b, i) => {
    if (b) out[i >> 3] |= 1 << (i & 7);
  });
  return out;
}

export function unpackBits(data: Uint8Array, n: number): number[] {
  return Array.from({ length: n }, (_, i) =>
    i >> 3 < data.length ? (data[i >> 3] >> (i & 7)) & 1 : 0,
  );
}

/** Saturates a value to nIn bits and packs it as circuit input bytes. */
export function encodeValue(value: bigint, nIn: number): Uint8Array {
  const top = (1n << BigInt(nIn)) - 1n;
  const v = value > top ? top : value;
  return packBits(Array.from({ length: nIn }, (_, i) => Number((v >> BigInt(i)) & 1n)));
}

export function hexToBytes(hex: string): Uint8Array {
  const h = hex.startsWith("0x") ? hex.slice(2) : hex;
  const out = new Uint8Array(h.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(h.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function bytesToHex(b: Uint8Array): `0x${string}` {
  return ("0x" + Buffer.from(b).toString("hex")) as `0x${string}`;
}
