import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import hre from "hardhat";
import { parseEther } from "viem";

const { viem } = await hre.network.connect();

function loadCircuit(name: string) {
  return JSON.parse(readFileSync(new URL(`../circuits/${name}.json`, import.meta.url), "utf8"));
}

function encodeValue(value: number, nIn: number): `0x${string}` {
  const top = (1n << BigInt(nIn)) - 1n;
  let v = BigInt(value) > top ? top : BigInt(value);
  const len = Math.ceil(nIn / 8);
  const b = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    b[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return ("0x" + Buffer.from(b).toString("hex")) as `0x${string}`;
}

describe("MockTapeOutProcessor (TAP-02 evaluator)", () => {
  it("evaluates generated comparator circuits at their boundaries", async () => {
    const processor = await viem.deployContract("MockTapeOutProcessor");
    const cap = loadCircuit("withdraw_cap_le");
    const cd = loadCircuit("cooldown_ge");

    const { result: capId } = await processor.simulate.tapeout([cap.netlist, cap.nIn, cap.nOut]);
    await processor.write.tapeout([cap.netlist, cap.nIn, cap.nOut]);
    const { result: cdId } = await processor.simulate.tapeout([cd.netlist, cd.nIn, cd.nOut]);
    await processor.write.tapeout([cd.netlist, cd.nIn, cd.nOut]);
    assert.equal(capId, 1n);
    assert.equal(cdId, 2n);

    const info = await processor.read.circuitInfo([capId]);
    assert.deepEqual(info.map(Number), [16, 1, 0, cap.gates]);

    for (const v of cap.vectors) {
      const out = await processor.read.eval([capId, encodeValue(v.input, 16)]);
      assert.equal(out, v.pass ? "0x01" : "0x00", `cap input ${v.input}`);
    }
    for (const v of cd.vectors) {
      const out = await processor.read.eval([cdId, encodeValue(v.input, 16)]);
      assert.equal(out, v.pass ? "0x01" : "0x00", `cooldown input ${v.input}`);
    }
  });

  it("matches recorded X Layer mainnet behaviour bit-for-bit", async () => {
    // The leverage_le netlist of ViperX's processor
    // 0xb57b56034e2dc25161e2512CfC40b24EA3bee1Fb (circuit 1) on X Layer
    // mainnet, evaluated live on 2026-12-03: 500 -> pass, 2000 -> pass,
    // 2500 -> fail. The same bytes must behave identically here.
    const processor = await viem.deployContract("MockTapeOutProcessor");
    const fx = loadCircuit("viperx_leverage_le_mainnet");
    const { result: id } = await processor.simulate.tapeout([fx.netlist, fx.nIn, fx.nOut]);
    await processor.write.tapeout([fx.netlist, fx.nIn, fx.nOut]);
    for (const v of fx.mainnetVectors) {
      const out = await processor.read.eval([id, encodeValue(v.input, 16)]);
      assert.equal(out, v.pass ? "0x01" : "0x00", `mainnet vector ${v.input}`);
    }
    const stored = await processor.read.netlist([id]);
    assert.equal(stored.toLowerCase(), fx.netlist.toLowerCase());
  });

  it("rejects malformed netlists and REF elements", async () => {
    const processor = await viem.deployContract("MockTapeOutProcessor");
    await assert.rejects(processor.write.tapeout(["0x00000002", 16, 1])); // truncated NAND
    await assert.rejects(processor.write.tapeout(["0x02", 16, 1])); // REF unsupported
  });
});

describe("GuardedVault (TapeOut policy gate)", () => {
  it("allows in-policy withdrawals and rejects with diagnostic bits", async () => {
    const processor = await viem.deployContract("MockTapeOutProcessor");
    const cap = loadCircuit("withdraw_cap_le"); // cap 500 units = 0.05 OKB
    const cd = loadCircuit("cooldown_ge"); // cooldown 30 s
    const { result: capId } = await processor.simulate.tapeout([cap.netlist, cap.nIn, cap.nOut]);
    await processor.write.tapeout([cap.netlist, cap.nIn, cap.nOut]);
    const { result: cdId } = await processor.simulate.tapeout([cd.netlist, cd.nIn, cd.nOut]);
    await processor.write.tapeout([cd.netlist, cd.nIn, cd.nOut]);
    const vault = await viem.deployContract("GuardedVault", [processor.address, capId, cdId]);

    const [wallet] = await viem.getWalletClients();
    const me = wallet.account.address;

    await vault.write.deposit({ value: parseEther("0.1") });
    assert.equal(await vault.read.balances([me]), parseEther("0.1"));

    // 0.04 OKB = 400 units <= 500 cap: allowed.
    assert.equal(await vault.read.previewWithdraw([me, parseEther("0.04")]), 0);
    await vault.write.withdraw([parseEther("0.04")]);
    assert.equal(await vault.read.balances([me]), parseEther("0.06"));

    // Immediate second withdrawal: cooldown circuit fails (bit 1 = 2).
    assert.equal(await vault.read.previewWithdraw([me, parseEther("0.01")]), 2);
    await assert.rejects(vault.write.withdraw([parseEther("0.01")]));

    // Over-cap withdrawal after cooldown: cap circuit fails (bit 0 = 1).
    const testClient = await viem.getTestClient();
    await testClient.increaseTime({ seconds: 31 });
    await testClient.mine({ blocks: 1 });
    assert.equal(await vault.read.previewWithdraw([me, parseEther("0.06")]), 1);
    await assert.rejects(vault.write.withdraw([parseEther("0.06")]));

    // In-policy again after cooldown.
    assert.equal(await vault.read.previewWithdraw([me, parseEther("0.05")]), 0);
    await vault.write.withdraw([parseEther("0.05")]);
    assert.equal(await vault.read.balances([me]), parseEther("0.01"));
  });
});
