// The buy's one automatic retry after a StalePrint / FuturePrint refusal (lib/chain/trade.ts):
// on devnet without Hermes the print account mirrors mainnet's ~5 s push feed and is now and
// then past the 8 s staleness bound when a buy executes (docs/DEVNET.md §8).
import { describe, expect, it } from "vitest";
import { printRetryFailedText, printTimingRefusal, withPrintRetry } from "@/lib/chain/trade";
import { TxError, describeTxError } from "@/lib/chain/tx";

// as the program logs a guard refusal (Anchor, GuardCode offset 7000: FuturePrint 7007, StalePrint 7008)
const anchorLogs = (code: "StalePrint" | "FuturePrint", n: number, msg: string) => [
  "Program AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe invoke [1]",
  "Program log: Instruction: BuyClaim",
  `Program log: AnchorError occurred. Error Code: ${code}. Error Number: ${n}. Error Message: ${msg}.`,
  "Program AirC5y2kifutGfwgeuz9i1G7unUDG1EvNZ4NLT3dbBxe failed: custom program error: 0x" + n.toString(16),
];
const stale = () => describeTxError({ message: "simulation failed", context: { logs: anchorLogs("StalePrint", 7008, "print is stale") } });
const future = () => describeTxError({ message: "simulation failed", context: { logs: anchorLogs("FuturePrint", 7007, "print is from the future") } });

describe("print timing refusals", () => {
  it("recognises StalePrint and FuturePrint from preflight logs, on-chain errors and messages", () => {
    expect(stale().message).toBe("print is stale");
    expect(printTimingRefusal(stale())).toBe("stale");
    expect(printTimingRefusal(future())).toBe("future");
    expect(printTimingRefusal(new TxError('Transaction failed: {"InstructionError":[2,{"Custom":7008}]}'))).toBe("stale");
    expect(printTimingRefusal(new TxError('Transaction failed: {"InstructionError":[2,{"Custom":7007}]}'))).toBe("future");
    expect(printTimingRefusal(new Error("custom program error: 0x1b60"))).toBe("stale");
    // anything else is not retried
    expect(printTimingRefusal(new TxError("The pool moved beyond your slippage band since you signed."))).toBeNull();
    expect(printTimingRefusal(new TxError('Transaction failed: {"InstructionError":[2,{"Custom":7009}]}'))).toBeNull();
    expect(printTimingRefusal(new Error("User rejected the request."))).toBeNull();
  });

  it("retries once after a stale print and returns the second result", async () => {
    let n = 0;
    const why: string[] = [];
    const r = await withPrintRetry(async () => {
      if (n++ === 0) throw stale();
      return "sig-2";
    }, (w) => why.push(w));
    expect(r).toBe("sig-2");
    expect(n).toBe(2);
    expect(why).toHaveLength(1);
    expect(why[0]).toMatch(/approve the buy once more/);
  });

  it("explains plainly when the retry is refused too, keeping the logs", async () => {
    let n = 0;
    const p = withPrintRetry(async () => {
      n++;
      throw n === 1 ? future() : stale();
    });
    await expect(p).rejects.toThrow(printRetryFailedText("stale"));
    await p.catch((e: TxError) => expect(e.logs.some((l) => l.includes("StalePrint"))).toBe(true));
    expect(n).toBe(2);
    expect(printRetryFailedText("stale")).toMatch(/Nothing was charged/);
  });

  it("does not retry other failures, and does not retry twice", async () => {
    let n = 0;
    await expect(
      withPrintRetry(async () => {
        n++;
        throw new TxError("The wallet did not sign; nothing was sent");
      }),
    ).rejects.toThrow(/did not sign/);
    expect(n).toBe(1);
    n = 0;
    await expect(
      withPrintRetry(async () => {
        n++;
        if (n === 1) throw stale();
        throw new TxError("Not confirmed in time; check the explorer before retrying");
      }),
    ).rejects.toThrow(/Not confirmed in time/);
    expect(n).toBe(2);
  });
});
