import { Footer } from "@/components/shell/Footer";
import { Header, PreviewBanner } from "@/components/shell/Header";
import { BottomNav } from "@/components/shell/Nav";
import { RouteTransition } from "@/components/shell/RouteTransition";

/** The app's chrome: every page but the landing (`app/(landing)`), which draws its own full-bleed stage. */
export default function SiteLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <>
      <Header />
      <PreviewBanner />
      <main id="main" className="safe-bottom mx-auto max-w-6xl px-4 md:pb-8">
        <RouteTransition>{children}</RouteTransition>
      </main>
      <Footer />
      <BottomNav />
    </>
  );
}
