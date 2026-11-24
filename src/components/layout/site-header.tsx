import { Brand } from "@/components/ui/brand";
import { WalletButton } from "@/features/wallet/components/wallet-button";
import { NavLinks } from "./nav-links";

export function SiteHeader() {
  return <header className="relative z-10 flex min-h-[76px] flex-wrap items-center justify-between gap-x-3 gap-y-2 px-4 py-3 sm:px-8 lg:px-10">
    <Brand />
    <nav aria-label="Main navigation" className="flex items-center gap-3 sm:gap-5">
      <NavLinks />
      <WalletButton />
    </nav>
  </header>;
}
