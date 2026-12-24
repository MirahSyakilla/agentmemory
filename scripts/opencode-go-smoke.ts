/**
 * OpenCode Go provider smoke test (SubQ Savant 1.4 Free).
 * Usage: OPENCODE_GO_API_KEY=... npx tsx scripts/opencode-go-smoke.ts
 */
import { OpenCodeGoProvider } from "../src/providers/opencode-go.js";

const key = process.env.OPENCODE_GO_API_KEY?.trim();
if (!key) {
  console.error("FAIL: OPENCODE_GO_API_KEY is not set");
  process.exit(1);
}
process.env.OPENCODE_GO_SESSION = process.env.OPENCODE_GO_SESSION || "agentmemory-smoke";

const provider = new OpenCodeGoProvider(
  key,
  process.env.OPENCODE_GO_MODEL || "beam-contributor#max",
  256,
);

let failures = 0;
function report(name: string, ok: boolean, detail?: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? " — " + detail : ""}`);
  if (!ok) failures++;
}

try {
  const out = await provider.compress("You are a smoke test.", "Reply with exactly: OK");
  report("opencode-go compress", typeof out === "string" && out.length > 0, out.trim().slice(0, 40));
} catch (err) {
  report("opencode-go compress", false, String(err).slice(0, 200));
}

try {
  const out = await provider.summarize("You are a smoke test.", "Reply with exactly: OK");
  report("opencode-go summarize", typeof out === "string" && out.length > 0, out.trim().slice(0, 40));
} catch (err) {
  report("opencode-go summarize", false, String(err).slice(0, 200));
}

console.log(failures === 0 ? "\nALL PASS" : `\n${failures} FAILURE(S)`);
process.exit(failures === 0 ? 0 : 1);
