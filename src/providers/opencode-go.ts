import { getEnvVar } from "../config.js";
import { OpenRouterProvider } from "./openrouter.js";

export const OPENCODE_GO_ENDPOINT =
  "https://opencode.ai/inference/go/openai/v1/chat/completions";

export const OPENCODE_GO_DEFAULT_MODEL = "beam-contributor#max";

/**
 * OpenCode Go provider (OpenAI-compatible endpoint).
 *
 * Requires:
 *  - OPENCODE_GO_API_KEY     personal Go API key (oc_sk_...)
 *  - OPENCODE_GO_MODEL       default beam-contributor#max (OpenCode model ref)
 *  - OPENCODE_GO_SESSION     stable routing session id (x-opencode-session)
 *
 * OpenCode model refs of the form `opencode-go/<id>#<variant>` are translated
 * to the Go API model `<id>` plus the variant's `reasoning_effort` body field.
 */
export function parseOpenCodeGoRef(ref: string): {
  model: string;
  body: Record<string, unknown>;
} {
  let raw = ref.trim() || OPENCODE_GO_DEFAULT_MODEL;
  if (raw.startsWith("opencode-go/")) raw = raw.slice("opencode-go/".length);
  const hash = raw.indexOf("#");
  const model = (hash >= 0 ? raw.slice(0, hash) : raw) || "beam-contributor";
  const variant = hash >= 0 ? raw.slice(hash + 1).trim() : "";
  return {
    model,
    body: variant ? { reasoning_effort: variant } : {},
  };
}

export class OpenCodeGoProvider extends OpenRouterProvider {
  constructor(apiKey: string, model: string, maxTokens: number) {
    const parsed = parseOpenCodeGoRef(model);
    super(apiKey, parsed.model, maxTokens, OPENCODE_GO_ENDPOINT, {
      name: "opencode-go",
      headers: {
        "x-opencode-session":
          getEnvVar("OPENCODE_GO_SESSION")?.trim() || "agentmemory-main",
        "User-Agent": "agentmemory/0.9.40",
      },
      body: parsed.body,
    });
  }
}
