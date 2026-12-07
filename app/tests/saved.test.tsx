import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { SavedWallView } from "@/components/saved/SavedWall";
import { IndexerClient, parsePayout } from "@/lib/chain/indexer";
import { e18ToNumber, latencyText, savedRow, savedTotals } from "@/lib/payouts";

// Two rows exactly as the devnet indexer served /v1/payouts on 7 Dec 2026 (SOL asset 0, BTC asset 1).
const LIVE = {
  payouts: [
    {
      claim: "AnKo2a7T8pJvUmYR7j6XopiCAVNES7c2gFubiiSmvXCg",
      signature: "3umhEmvAhVvroauwQ5riKipS2uefKLfHDKFtQhevV83mWT7s6hTASZgjrR6oP1wu1fdq33PjgQRUcHGZ1SbQLSjP",
      slot: 530473839,
      block_time: 1796649281,
      owner: "2JpHVxj2ojPpLExPgSDUx6tAK6SNdcAyjReV8HLpD6GD",
      destination: "BYAFjyrhsNPwEUQqmCSCw3mDCQGJxJ76ddNGrUyuEPdm",
      cover: 10000000,
      rule: 0,
      publish_time: 1796649263,
      rung: "427WU8JCQy4Tn57kbxiXezAPKz4Wrd65rmNmeYPKffGq",
      prover: "54o6PpQYYWNWNyWuXFMKqGzchdfmQJDSo1BouR3b8LdP",
      posted_slot: 530473839,
      price_e18: "61238551990000000000",
      source: "92EuxPnQKFfDBQ1DynjuKb41CXUVGnX2nJcaVYzuckD3",
      latency_s: 18,
      latency_slots: 0,
      asset: 0,
      direction: 0,
      barrier_e8: 6125000000,
      class: 0,
    },
    {
      claim: "Fg5zfsKwbo17DRgtPWEt95C7VgPFFG5xFoCPuZD6AyV7",
      signature: "3a8aGsC5thzajTxszdpmH1PqNFUrStenWYZJxMPfCXbY4idFuHqjk8k99esDwv7NtcAf2F8UxyLHgNuckPy4R3yg",
      slot: 530462042,
      block_time: 1796646447,
      owner: "2JpHVxj2ojPpLExPgSDUx6tAK6SNdcAyjReV8HLpD6GD",
      cover: 10000000,
      rule: 0,
      publish_time: 1796646439,
      rung: "DemNpwYJCnY88VKXyNK2EXuxUKNXvATRabbYSZ3mQd82",
      prover: "54o6PpQYYWNWNyWuXFMKqGzchdfmQJDSo1BouR3b8LdP",
      price_e18: "47249123494390000000000",
      latency_s: 8,
      asset: 1,
      direction: 0,
      barrier_e8: 4725000000000,
      class: 0,
    },
    { signature: "no claim: dropped" },
  ],
};

const fakeFetch = (body: unknown) =>
  (async (url: string | URL | Request) => {
    expect(String(url)).toBe("https://idx.example/v1/payouts?limit=500&offset=0");
    return new Response(JSON.stringify(body), { status: 200 });
  }) as typeof fetch;

describe("Saved by Airbag: payouts", () => {
  it("parses /v1/payouts rows and drops malformed ones", async () => {
    const list = await new IndexerClient("https://idx.example", fakeFetch(LIVE)).payouts(500);
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({ claim: LIVE.payouts[0]!.claim, blockTime: 1796649281, publishTime: 1796649263, latencySeconds: 18, asset: 0, barrierE8: 6125000000 });
    expect(parsePayout({ claim: "x" })).toBeNull();
  });

  it("maps a payout to a row: asset, level, print price, latency, rule", () => {
    const rows = LIVE.payouts.map((p) => parsePayout(p)).filter((p) => p !== null).map(savedRow);
    expect(rows[0]!).toMatchObject({ asset: "SOL", direction: "down", level: 61.25, product: "cover", coverUsd: 10, latencySeconds: 18, rule: "a" });
    expect(rows[0]!.printPrice).toBeCloseTo(61.23855199, 8);
    expect(rows[1]!).toMatchObject({ asset: "BTC", level: 47_250 });
    expect(rows[1]!.printPrice).toBeCloseTo(47_249.12349439, 6);
    expect(savedTotals(rows)).toEqual({ count: 2, paidUsd: 20, medianLatency: 13, fastestLatency: 8, provers: 1 });
    // latency falls back to block time − publish time when the indexer did not report one
    const p = parsePayout({ ...LIVE.payouts[0]!, latency_s: null })!;
    expect(savedRow(p).latencySeconds).toBe(18);
  });

  it("formats e18 prices and latencies", () => {
    expect(e18ToNumber("-1500000000000000000")).toBe(-1.5);
    expect(latencyText(8)).toBe("8 s");
    expect(latencyText(125)).toBe("2 min 5 s");
    expect(latencyText(3_660)).toBe("1 h 1 min");
    expect(latencyText(null)).toBe("—");
  });
});

describe("Saved by Airbag: the wall", () => {
  const rows = LIVE.payouts.map((p) => parsePayout(p)).filter((p) => p !== null).map(savedRow);
  const explorer = (sig: string) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;

  it("shows a loading state, then an error state", () => {
    const { rerender } = render(<SavedWallView rows={null} error={null} cluster="devnet" explorer={explorer} />);
    expect(screen.getByLabelText("Loading payouts")).toBeTruthy();
    rerender(<SavedWallView rows={null} error="HTTP 502" cluster="devnet" explorer={explorer} />);
    expect(screen.getByText(/Could not read payouts from the indexer \(HTTP 502\)/)).toBeTruthy();
  });

  it("shows an empty state", () => {
    render(<SavedWallView rows={[]} error={null} cluster="devnet" explorer={explorer} />);
    expect(screen.getByText("No payouts yet on this deployment.")).toBeTruthy();
    expect(screen.queryByText("Share card")).toBeNull();
  });

  it("lists every payout with verify and explorer links, devnet labels and a share card", () => {
    render(<SavedWallView rows={rows} error={null} cluster="devnet" explorer={explorer} />);
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    const first = within(items[0]!);
    expect(first.getByText("SOL $61.25")).toBeTruthy();
    expect(first.getByText("$61.24")).toBeTruthy();
    // next/link drops the trailing slash outside a trailingSlash build
    expect(first.getByRole("link", { name: "Verify" }).getAttribute("href")).toMatch(new RegExp(`^/verify/live/?\\?claim=${rows[0]!.claim}$`));
    expect(first.getByRole("link", { name: "Explorer ↗" }).getAttribute("href")).toBe(explorer(rows[0]!.signature));
    expect(first.getByText("prover 54o6…8LdP")).toBeTruthy();
    expect(screen.getAllByText("devnet · test dUSDC").length).toBeGreaterThan(0);
    // the card defaults to the newest payout and switches on "Card"
    expect(screen.getByRole("img", { name: /\$10\.00 paid 18 s after a print touched SOL \$61\.25/ })).toBeTruthy();
    fireEvent.click(within(items[1]!).getByRole("button", { name: "Card" }));
    expect(screen.getByRole("img", { name: /\$10\.00 paid 8 s after a print touched BTC \$47,250/ })).toBeTruthy();
    expect(screen.getByText(/DEVNET · TEST dUSDC/)).toBeTruthy();
  });
});
