import { readFileSync } from "node:fs";
import path from "node:path";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { HitBoard } from "@/components/board/HitBoard";
import { DevnetGeoBanner, GeoGate } from "@/components/geo/GeoGate";
import { evaluateGeoForCluster } from "@/lib/geofence";
import { Providers } from "@/components/providers";
import { ChecksTable } from "@/components/verify/ChecksTable";
import { PrintChecker } from "@/components/verify/PrintChecker";
import { PYTH_RECEIVERS } from "@/lib/constants";

const COMPLIANCE = { version: "test", termsSha256: "t".repeat(64), riskSha256: "r".repeat(64) };

function withProviders(ui: React.ReactNode) {
  return render(<Providers compliance={COMPLIANCE}>{ui}</Providers>);
}

beforeEach(() => {
  window.history.replaceState(null, "", "/");
});

describe("GeoGate", () => {
  it("blocks a restricted country and renders none of the gated content", async () => {
    window.history.replaceState(null, "", "/?geo=US");
    withProviders(
      <GeoGate feature="The Hit Board">
        <p>secret odds</p>
      </GeoGate>,
    );
    expect(await screen.findByText("Airbag is not available here")).toBeTruthy();
    expect(screen.queryByText("secret odds")).toBeNull();
    expect(screen.getByText("United States")).toBeTruthy();
  });

  it("fails closed for anonymised networks", async () => {
    window.history.replaceState(null, "", "/?geo=vpn");
    withProviders(
      <GeoGate feature="Cover">
        <p>secret odds</p>
      </GeoGate>,
    );
    expect(await screen.findByText("Airbag is not available here")).toBeTruthy();
    expect(screen.getByText(/ANONYMIZER/)).toBeTruthy();
  });

  it("asks for the 18+ and eligibility confirmation before showing content", async () => {
    withProviders(
      <GeoGate feature="The Hit Board">
        <p>secret odds</p>
      </GeoGate>,
    );
    const go = await screen.findByRole("button", { name: "Continue" });
    expect((go as HTMLButtonElement).disabled).toBe(true);
    for (const box of screen.getAllByRole("checkbox")) fireEvent.click(box);
    expect((go as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(go);
    expect(await screen.findByText("secret odds")).toBeTruthy();
  });
});

describe("devnet geofence banner (advisory)", () => {
  it("says it is a no-real-money devnet deployment, links the policy, and names what mainnet would block", () => {
    render(<DevnetGeoBanner decision={evaluateGeoForCluster({ country: "US" }, "devnet")} />);
    expect(screen.getByRole("note").textContent).toMatch(/Devnet test deployment: no real money\. The mainnet app is geofenced/);
    expect(screen.getByRole("link", { name: "Geofence policy" }).getAttribute("href")).toMatch(/^\/terms\/?#geofence-policy$/);
    expect(screen.getByText(/On mainnet this location would be blocked: United States/)).toBeTruthy();
  });
});

describe("HitBoard", () => {
  it("renders the BTC year-end ladder with live and queued levels", async () => {
    localStorage.setItem("airbag.entry.v1", "yes");
    withProviders(
      <GeoGate feature="The Hit Board">
        <HitBoard />
      </GeoGate>,
    );
    expect(await screen.findByText(/What will BTC touch by 1 January\?/)).toBeTruthy();
    // one board per window: the mock lists a to-Monday window and the year-end one
    expect(screen.getByRole("navigation", { name: "BTC windows" })).toBeTruthy();
    const up = screen.getByRole("list", { name: /^BTC up levels, window ending .* 1 Jan/ });
    expect(within(up).getByText("$67,500")).toBeTruthy();
    expect(within(up).getByText("$100,000")).toBeTruthy();
    // Live levels are buttons with an accessible "pays … costs …" label.
    expect(screen.getAllByRole("button", { name: /touches \$\d[\d,]*: pays \$10, costs \$/ }).length).toBeGreaterThan(0);
    // Unseeded levels say why they are not sold.
    expect(screen.getAllByText("Queued").length).toBeGreaterThan(0);
  });

  it("switches to SOL", async () => {
    localStorage.setItem("airbag.entry.v1", "yes");
    withProviders(
      <GeoGate feature="The Hit Board">
        <HitBoard />
      </GeoGate>,
    );
    await screen.findAllByText(/What will BTC touch/);
    await act(async () => {
      fireEvent.click(screen.getByRole("radio", { name: "SOL" }));
    });
    expect(await screen.findByText(/What will SOL touch by 1 January\?/)).toBeTruthy();
  });
});

describe("Verify", () => {
  it("ChecksTable counts passes", () => {
    render(
      <ChecksTable
        checks={[
          { id: "a", label: "A", source: "s", expected: "x", actual: "x", pass: true },
          { id: "b", label: "B", source: "s", expected: "x", actual: "y", pass: false },
        ]}
      />,
    );
    expect(screen.getByText("1/2 pass")).toBeTruthy();
  });

  it("PrintChecker passes a real mainnet BTC print against its default terms", async () => {
    const b64 = readFileSync(
      path.resolve(__dirname, "..", "..", "spikes", "oracles", "fixtures", "btc_usd.pro_compatible.snap1.b64"),
      "utf8",
    ).trim();
    render(<PrintChecker />);
    fireEvent.change(screen.getByLabelText(/Account data/), { target: { value: b64 } });
    expect((screen.getByLabelText("Owner program") as HTMLInputElement).value).toBe(PYTH_RECEIVERS.proCompatible);
    fireEvent.click(screen.getByRole("button", { name: "Run the checks" }));
    expect(await screen.findByText("9/9 pass")).toBeTruthy();
  });
});
