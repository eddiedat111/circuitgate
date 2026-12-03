/**
 * Deploys CircuitGate to X Layer testnet (chain 1952) and runs the demo:
 *   1. MockTapeOutProcessor (Solidity TAP-02 evaluator)
 *   2. tapeout of the two policy circuits (withdraw cap, cooldown)
 *   3. GuardedVault wired to those circuits
 *   4. demo: deposit -> in-policy withdraw -> cooldown rejection ->
 *      cap rejection (preview) -> in-policy withdraw
 *
 * The real TapeOut factory lives on X Layer mainnet (196); the mock runs
 * the identical netlist bytes on testnet so the full flow is testable
 * with free faucet OKB. Writes deployments.json and demo-log.txt.
 *
 * Usage: npx hardhat run scripts/deploy.ts --network xlayerTestnet
 */
import { readFileSync, writeFileSync, appendFileSync } from "node:fs";
import hre from "hardhat";
import { formatEther, parseEther } from "viem";

const { viem } = await hre.network.connect();
const log = (s: string) => {
  console.log(s);
  appendFileSync(new URL("../demo-log.txt", import.meta.url), s + "\n");
};
writeFileSync(new URL("../demo-log.txt", import.meta.url), "");

function loadCircuit(name: string) {
  return JSON.parse(readFileSync(new URL(`../circuits/${name}.json`, import.meta.url), "utf8"));
}

const [wallet] = await viem.getWalletClients();
const publicClient = await viem.getPublicClient();
const me = wallet.account.address;
const balance = await publicClient.getBalance({ address: me });
log(`Deployer ${me} balance ${formatEther(balance)} OKB (testnet)`);
if (balance === 0n) throw new Error("No testnet OKB. Fund via https://web3.okx.com/xlayer/faucet");

const processor = await viem.deployContract("MockTapeOutProcessor");
log(`MockTapeOutProcessor: ${processor.address}`);

// The public testnet RPC can lag a block behind on reads right after a
// deploy; wait until the code is visible before simulating calls.
for (let i = 0; i < 30; i++) {
  const code = await publicClient.getCode({ address: processor.address });
  if (code && code !== "0x") break;
  await new Promise((r) => setTimeout(r, 2000));
}

async function tapeoutWithRetry(c: any): Promise<{ id: bigint; tx: `0x${string}` }> {
  // Do not trust simulate() for the id: the public RPC can serve stale
  // state right after a write. Write first, then read nextId() back.
  const before = await processor.read.nextId();
  const tx = await processor.write.tapeout([c.netlist, c.nIn, c.nOut]);
  await publicClient.waitForTransactionReceipt({ hash: tx });
  for (let attempt = 0; attempt < 15; attempt++) {
    const after = await processor.read.nextId();
    if (after > before) return { id: after - 1n, tx };
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("nextId did not advance after tapeout");
}

const cap = loadCircuit("withdraw_cap_le");
const cd = loadCircuit("cooldown_ge");
const { id: capId, tx: capTx } = await tapeoutWithRetry(cap);
log(`Circuit ${capId} withdraw_cap_le (PASS iff amount <= ${cap.threshold} units = 0.05 OKB), ${cap.gates} NAND gates, tx ${capTx}`);
const { id: cdId, tx: cdTx } = await tapeoutWithRetry(cd);
log(`Circuit ${cdId} cooldown_ge (PASS iff seconds >= ${cd.threshold}), ${cd.gates} NAND gates, tx ${cdTx}`);

const vault = await viem.deployContract("GuardedVault", [processor.address, capId, cdId]);
log(`GuardedVault: ${vault.address}`);

// Demo amounts, scaled to whatever the faucet gave us.
const depositAmt = balance > parseEther("0.12") ? parseEther("0.08") : (balance * 6n) / 10n;
const okAmt = depositAmt / 2n; // <= 0.04 OKB, under the 0.05 cap
log(`\nDemo: deposit ${formatEther(depositAmt)} OKB`);
const depTx = await vault.write.deposit({ value: depositAmt });
log(`  deposit tx ${depTx}`);

log(`Demo: withdraw ${formatEther(okAmt)} OKB (in policy)`);
log(`  preview bits: ${await vault.read.previewWithdraw([me, okAmt])} (0 = allowed)`);
const w1Tx = await vault.write.withdraw([okAmt]);
log(`  withdraw tx ${w1Tx}`);

log(`Demo: immediate second withdraw ${formatEther(okAmt / 2n)} OKB (cooldown circuit must reject)`);
log(`  preview bits: ${await vault.read.previewWithdraw([me, okAmt / 2n])} (2 = cooldown failed)`);
try {
  await vault.write.withdraw([okAmt / 2n]);
  log("  UNEXPECTED: withdrawal succeeded");
} catch {
  log("  reverted as expected: CircuitGateRejectedError(2)");
}

log(`Demo: over-cap preview 0.06 OKB (cap circuit must reject)`);
log(`  preview bits: ${await vault.read.previewWithdraw([me, parseEther("0.06")])} (1 = cap failed, 3 = both)`);

log("Demo: waiting 31 s for the cooldown to expire...");
await new Promise((r) => setTimeout(r, 31_000));
log(`Demo: withdraw ${formatEther(okAmt)} OKB again (in policy)`);
log(`  preview bits: ${await vault.read.previewWithdraw([me, okAmt])} (0 = allowed)`);
const w2Tx = await vault.write.withdraw([okAmt]);
log(`  withdraw tx ${w2Tx}`);
log(`Final vault balance for deployer: ${formatEther(await vault.read.balances([me]))} OKB`);

writeFileSync(
  new URL("../deployments.json", import.meta.url),
  JSON.stringify(
    {
      network: "X Layer testnet (1952)",
      processor: processor.address,
      capCircuitId: Number(capId),
      cooldownCircuitId: Number(cdId),
      vault: vault.address,
      deployer: me,
      txs: { capTapeout: capTx, cooldownTapeout: cdTx, deposit: depTx, withdraw1: w1Tx, withdraw2: w2Tx },
    },
    null,
    2,
  ),
);
log("\nWrote deployments.json");
