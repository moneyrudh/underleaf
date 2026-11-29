import type { ElectrobunConfig } from "electrobun";

// Build with `bun run app` from the repo root (scripts/app.ts), which gathers resources/ first.
export default {
  app: {
    name: "underleaf",
    identifier: "dev.underleaf.app",
    version: "0.1.0",
    description: "A LaTeX workspace with Claude Code built in",
  },
  build: {
    mainProcess: "bun",
    bun: { entrypoint: "src/main.ts" },
    // Into Contents/Resources/app: the compiled server, Tectonic and the templates.
    copy: {
      "resources/bin": "bin",
      "resources/templates": "templates",
    },
    mac: {
      bundleCEF: false,
      icons: "icon.iconset",
    },
  },
  release: {
    generatePatch: false,
  },
} satisfies ElectrobunConfig;
