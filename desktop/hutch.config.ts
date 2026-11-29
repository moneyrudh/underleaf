// Electrobun's toolchain (Hutch). scripts/app.ts runs these; there's nothing to run here by hand.
export default {
  scripts: {
    install: ["hutch", "install", "--frozen-lockfile"],
    build: ["hutch", "electrobun", "build", "--env=stable"],
  },
  electrobun: {
    version: "2.0.7",
  },
};
