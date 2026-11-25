/**
 * Mock geolocator for preview builds. Production geolocation happens at the edge and on the
 * transaction-building API (geofence-policy.md §4, L1); a static page cannot do it.
 *
 * Testing overrides (kept for the session): `?geo=US`, `?geo=vpn`, `?region=UA-43`, `?geo=clear`.
 * Default: NEXT_PUBLIC_MOCK_COUNTRY, else "demo region" (country null + demo flag).
 */
import type { GeoLocator, GeoResult } from "../adapters";

const KEY = "airbag.geo.override";

function readOverride(): { geo?: string; region?: string } {
  if (typeof window === "undefined") return {};
  try {
    const q = new URLSearchParams(window.location.search);
    const geo = q.get("geo");
    const region = q.get("region");
    if (geo === "clear") {
      window.sessionStorage.removeItem(KEY);
      return {};
    }
    if (geo || region) {
      const o = { geo: geo ?? undefined, region: region ?? undefined };
      window.sessionStorage.setItem(KEY, JSON.stringify(o));
      return o;
    }
    const saved = window.sessionStorage.getItem(KEY);
    return saved ? (JSON.parse(saved) as { geo?: string; region?: string }) : {};
  } catch {
    return {};
  }
}

export class MockGeoLocator implements GeoLocator {
  async locate(): Promise<GeoResult> {
    const o = readOverride();
    if (o.geo?.toLowerCase() === "vpn") return { country: null, region: null, anonymizer: true, source: "mock" };
    const env = process.env.NEXT_PUBLIC_MOCK_COUNTRY?.trim() || null;
    const region = o.region?.toUpperCase() ?? null;
    const country = o.geo?.toUpperCase() ?? (region ? region.slice(0, 2) : env?.toUpperCase() ?? null);
    return { country, region, anonymizer: false, source: "mock" };
  }
}
