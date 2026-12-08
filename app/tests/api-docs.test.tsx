import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import ApiDocsPage from "@/app/(site)/api-docs/page";
import { Providers } from "@/components/providers";

const COMPLIANCE = { version: "test", termsSha256: "t".repeat(64), riskSha256: "r".repeat(64) };

describe("Touch-odds API docs", () => {
  it("labels devnet test money, documents both routes with curl against the devnet API, and turns the form off without an indexer", () => {
    render(
      <Providers compliance={COMPLIANCE}>
        <ApiDocsPage />
      </Providers>,
    );
    expect(screen.getByText("Devnet, test money, not advice.")).toBeTruthy();
    const curls = screen.getAllByText(/^curl -s/).map((e) => e.textContent ?? "");
    expect(curls.some((c) => c.includes("https://airbag-beta.vercel.app/api/v1/odds |"))).toBe(true);
    expect(curls.some((c) => c.includes("https://airbag-beta.vercel.app/api/v1/odds/quote?asset=BTC&level=45000&direction=down&end=2027-01-01T00:00:00Z"))).toBe(true);
    expect(screen.getByText(/the form is off/)).toBeTruthy();
    // the example answer is internally consistent with the documented formula
    const ex = JSON.parse((screen.getByText(/"cluster": "devnet"/).textContent ?? "").replace(/"rung": "[^"]*", "market": "[^"]*",/, "").replace(/"disclaimer": "[^"]*",/, ""));
    const r = ex.rungs[0];
    expect(r.historical.touchOdds).toBeCloseTo(Math.min(0.99, 2 * r.historical.dstar * Math.max(1, r.historical.pathMult)), 3);
    expect(r.poolOdds.touchOdds).toBeCloseTo(2 * r.poolOdds.yesPrice, 3);
    expect(r.anchor.touchOdds).toBeCloseTo(2 * r.anchor.dstar, 3);
  });
});
