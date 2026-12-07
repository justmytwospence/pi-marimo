// A stand-in for a marimo that fails at startup, to check what the live fixture reports.
import { writeSync } from "node:fs";

const [mode] = process.argv.slice(2);
if (mode === "early-exit") {
  writeSync(2, `start-of-stderr ${"x".repeat(6000)}\nlast line from marimo\n`);
  process.exit(3);
}
process.exit(2);
