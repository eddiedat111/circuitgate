"use client";

import { useEffect, useMemo, useState } from "react";
import { createPublicClient, http, defineChain, parseEther, type Address } from "viem";
import { ShieldCheck, Cpu, Vault, ScanSearch, CircleCheck, CircleX } from "lucide-react";
import { load, beat, encodeValue, unpackBits, hexToBytes, type Circuit } from "../lib/tap02";
import deployments from "../deployments.json";

const xlayerMainnet = defineChain({
  id: 196,
  name: "X Layer",
  nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
  rpcUrls: { default: { http: ["https://rpc.xlayer.tech"] } },
});
const xlayerTestnet = defineChain({
  id: 1952,
  name: "X Layer Testnet",
  nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
  rpcUrls: { default: { http: ["https://testrpc.xlayer.tech/terigon"] } },
});
const mainnetClient = createPublicClient({ chain: xlayerMainnet, transport: http() });
const testnetClient = createPublicClient({ chain: xlayerTestnet, transport: http() });

const processorAbi = [
  { type: "function", name: "eval", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }, { name: "inputs", type: "bytes" }], outputs: [{ name: "outputs", type: "bytes" }] },
  { type: "function", name: "circuitInfo", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "nIn", type: "uint32" }, { name: "nOut", type: "uint32" }, { name: "nState", type: "uint32" }, { name: "gateCount", type: "uint32" }] },
  { type: "function", name: "netlist", stateMutability: "view", inputs: [{ name: "id", type: "uint256" }], outputs: [{ name: "out", type: "bytes" }] },
] as const;

const vaultAbi = [
  { type: "function", name: "previewWithdraw", stateMutability: "view", inputs: [{ name: "user", type: "address" }, { name: "amount", type: "uint256" }], outputs: [{ name: "diagnosticBits", type: "uint32" }] },
  { type: "function", name: "balances", stateMutability: "view", inputs: [{ name: "user", type: "address" }], outputs: [{ name: "out", type: "uint256" }] },
] as const;

const DEFAULT_PROCESSOR = "0xb57b56034e2dc25161e2512CfC40b24EA3bee1Fb";

function localPass(c: Circuit, value: bigint): boolean {
  const inputs = unpackBits(encodeValue(value, c.nIn), c.nIn);
  const [, outs] = beat(c, new Array(c.nState).fill(0), inputs);
  return outs[0] === 1;
}

function inferPolicy(c: Circuit): string | null {
  if (c.nOut !== 1 || c.nState !== 0) return null;
  const max = (1n << BigInt(c.nIn)) - 1n;
  const p0 = localPass(c, 0n);
  if (p0 === localPass(c, max)) return p0 ? "always PASS" : "always FAIL";
  let lo = 0n;
  let hi = max;
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (localPass(c, mid) === p0) lo = mid + 1n;
    else hi = mid;
  }
  return p0 ? `PASS iff x <= ${lo - 1n}` : `PASS iff x >= ${lo}`;
}

export default function Home() {
  const [processor, setProcessor] = useState(DEFAULT_PROCESSOR);
  const [circuitId, setCircuitId] = useState("1");
  const [circuit, setCircuit] = useState<Circuit | null>(null);
  const [info, setInfo] = useState<string>("");
  const [policy, setPolicy] = useState<string | null>(null);
  const [value, setValue] = useState(2000);
  const [verifyState, setVerifyState] = useState<string>("");
  const [error, setError] = useState<string>("");

  const [vaultAmount, setVaultAmount] = useState("0.04");
  const [vaultBits, setVaultBits] = useState<number | null>(null);
  const [vaultError, setVaultError] = useState<string>("");

  const maxValue = useMemo(() => (circuit ? Number((1n << BigInt(circuit.nIn)) - 1n) : 65535), [circuit]);
  const pass = useMemo(() => (circuit ? localPass(circuit, BigInt(value)) : null), [circuit, value]);

  async function loadCircuit() {
    setError("");
    setVerifyState("");
    try {
      const addr = processor as Address;
      const id = BigInt(circuitId);
      const [nIn, nOut, nState, gateCount] = await mainnetClient.readContract({
        address: addr, abi: processorAbi, functionName: "circuitInfo", args: [id],
      });
      const netlistHex = await mainnetClient.readContract({
        address: addr, abi: processorAbi, functionName: "netlist", args: [id],
      });
      const c = load(hexToBytes(netlistHex), nIn, nOut);
      setCircuit(c);
      setInfo(`${nIn} inputs, ${nOut} output(s), ${nState} state bits, ${gateCount} NAND gates, ${(netlistHex.length - 2) / 2} netlist bytes`);
      setPolicy(inferPolicy(c));
      setValue(Math.min(2000, Number((1n << BigInt(nIn)) - 1n)));
    } catch (e) {
      setCircuit(null);
      setError(`Could not load circuit: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  }

  async function verifyOnChain() {
    if (!circuit) return;
    setVerifyState("Checking 16 sampled inputs against on-chain eval...");
    try {
      const addr = processor as Address;
      const id = BigInt(circuitId);
      const max = (1n << BigInt(circuit.nIn)) - 1n;
      let mismatches = 0;
      for (let i = 0; i < 16; i++) {
        const v = (max * BigInt(i)) / 15n;
        const packed = encodeValue(v, circuit.nIn);
        const hex = ("0x" + Buffer.from(packed).toString("hex")) as `0x${string}`;
        const out = await mainnetClient.readContract({ address: addr, abi: processorAbi, functionName: "eval", args: [id, hex] });
        const chainPass = unpackBits(hexToBytes(out), circuit.nOut)[0] === 1;
        if (chainPass !== localPass(circuit, v)) mismatches++;
      }
      setVerifyState(mismatches === 0 ? "Verified: local simulation matches on-chain eval on all 16 sampled inputs." : `${mismatches} mismatches found!`);
    } catch (e) {
      setVerifyState(`Verification failed: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  }

  async function previewVault() {
    setVaultError("");
    try {
      const bits = await testnetClient.readContract({
        address: deployments.vault as Address,
        abi: vaultAbi,
        functionName: "previewWithdraw",
        args: [deployments.deployer as Address, parseEther(vaultAmount || "0")],
      });
      setVaultBits(bits);
    } catch (e) {
      setVaultBits(null);
      setVaultError(`Vault read failed: ${e instanceof Error ? e.message.slice(0, 160) : String(e)}`);
    }
  }

  useEffect(() => {
    loadCircuit();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const bitsMeaning = (bits: number) =>
    bits === 0
      ? "allowed by both circuits"
      : [bits & 1 ? "cap circuit FAILED (amount over 0.05 OKB)" : null, bits & 2 ? "cooldown circuit FAILED (under 30 s since last withdrawal)" : null]
          .filter(Boolean)
          .join("; ");

  return (
    <main style={{ maxWidth: 880, margin: "0 auto", padding: "48px 24px", fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ display: "flex", alignItems: "center", gap: 12 }}>
        <ShieldCheck size={32} /> CircuitGate
      </h1>
      <p>
        Policy gates for on-chain apps, enforced by real TapeOut circuits on X Layer. The rules live
        inside NAND netlists that anyone can read and re-evaluate for free — not in Solidity constants
        an owner can quietly change. CircuitGate ships a Solidity gate library, a TAP-02 evaluator, a
        mainnet circuit verifier, and this explorer.
      </p>

      <h2 style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 40 }}>
        <Cpu size={22} /> Mainnet circuit explorer (X Layer, chain 196)
      </h2>
      <p>Load any TapeOut circuit, simulate it locally in your browser, and cross-check against on-chain <code>eval</code>.</p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input value={processor} onChange={(e) => setProcessor(e.target.value)} style={{ flex: "1 1 340px", padding: 8 }} aria-label="Processor address" />
        <input value={circuitId} onChange={(e) => setCircuitId(e.target.value)} style={{ width: 90, padding: 8 }} aria-label="Circuit ID" />
        <button onClick={loadCircuit} style={{ padding: "8px 16px" }}>Load circuit</button>
      </div>
      {error && <p style={{ color: "crimson" }}>{error}</p>}
      {circuit && (
        <div style={{ marginTop: 16 }}>
          <p><strong>Circuit {circuitId}</strong> — {info}</p>
          {policy && <p>Inferred policy: <strong>{policy}</strong></p>}
          <label>
            Input value x = {value}
            <input type="range" min={0} max={maxValue} value={value} onChange={(e) => setValue(Number(e.target.value))} style={{ width: "100%" }} />
          </label>
          <p style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {pass ? <CircleCheck size={20} color="green" /> : <CircleX size={20} color="crimson" />}
            Local simulation: <strong>{pass ? "PASS" : "FAIL"}</strong>
          </p>
          <button onClick={verifyOnChain} style={{ padding: "8px 16px" }}>Verify against on-chain eval</button>
          {verifyState && <p>{verifyState}</p>}
        </div>
      )}

      <h2 style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 40 }}>
        <Vault size={22} /> GuardedVault demo (X Layer testnet, chain 1952)
      </h2>
      <p>
        A savings vault whose withdrawal rules are two TapeOut circuits: a 0.05 OKB cap and a 30-second
        cooldown. Preview a withdrawal for the demo account — the answer comes from evaluating the
        circuits on chain.
      </p>
      <p>
        Processor <code>{deployments.processor}</code> · Vault <code>{deployments.vault}</code>
      </p>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <input value={vaultAmount} onChange={(e) => setVaultAmount(e.target.value)} style={{ width: 140, padding: 8 }} aria-label="Amount in OKB" />
        <button onClick={previewVault} style={{ padding: "8px 16px" }}>Preview withdrawal (OKB)</button>
      </div>
      {vaultError && <p style={{ color: "crimson" }}>{vaultError}</p>}
      {vaultBits !== null && (
        <p>Diagnostic bits: <strong>{vaultBits}</strong> — {bitsMeaning(vaultBits)}</p>
      )}

      <h2 style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 40 }}>
        <ScanSearch size={22} /> Who it is for
      </h2>
      <ul style={{ lineHeight: 1.9 }}>
        <li><strong>AI-agent wallet builders</strong> who need spending rules an agent cannot talk its way around.</li>
        <li><strong>Vault and protocol teams</strong> who want risk limits users can audit down to the gate.</li>
        <li><strong>TapeOut circuit authors</strong> who need tooling to verify and document what their circuits enforce.</li>
      </ul>
      <p>
        Revenue model: hosted verification API and policy-gate monitoring per check, plus integration
        support for teams shipping circuit-gated products on X Layer. The library, evaluator and
        verifier in this repo are open source.
      </p>
    </main>
  );
}
