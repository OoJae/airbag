import type { Metadata, Viewport } from "next";
import "@fontsource-variable/schibsted-grotesk";
import "@fontsource-variable/jetbrains-mono";
import "@fontsource-variable/anybody/wdth.css";
import "./globals.css";
import { AlertWatcher } from "@/components/alerts/AlertWatcher";
import { Providers } from "@/components/providers";
import { ServiceWorker } from "@/components/shell/ServiceWorker";
import { THEME_SCRIPT } from "@/components/shell/ThemeToggle";
import { ConnectDialog } from "@/components/wallet/Wallet";
import { complianceVersion } from "@/lib/compliance.server";

export const metadata: Metadata = {
  title: { default: "Airbag · touch claims on Solana", template: "%s · Airbag" },
  description:
    "Touch claims for Phoenix perps traders: a claim pays its cover seconds after a verified Pyth print reaches your level, and anyone can submit the proof.",
  applicationName: "Airbag",
  appleWebApp: { capable: true, title: "Airbag", statusBarStyle: "black-translucent" },
  formatDetection: { telephone: false },
  icons: {
    icon: [
      { url: "/icons/icon.svg", type: "image/svg+xml" },
      { url: "/icons/icon-192.png", type: "image/png", sizes: "192x192" },
    ],
    apple: [{ url: "/icons/apple-touch-icon.png", sizes: "180x180" }],
  },
  metadataBase: new URL("https://airbag-beta.vercel.app"),
  openGraph: {
    type: "website",
    siteName: "Airbag",
    title: "Airbag · call a level, get paid when the price touches it",
    description: "Touch claims on Solana: a claim pays out seconds after a verified Pyth print touches your level. Devnet, test money.",
    images: [{ url: "/brand/og.png", width: 1200, height: 630, alt: "AIRBAG, a dashed barrier with the touch point, and the crash-target mark" }],
  },
  twitter: { card: "summary_large_image", images: ["/brand/og.png"] },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f1efe8" },
    { media: "(prefers-color-scheme: dark)", color: "#0b0c0e" },
  ],
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const compliance = complianceVersion();
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_SCRIPT }} />
      </head>
      <body className="min-h-dvh">
        <a
          href="#main"
          className="sr-only focus:not-sr-only focus:fixed focus:left-3 focus:top-3 focus:z-50 focus:rounded-lg focus:bg-surface focus:px-3 focus:py-2"
        >
          Skip to content
        </a>
        <Providers compliance={compliance}>
          {children}
          <ConnectDialog />
          <ServiceWorker />
          <AlertWatcher />
        </Providers>
      </body>
    </html>
  );
}
