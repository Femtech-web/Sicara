import type { NextConfig } from "next";

const config: NextConfig = {
  poweredByHeader: false,
  // The app's own scope: legacy prototypes with their own dependencies stay out of the deploy's type check.
  typescript: { tsconfigPath: "tsconfig.web.json" },
  outputFileTracingExcludes: {
    "/*": ["./.local/**/*", "./private-notes/**/*", "./marketing/**/*", "./crates/**/*", "./legacy/prototypes/**/*", "./tests/**/*", "./docker/**/*", "./cli/**/*", "./contracts/**/*", "./.env*"],
  },
  experimental: { optimizePackageImports: ["@phosphor-icons/react"] },
};

export default config;
