import { describe, expect, it } from "vitest";
import { extractRSCContent } from "./rsc-extract.ts";

const TRUNCATION_MARKER = "[RSC content truncated]";

function rscPage(chunks: Record<string, unknown>, title = ""): string {
	const flight = Object.entries(chunks).map(([id, payload]) => `${id}:${JSON.stringify(payload)}\n`).join("");
	return `<html><head><title>${title}</title></head><body><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`;
}

function doublingDag(leaf: unknown, levels: number): Record<string, unknown> {
	const chunks: Record<string, unknown> = { 0: leaf };
	for (let level = 1; level <= levels; level++) {
		const child = `$L${(level - 1).toString(16)}`;
		chunks[level.toString(16)] = [child, child];
	}
	return chunks;
}

const NORMAL_DOCS_PAGE = rscPage({
	1: ["$", "p", null, { children: ["Shared paragraph with ", ["$", "strong", null, { children: "bold" }], " text and enough words to look real."] }],
	2: ["$", "tr", null, { children: [["$", "td", null, { children: "pipe | cell" }], ["$", "td", null, { children: "$L1" }]] }],
	23: ["$", "main", null, { children: [
		["$", "h1", null, { children: "Routing Guide" }],
		["$", "nav", null, { children: "Skipped navigation" }],
		"$L1",
		["$", "$L1", null, {}],
		["$", "ul", null, { children: [["$", "li", null, { children: "First item" }], ["$", "li", null, { children: ["$", "a", null, { href: "/docs", children: "Docs link" }] }]] }],
		["$", "pre", null, { children: ["$", "code", null, { children: "const $Value = 1;" }] }],
		["$", "table", null, { children: [
			["$", "thead", null, { children: ["$", "tr", null, { children: [["$", "th", null, { children: "Name" }], ["$", "th", null, { children: "Value" }]] }] }],
			["$", "tbody", null, { children: ["$L2", "$L2"] }],
		] }],
		["$", "div", null, { role: "alert", children: "Heads up" }],
		"$undefined",
		42,
	] }],
}, "Routing Guide | Docs");

const EXPECTED_NORMAL_DOCS_CONTENT = [
	"# Routing Guide",
	"",
	"Shared paragraph with **bold** text and enough words to look real.",
	"",
	"Shared paragraph with **bold** text and enough words to look real.",
	"",
	"- First item",
	"- [Docs link](/docs)",
	"",
	"```",
	"const $Value = 1;",
	"```",
	"",
	"| Name | Value |",
	"| --- | --- |",
	"| pipe \\| cell | Shared paragraph with **bold** text and enough words to look real. |",
	"| pipe \\| cell | Shared paragraph with **bold** text and enough words to look real. |",
	"",
	"> Heads up",
	"",
	"42",
].join("\n");

describe("RSC extraction", () => {
	it("extracts a normal page with shared references unchanged", () => {
		expect(extractRSCContent(NORMAL_DOCS_PAGE)).toEqual({ title: "Routing Guide", content: EXPECTED_NORMAL_DOCS_CONTENT });
	});

	it("bounds repeated references in an acyclic graph and marks the text truncated", () => {
		const chunks = doublingDag(["x".repeat(128)], 15);
		chunks[23] = ["$Lf", "$Lf"];
		const html = rscPage(chunks);
		const result = extractRSCContent(html);
		expect(html.length).toBeLessThan(1000);
		expect(result?.content.length).toBeLessThan(2_100_000);
		expect(result?.content.endsWith(TRUNCATION_MARKER)).toBe(true);
	});

	it("bounds repeated table row references and marks the text truncated", () => {
		const chunks = doublingDag(["$", "tr", null, { children: ["$", "td", null, { children: "y".repeat(128) }] }], 15);
		chunks[23] = ["$", "table", null, { children: ["$", "tbody", null, { children: ["$Lf", "$Lf"] }] }];
		const result = extractRSCContent(rscPage(chunks));
		expect(result?.content.length).toBeLessThan(2_100_000);
		expect(result?.content.endsWith(TRUNCATION_MARKER)).toBe(true);
	});

	it("bounds visits in a shallow graph that emits no text and keeps the readable prefix", () => {
		// 2^18 empty leaves need about 2^20 visits, far above the visit limit, at depth 38 and with no emitted text.
		const prefix = "Readable prefix with enough words to pass the minimum content length that the extractor accepts for a page.";
		const chunks = doublingDag([], 18);
		chunks[23] = [["$", "p", null, { children: prefix }], "$L12"];
		const result = extractRSCContent(rscPage(chunks));
		expect(result?.content.startsWith(prefix)).toBe(true);
		expect(result?.content.endsWith(TRUNCATION_MARKER)).toBe(true);
	});

	it("stops a deep reference chain before the call stack overflows", () => {
		const chunks: Record<string, unknown> = { 24: ["z".repeat(200)] };
		for (let id = 0x25; id <= 0xffff; id++) chunks[id.toString(16)] = [`$L${(id - 1).toString(16)}`];
		chunks[23] = ["$Lffff"];
		const result = extractRSCContent(rscPage(chunks));
		expect(result?.content.endsWith(TRUNCATION_MARKER)).toBe(true);
	});
});
