"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";

const links = [["/replay", "Replay"], ["/verify", "Verify"], ["/docs", "How it works"]] as const;

export function NavLinks() {
  const path = usePathname();
  return <>
    {links.map(([href, label]) => {
      const here = path === href;
      return <Link key={href} href={href} aria-current={here ? "page" : undefined} className={`inline-flex min-h-11 items-center rounded-lg px-1 text-xs font-semibold transition-colors hover:text-white focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[#8798ff] sm:text-sm ${here ? "text-white" : "text-[#b6bed2]"}`}>{label}</Link>;
    })}
  </>;
}
