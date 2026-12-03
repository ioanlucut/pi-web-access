import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateContent, type GitHubUrlInfo } from "./github-extract.ts";

// Records every synchronous access to the README file whose real path is `readme.path`.
const readme = vi.hoisted(() => ({ path: "", openDescriptors: new Set<number>(), bytesRead: 0, wholeFileReads: 0 }));

vi.mock("node:fs", async importOriginal => {
	const actual = await importOriginal<typeof import("node:fs")>();
	const isReadme = (file: unknown) => {
		if (typeof file === "number") return readme.openDescriptors.has(file);
		if (!readme.path || typeof file !== "string") return false;
		try {
			return actual.realpathSync(file) === readme.path;
		} catch {
			return false;
		}
	};
	return {
		...actual,
		openSync: (...args: Parameters<typeof actual.openSync>) => {
			const fd = actual.openSync(...args);
			if (isReadme(args[0])) readme.openDescriptors.add(fd);
			return fd;
		},
		closeSync: (fd: number) => {
			readme.openDescriptors.delete(fd);
			actual.closeSync(fd);
		},
		readSync: (fd: number, ...rest: unknown[]) => {
			const bytes = (actual.readSync as (fd: number, ...rest: unknown[]) => number)(fd, ...rest);
			if (readme.openDescriptors.has(fd)) readme.bytesRead += bytes;
			return bytes;
		},
		readFileSync: (file: unknown, ...rest: unknown[]) => {
			if (isReadme(file)) readme.wholeFileReads++;
			return (actual.readFileSync as (file: unknown, ...rest: unknown[]) => unknown)(file, ...rest);
		},
	};
});

const ROOT_INFO: GitHubUrlInfo = { owner: "fixture", repo: "repo", type: "root", refIsFullSha: false };
const OUTSIDE_MARKER = "LOCAL_FILE_OUTSIDE_THE_CHECKOUT";
// 8192 characters times at most 3 UTF-8 bytes per UTF-16 code unit, plus 3.
const README_PREFIX_BYTES = 300_003;

let workspace: string;
let checkout: string;

beforeEach(() => {
	workspace = mkdtempSync(join(tmpdir(), "github-extract-test-"));
	checkout = join(workspace, "checkout");
	mkdirSync(checkout);
	Object.assign(readme, { path: "", bytesRead: 0, wholeFileReads: 0 });
	readme.openDescriptors.clear();
});
afterEach(() => {
	rmSync(workspace, { recursive: true, force: true });
});

describe("repository README", () => {
	it("does not inline a README symlink that escapes the checkout", () => {
		const outside = join(workspace, "private.txt");
		writeFileSync(outside, OUTSIDE_MARKER);
		symlinkSync(outside, join(checkout, "README.md"));

		expect(generateContent(checkout, ROOT_INFO)).not.toContain(OUTSIDE_MARKER);
	});

	it("inlines a README symlink that stays inside the checkout", () => {
		mkdirSync(join(checkout, "docs"));
		writeFileSync(join(checkout, "docs", "intro.md"), "Inside the checkout");
		symlinkSync(join("docs", "intro.md"), join(checkout, "README.md"));

		expect(generateContent(checkout, ROOT_INFO)).toContain("## README.md\nInside the checkout");
	});

	it("truncates a large README without loading the whole file", () => {
		const readmePath = join(checkout, "README.md");
		writeFileSync(readmePath, "é".repeat(1_000_000));
		readme.path = realpathSync(readmePath);

		const content = generateContent(checkout, ROOT_INFO);

		expect(content).toContain(`## README.md\n${"é".repeat(100_000)}\n\n[README truncated at 100K chars. Full file: `);
		expect(readme.wholeFileReads).toBe(0);
		expect(readme.bytesRead).toBeGreaterThan(0);
		expect(readme.bytesRead).toBeLessThanOrEqual(README_PREFIX_BYTES);
	});
});
