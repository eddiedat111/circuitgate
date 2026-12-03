import type { ReactNode } from "react";
import "./globals.css";

export const metadata = {
  title: "CircuitGate — TapeOut policy gates for X Layer",
  description: "Policy gates for on-chain apps, enforced by real TapeOut circuits on X Layer: Solidity gate library, TAP-02 evaluator, mainnet circuit verifier and explorer.",
};

export default function RootLayout({ children }: { children: ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
