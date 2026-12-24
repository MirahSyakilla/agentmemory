import { getEnvVar } from "../config.js";
import { OpenRouterProvider } from "./openrouter.js";

export const OPENCODE_GO_ENDPOINT =
  "https://opencode.ai/inference/go/openai/v1/chat/completions";

export const OPENCODE_GO_DEFAULT_MODEL = "subq-savant-1.5";

/**
 * OpenCode Go provider (OpenAI-compatible endpoint).
 *
 * Requires:
 *  - OPENCODE_GO_API_KEY     personal Go API key (oc_sk_...)
 *  - OPENCODE_GO_MODEL       default subq-savant-1.5
 *  - OPENCODE_GO_SESSION     stable routing session id (x-opencode-session)
 */
export class OpenCodeGoProvider extends OpenRouterProvider {
  constructor(apiKey: string, model: string, maxTokens: number) {
    super(apiKey, model, maxTokens, OPENCODE_GO_ENDPOINT, {
      name: "opencode-go",
      headers: {
        "x-opencode-session":
          getEnvVar("OPENCODE_GO_SESSION")?.trim() || "agentmemory-main",
        "User-Agent": "agentmemory/0.9.40",
      },
    });
  }
}
