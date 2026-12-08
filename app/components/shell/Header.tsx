import Link from "next/link";
import { Wordmark } from "./Logo";
import { TopNav } from "./Nav";
import { PriceTicker } from "./PriceTicker";
import { ThemeToggle } from "./ThemeToggle";
import { WalletButton } from "@/components/wallet/Wallet";

export function Header() {
  return (
    <header className="sticky top-0 z-40 bg-cabin/95 text-nylon backdrop-blur supports-[backdrop-filter]:bg-cabin/85">
      <div className="mx-auto flex max-w-6xl items-center gap-4 px-4 py-2.5">
        <Link href="/" aria-label="Airbag home" className="shrink-0">
          <Wordmark tone="nylon" />
        </Link>
        <TopNav />
        <div className="ml-auto flex items-center gap-1.5">
          <Link
            href="/how-it-works/"
            className="hidden whitespace-nowrap rounded-lg px-2 py-1.5 text-sm font-semibold text-nylon/70 hover:text-nylon sm:inline md:hidden"
          >
            How it works
          </Link>
          <ThemeToggle />
          <WalletButton />
        </div>
      </div>
      <PriceTicker />
    </header>
  );
}

export { PreviewBanner } from "./ModeBanner";
