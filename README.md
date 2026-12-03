# CircuitGate

**Policy gates for on-chain apps, enforced by real TapeOut circuits on X Layer.**

Smart-contract risk limits are usually Solidity constants an owner can quietly change, or
off-chain checks nobody can audit. CircuitGate moves the rules into TapeOut NAND circuits:
the limit is baked into a netlist that lives on chain, anyone can read it, and anyone can
re-run `eval` for free to check exactly what a gate enforces. A rejection comes back with
diagnostic bits that say which rule stopped the action.

Built for the **X Layer TapeOut Accelerate** hackathon (Build X series).

## What is in this repo

| Piece | What it does |
| --- | --- |
| `contracts/libraries/TapeOutGate.sol` | Solidity library: evaluate a list of TapeOut policy circuits with saturation-safe encoding, return diagnostic bits. Drop-in for X Layer mainnet apps. |
| `contracts/libraries/TapeOutSignal.sol` | TAP-02 §5 bit packing with saturation (never truncation). |
| `contracts/interfaces/ITapeOutProcessor.sol` | The real TapeOut processor/factory surface on X Layer mainnet (factory `0x1f09daefa827f02cbb40967cc91b259763760761`). |
| `contracts/MockTapeOutProcessor.sol` | A full TAP-02 evaluator in Solidity (NAND + LATCH), so the identical netlist bytes run on X Layer testnet where the real factory is not deployed. |
| `contracts/GuardedVault.sol` | Demo savings vault gated by two circuits: withdrawal cap + cooldown. |
| `lib/tap02.ts` | TypeScript TAP-02 decoder/evaluator (NAND, LATCH, REF), used by the verifier and the web explorer. |
| `scripts/verify-mainnet.ts` | CircuitLens verifier: reads real mainnet circuits, simulates them locally, cross-checks against on-chain `eval`, infers their policy. |
| `scripts/gen_circuits.py` | Generates comparator netlists (x ≤ K / x ≥ K) with exhaustive self-checks. |
| `app/page.tsx` | Web explorer: load any mainnet circuit, simulate in-browser, verify against `eval`; plus the GuardedVault testnet demo. |

## Proof it works

### 1. Real mainnet circuits, verified bit-for-bit

`scripts/verify-mainnet.ts` against the ViperX Risk Guardian processor
`0xb57b56034e2dc25161e2512CfC40b24EA3bee1Fb` on X Layer mainnet (478 processors are
registered in the factory). Full report: `verification-report.json`.

| Circuit | Gates | Local sim | On-chain checks | Mismatches | Inferred policy |
| --- | --- | --- | --- | --- | --- |
| 1 | 38 | 65,536 inputs (exhaustive) | 63 | 0 | PASS iff x ≤ 2000 |
| 2 | 41 | 65,536 inputs (exhaustive) | 63 | 0 | PASS iff x ≤ 200 |
| 3 | 37 | 65,536 inputs (exhaustive) | 63 | 0 | PASS iff x ≤ 2500 |
| 4 | 42 | 65,536 inputs (exhaustive) | 63 | 0 | PASS iff x ≥ 10 |

The Solidity evaluator is also tested against recorded mainnet vectors: the same
`leverage_le` netlist bytes produce the same results in `MockTapeOutProcessor` as on
mainnet (500 → pass, 2000 → pass, 2500 → fail). See `test/CircuitGate.test.ts`.

### 2. GuardedVault live on X Layer testnet (chain 1952)

The real TapeOut factory is mainnet-only, so the demo runs the identical netlists through
`MockTapeOutProcessor` on testnet (free faucet OKB). Addresses in `deployments.json`:

- Processor: `0x8abd7cd0fc516c5ba1984592cfd8eb08b28e56d4`
  - Circuit 1 `withdraw_cap_le`: PASS iff amount ≤ 500 units (0.05 OKB), 38 NAND gates
  - Circuit 2 `cooldown_ge`: PASS iff seconds since last withdrawal ≥ 30, 40 NAND gates
- GuardedVault: `0xa28cf8aae8d710a1c2b2877173c78568386ab051`

Demo run (`demo-log.txt`): deposit → in-policy withdrawal succeeds → immediate second
withdrawal reverts with `CircuitGateRejectedError(2)` (cooldown circuit) → over-cap amount
previews diagnostic bits 3 → after 31 s the withdrawal succeeds again.

## Product, users, revenue

- **Product:** a policy-gate toolkit for X Layer: Solidity library + TAP-02 evaluator +
  circuit verifier/explorer, with a hosted verification API on top.
- **Target users:** AI-agent wallet builders who need spending rules an agent cannot talk
  its way around; vault/protocol teams who want risk limits users can audit down to the
  gate; TapeOut circuit authors who need to verify and document what their circuits enforce.
- **How we reach them:** open-source library and verifier (this repo), the free web
  explorer, and integration support for teams shipping circuit-gated products on X Layer.
- **Revenue model:** per-check pricing on the hosted verification/monitoring API
  (continuous re-evaluation of a customer's gates with alerting), plus paid integration
  support. The core library stays open source.
- **Why users pay and stay:** a circuit gate is auditable by anyone, forever, for free —
  that trust is the product. Once a team's limits live in circuits, switching means
  re-taping-out and re-auditing, so the verification relationship is sticky.

## Run it

```bash
npm install
npx hardhat test                                   # contracts + mainnet-vector tests
npx tsx scripts/verify-mainnet.ts                  # verify real mainnet circuits
python3 scripts/gen_circuits.py --name my_cap --bits 16 --max 1000
set -a; source .env; set +a                        # DEPLOYER_PRIVATE_KEY
npx hardhat run scripts/deploy.ts --network xlayerTestnet
npm run dev                                        # web explorer
```

Testnet OKB: https://web3.okx.com/xlayer/faucet · Testnet RPC: `https://testrpc.xlayer.tech/terigon` (chain 1952) · Mainnet RPC: `https://rpc.xlayer.tech` (chain 196)

## Notes

- `MockTapeOutProcessor` supports NAND and LATCH elements; REF (cross-processor
  composition) is rejected at tapeout — that remains a mainnet-factory feature. The
  TypeScript evaluator handles REF via a resolver.
- Values are saturated to the circuit width before eval, never truncated: truncating
  65537 into a 16-bit circuit would present it as 1 and defeat a ceiling check.
