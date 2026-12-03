/**
 * CircuitLens verifier: cross-checks real TapeOut circuits on X Layer
 * mainnet (chain 196) against a local TAP-02 simulation.
 *
 * For each circuit it:
 *   1. reads circuitInfo + netlist from the processor contract,
 *   2. simulates the netlist locally over the full input space when the
 *      circuit is small (<= 16 inputs), else over sampled inputs,
 *   3. re-evaluates a sample of inputs through the on-chain `eval` and
 *      asserts the outputs match the local simulation bit-for-bit,
 *   4. infers the policy of monotone 1-output circuits by binary search
 *      (e.g. "PASS iff x <= 2000").
 *
 * Usage: npx tsx scripts/verify-mainnet.ts [processor] [circuitId ...]
 * Default: the ViperX Risk Guardian processor, circuits 1-4.
 * Writes verification-report.json.
 */
import { writeFileSync } from "node:fs";
import { createPublicClient, http, defineChain, type Address } from "viem";
import { load, beat, encodeValue, unpackBits, hexToBytes, type Circuit } from "../lib/tap02.js";

const xlayer = defineChain({
  id: 196,
  name: "X Layer",
  nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.xlayer.tech"] } },
});
const client = createPublicClient({ chain: xlayer, transport: http() });

const FACTORY = "0x1f09daefa827f02cbb40967cc91b259763760761" as Address;
const processorAbi = [
  { type: "function", name: "eval", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }, { name: "inputs", type: "bytes" }], outputs: [{ name: "outputs", type: "bytes" }] },
  { type: "function", name: "circuitInfo", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "nIn", type: "uint32" }, { name: "nOut", type: "uint32" }, { name: "nState", type: "uint32" }, { name: "gateCount", type: "uint32" }] },
  { type: "function", name: "netlist", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "out", type: "bytes" }] },
  { type: "function", name: "nextId", stateMutability: "view", inputs: [], outputs: [{ name: "out", type: "uint256" }] },
] as const;
const factoryAbi = [
  { type: "function", name: "cpuCount", stateMutability: "view", inputs: [], outputs: [{ name: "out", type: "uint256" }] },
  { type: "function", name: "isCPU", stateMutability: "view", inputs: [{ name: "cpu", type: "address" }], outputs: [{ name: "out", type: "bool" }] },
] as const;

async function fetchCircuit(processor: Address, id: bigint): Promise<{ circuit: Circuit; info: readonly [number, number, number, number]; netlistHex: string }> {
  const info = await client.readContract({ address: processor, abi: processorAbi, functionName: "circuitInfo", args: [id] });
  const netlistHex = await client.readContract({ address: processor, abi: processorAbi, functionName: "netlist", args: [id] });
  const [nIn, nOut] = info;

  // Preload REF sub-circuits (recursively) so `load` can resolve them.
  const subs = new Map<string, Circuit>();
  const preload = async (data: Uint8Array, ni: number) => {
    const { decode, OP_REF } = await import("../lib/tap02.js");
    for (const e of decode(data, ni)) {
      if (e.op === OP_REF) {
        const key = `${e.cpu}:${e.cid}`;
        if (!subs.has(key)) {
          const sub = await fetchCircuit(e.cpu as Address, e.cid!);
          subs.set(key, sub.circuit);
        }
      }
    }
  };
  await preload(hexToBytes(netlistHex), nIn);
  const circuit = load(hexToBytes(netlistHex), nIn, nOut, (cpu, cid) => subs.get(`${cpu}:${cid}`));
  return { circuit, info, netlistHex };
}

function localEval(c: Circuit, value: bigint): number[] {
  const inputs = unpackBits(encodeValue(value, c.nIn), c.nIn);
  const [, outs] = beat(c, new Array(c.nState).fill(0), inputs);
  return outs;
}

async function onchainEval(processor: Address, id: bigint, value: bigint, nIn: number, nOut: number): Promise<number[]> {
  const packed = encodeValue(value, nIn);
  const hex = ("0x" + Buffer.from(packed).toString("hex")) as `0x${string}`;
  const out = await client.readContract({ address: processor, abi: processorAbi, functionName: "eval", args: [id, hex] });
  return unpackBits(hexToBytes(out), nOut);
}

/** For monotone 1-output circuits, find the PASS boundary by binary search. */
function inferPolicy(c: Circuit): string | null {
  if (c.nOut !== 1 || c.nState !== 0) return null;
  const pass = (v: bigint) => localEval(c, v)[0] === 1;
  const max = (1n << BigInt(c.nIn)) - 1n;
  const p0 = pass(0n);
  const pMax = pass(max);
  if (p0 === pMax) return p0 ? "always PASS" : "always FAIL";
  // monotone? spot-check a coarse grid first
  let prev = p0;
  let flips = 0;
  for (let i = 1; i <= 32; i++) {
    const v = (max * BigInt(i)) / 32n;
    const pv = pass(v);
    if (pv !== prev) flips++;
    prev = pv;
  }
  if (flips !== 1) return null;
  let lo = 0n;
  let hi = max;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (pass(mid) === p0) lo = mid + 1n;
    else hi = mid;
  }
  // lo = first value with opposite result
  return p0 ? `PASS iff x <= ${lo - 1n}` : `PASS iff x >= ${lo}`;
}

async function main() {
  const processor = (process.argv[2] ?? "0xb57b56034e2dc25161e2512CfC40b24EA3bee1Fb") as Address;
  const ids = process.argv.slice(3).length ? process.argv.slice(3).map(BigInt) : [1n, 2n, 3n, 4n];

  const cpuCount = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: "cpuCount" });
  const registered = await client.readContract({ address: FACTORY, abi: factoryAbi, functionName: "isCPU", args: [processor] });
  console.log(`TapeOut factory ${FACTORY}: ${cpuCount} processors registered`);
  console.log(`Processor ${processor}: registered=${registered}`);

  const report: any = {
    generatedAt: new Date().toISOString(),
    chain: "X Layer mainnet (196)",
    factory: FACTORY,
    factoryProcessorCount: Number(cpuCount),
    processor,
    processorRegistered: registered,
    circuits: [],
  };

  for (const id of ids) {
    const { circuit, info, netlistHex } = await fetchCircuit(processor, id);
    const [nIn, nOut, nState, gateCount] = info;
    console.log(`\nCircuit ${id}: nIn=${nIn} nOut=${nOut} nState=${nState} gates=${gateCount} netlist=${(netlistHex.length - 2) / 2} bytes`);

    // Local exhaustive / sampled simulation.
    const exhaustive = nIn <= 16 && nState === 0;
    const total = exhaustive ? 1 << nIn : 4096;
    const localResults = new Map<bigint, number[]>();
    const valueAt = (i: number) => (exhaustive ? BigInt(i) : BigInt(Math.floor((i / total) * (2 ** nIn - 1))));
    for (let i = 0; i < total; i++) {
      const v = valueAt(i);
      localResults.set(v, localEval(circuit, v));
    }
    console.log(`  local simulation: ${total} inputs (${exhaustive ? "exhaustive" : "sampled"})`);

    // On-chain cross-check on a deterministic sample incl. boundaries.
    const sampleIdx = new Set<number>([0, 1, 2, total - 2, total - 1]);
    for (let i = 0; i < 59; i++) sampleIdx.add(Math.floor((i / 59) * (total - 1)));
    let checked = 0;
    let mismatches = 0;
    for (const i of sampleIdx) {
      const v = valueAt(i);
      const chain = await onchainEval(processor, id, v, nIn, nOut);
      const local = localResults.get(v)!;
      checked++;
      if (JSON.stringify(chain) !== JSON.stringify(local)) {
        mismatches++;
        console.log(`  MISMATCH at x=${v}: chain=${chain} local=${local}`);
      }
    }
    const policy = inferPolicy(circuit);
    console.log(`  on-chain cross-check: ${checked} inputs, ${mismatches} mismatches`);
    if (policy) console.log(`  inferred policy: ${policy}`);

    report.circuits.push({
      id: Number(id),
      nIn,
      nOut,
      nState,
      gateCount,
      netlistBytes: (netlistHex.length - 2) / 2,
      localInputsSimulated: total,
      exhaustive,
      onchainInputsChecked: checked,
      mismatches,
      inferredPolicy: policy,
    });
  }

  writeFileSync(new URL("../verification-report.json", import.meta.url), JSON.stringify(report, null, 2));
  console.log("\nWrote verification-report.json");
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
