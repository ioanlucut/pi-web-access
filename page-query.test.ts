import { describe, expect, it, vi } from "vitest";

await vi.hoisted(async () => {
	const { mkdtempSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	process.env.PI_CODING_AGENT_DIR = mkdtempSync(join(tmpdir(), "web-access-page-query-"));
});

import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { answerFromPage, modelInputCharBudget } from "./page-query.ts";

const MODEL = { provider: "anthropic", id: "claude-haiku-4-5", input: ["text"], contextWindow: 8_000 };
const OUTPUT_TOKENS = 2_000;
// min(floor(8000 * 0.6), 8000 - 2000 output - 4096 safety) = 1904 tokens, times 3 characters per token.
const EXPECTED_INPUT_CHARS = 5_712;
const ANY_USAGE: Usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03 } };
const ANY_PAGE = { question: "q", pageText: "text", sourceUrl: "https://example.invalid" };

type Prompt = { systemPrompt?: string; messages: Array<{ content: Array<{ text: string }> }> };

function context(text = "answer") {
	const streamSimple = vi.fn((_model: unknown, _prompt: Prompt, _options: unknown) => ({ result: async () => ({ stopReason: "stop", content: [{ type: "text", text }], usage: ANY_USAGE }) }));
	const ctx = {
		model: MODEL,
		scopedModels: [],
		sessionManager: { getSessionId: () => "offline-session" },
		modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "offline" }), streamSimple },
	} as unknown as ExtensionContext;
	return { ctx, streamSimple };
}

describe("page answers", () => {
	it("returns the usage of the answer model call", async () => {
		expect((await answerFromPage(ANY_PAGE, context().ctx)).usage).toEqual(ANY_USAGE);
	});

	it("attaches the usage to a failed answer", async () => {
		await expect(answerFromPage(ANY_PAGE, context("").ctx)).rejects.toMatchObject({ usage: ANY_USAGE });
	});

	it("leaves room for the output cap and a safety margin in the input budget", () => {
		expect(modelInputCharBudget(MODEL.contextWindow, OUTPUT_TOKENS)).toBe(EXPECTED_INPUT_CHARS);
	});

	it("keeps system prompt, question, and page within the input budget", async () => {
		const { ctx, streamSimple } = context();

		await answerFromPage({ ...ANY_PAGE, question: "q".repeat(3_000), pageText: "p".repeat(200_000) }, ctx);

		const prompt = streamSimple.mock.calls[0][1];
		expect(prompt.systemPrompt!.length + prompt.messages[0].content[0].text.length).toBeLessThanOrEqual(EXPECTED_INPUT_CHARS);
	});

	it("rejects a question that alone fills the input budget, even with a tiny page, without a model call", async () => {
		const { ctx, streamSimple } = context();

		await expect(answerFromPage({ ...ANY_PAGE, question: "q".repeat(EXPECTED_INPUT_CHARS) }, ctx)).rejects.toThrow(`${EXPECTED_INPUT_CHARS}-character input budget`);
		expect(streamSimple).not.toHaveBeenCalled();
	});

	it("rejects a question larger than the input budget without a model call", async () => {
		const { ctx, streamSimple } = context();

		await expect(answerFromPage({ ...ANY_PAGE, question: "q".repeat(200_000) }, ctx)).rejects.toThrow("input budget");
		expect(streamSimple).not.toHaveBeenCalled();
	});
});
