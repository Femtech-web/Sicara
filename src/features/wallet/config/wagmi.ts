import { createConfig, fallback, http } from "wagmi";
import { sepolia } from "wagmi/chains";
import { injected } from "wagmi/connectors/injected";

export function makeWalletConfig() {
  return createConfig({
    chains: [sepolia],
    connectors: [injected()],
    // Public endpoints rate-limit a page left open, so one of them alone can stop a loan.
    transports: { [sepolia.id]: fallback([http("https://ethereum-sepolia-rpc.publicnode.com"), http()]) },
    ssr: true,
  });
}
