import { describe, expect, it, vi } from "vitest";
import type { Usage } from "@earendil-works/pi-ai";
import { rewriteSearchQuery } from "./query-rewrite.ts";
import type { SummaryGenerationContext } from "./summary-review.ts";

const MODEL = { provider: "anthropic", id: "claude-haiku-4-5", input: ["text"], contextWindow: 8_000 };
const ANY_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };

function context(text: string): SummaryGenerationContext {
	return {
		model: MODEL,
		scopedModels: [],
		sessionManager: { getSessionId: () => "offline-session" },
		modelRegistry: {
			find: (provider: string, id: string) => provider === MODEL.provider && id === MODEL.id ? MODEL : undefined,
			getAll: () => [MODEL],
			getAvailable: () => [MODEL],
			getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline" }),
			streamSimple: () => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text }], usage: ANY_USAGE }) }),
		},
	} as unknown as SummaryGenerationContext;
}

describe("query rewrites", () => {
	it("returns the usage of the rewrite model call", async () => {
		expect(await rewriteSearchQuery("q", context("better q"), new AbortController().signal)).toEqual({ text: "better q", usage: ANY_USAGE });
	});

	it("attaches the usage to a failed rewrite", async () => {
		await expect(rewriteSearchQuery("q", context(""), new AbortController().signal)).rejects.toMatchObject({ usage: ANY_USAGE });
	});

	it("throws before any model call when the request exceeds the model input budget", async () => {
		const ctx = context("better q");
		const streamSimple = vi.spyOn(ctx.modelRegistry, "streamSimple");

		await expect(rewriteSearchQuery("q".repeat(100_000), ctx, new AbortController().signal)).rejects.toThrow("input budget");
		expect(streamSimple).not.toHaveBeenCalled();
	});
});
