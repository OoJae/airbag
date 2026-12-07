import type { Metadata, Viewport } from "next";
import "@fontsource-variable/schibsted-grotesk";
import "@fontsource-variable/jetbrains-mono";
import "./globals.css";
import { AlertWatcher } from "@/components/alerts/AlertWatcher";
import { Providers } from "@/components/providers";
import { Footer } from "@/components/shell/Footer";
import { Header, PreviewBanner } from "@/components/shell/Header";
import { BottomNav } from "@/components/shell/Nav";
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
  icons: { icon: [{ url: "/icons/icon.svg", type: "image/svg+xml" }] },
};

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
  themeColor: [
    { media: "(prefers-color-scheme: light)", color: "#f3f1ea" },
    { media: "(prefers-color-scheme: dark)", color: "#0a0c0f" },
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
          <Header />
          <PreviewBanner />
          <main id="main" className="safe-bottom mx-auto max-w-6xl px-4 md:pb-8">
            {children}
          </main>
          <Footer />
          <BottomNav />
          <ConnectDialog />
          <ServiceWorker />
          <AlertWatcher />
        </Providers>
      </body>
    </html>
  );
}
