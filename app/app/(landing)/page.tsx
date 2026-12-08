import type { Metadata } from "next";
import { Landing } from "@/components/landing/Landing";

export const metadata: Metadata = {
  title: { absolute: "Airbag · call a level, get paid when the price touches it" },
  description:
    "Touch claims on Solana: call a price level, and a claim pays out seconds after a verified Pyth print touches it. Anyone can post the proof; the money goes to the owner. Devnet, test money.",
};

export default function LandingPage() {
  return <Landing />;
}
