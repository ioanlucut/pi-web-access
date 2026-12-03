import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFile, type ChildProcess } from "node:child_process";
import { extractVideoFrame, getLocalVideoDuration } from "./video-extract.ts";

// Fixture children report readiness on stderr, then wait until the test closes their stdin.
const { children, readiness, processes, gate } = vi.hoisted(() => ({
	children: [] as ChildProcess[],
	readiness: [] as Promise<unknown>[],
	processes: { active: 0, maxActive: 0 },
	gate: { held: false },
}));
vi.mock("node:fs", () => ({ existsSync: () => false }));
vi.mock("./extract.ts", () => ({ extractHeadingTitle: () => null }));
vi.mock("./gemini-web.ts", () => ({}));
vi.mock("./gemini-api.ts", () => ({}));
vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	return {
		...actual,
		execFileSync: vi.fn(() => { throw new Error("Synchronous subprocess blocks Pi"); }),
		execFile: vi.fn((file, args, options, callback) => {
			if (args.includes("/missing.mp4")) return actual.execFile("/offline/nonexistent-ffmpeg", [], options, callback);
			const output = args.includes("/empty.mp4") ? "" : args.includes("/invalid.mp4") ? "invalid" : file === "ffprobe" ? "12.5\n" : "frame";
			const script = `process.stderr.write("ready"); process.stdin.resume(); process.stdin.on("end", () => process.stdout.write(${JSON.stringify(output)}));`;
			const child = actual.execFile(process.execPath, ["-e", script], { ...options, ...(args.includes("/timeout.mp4") ? { timeout: 5 } : {}) }, callback);
			children.push(child);
			readiness.push(new Promise(resolve => child.stderr!.once("data", resolve)));
			processes.active++;
			processes.maxActive = Math.max(processes.maxActive, processes.active);
			child.once("close", () => { processes.active--; });
			// The timeout child is never released, so only the real subprocess timeout can end it.
			if (!gate.held && !args.includes("/timeout.mp4")) child.stdin!.end();
			return child;
		}),
	};
});

/** Waits until at least `count` fixture children run, then returns how many started. */
async function waitForReadyChildren(count: number): Promise<number> {
	await vi.waitFor(() => { expect(children.length).toBeGreaterThanOrEqual(count); });
	await Promise.all(readiness);
	return children.length;
}

function releaseChildren(): void {
	gate.held = false;
	for (const child of children) child.stdin!.end();
}

beforeEach(() => {
	children.length = 0;
	readiness.length = 0;
	processes.active = 0;
	processes.maxActive = 0;
	gate.held = true;
	vi.mocked(execFile).mockClear();
});
afterEach(() => {
	for (const child of children) child.kill("SIGKILL");
});

describe("local video subprocesses", () => {
	it("keeps timers responsive while extracting a frame", async () => {
		const pending = extractVideoFrame("/video.mp4", 7);
		let completed = false;
		void pending.then(() => { completed = true; });
		expect(await waitForReadyChildren(1)).toBe(1);
		expect(completed).toBe(false);
		releaseChildren();
		expect(await pending).toEqual({ data: Buffer.from("frame").toString("base64"), mimeType: "image/jpeg" });
		expect(execFile).toHaveBeenCalledWith("ffmpeg", expect.arrayContaining(["-ss", "7", "/video.mp4"]), expect.objectContaining({ timeout: 10000, maxBuffer: 5 * 1024 * 1024 }), expect.any(Function));
	});

	it("bounds subprocess concurrency across frame and duration requests", async () => {
		const pending = Promise.all([
			...Array.from({ length: 4 }, (_, i) => extractVideoFrame("/video.mp4", i)),
			getLocalVideoDuration("/video.mp4"),
		]);
		expect(await waitForReadyChildren(2)).toBe(2);
		expect(processes.active).toBe(2);
		releaseChildren();
		expect((await pending).at(-1)).toBe(12.5);
		expect(children).toHaveLength(5);
		expect(processes.maxActive).toBe(2);
	}, 15000);

	it("preserves empty frame and invalid duration errors", async () => {
		gate.held = false;
		expect(await extractVideoFrame("/empty.mp4")).toEqual({ error: "ffmpeg failed: empty output" });
		expect(await getLocalVideoDuration("/invalid.mp4")).toEqual({ error: "ffprobe failed: invalid duration output" });
	});

	it("preserves missing binary errors and releases process slots", async () => {
		gate.held = false;
		expect(await extractVideoFrame("/missing.mp4")).toEqual({ error: "ffmpeg is not installed. Install with: brew install ffmpeg" });
		expect(await getLocalVideoDuration("/missing.mp4")).toEqual({ error: "ffprobe is not installed. Install ffmpeg which includes ffprobe" });
		expect(await getLocalVideoDuration("/video.mp4")).toBe(12.5);
	});

	it("preserves the subprocess timeout", async () => {
		expect(await extractVideoFrame("/timeout.mp4")).toEqual({ error: "ffmpeg timed out extracting frame" });
	});

	it("cancels an active duration probe", async () => {
		const controller = new AbortController();
		const pending = getLocalVideoDuration("/video.mp4", controller.signal);
		expect(await waitForReadyChildren(1)).toBe(1);
		controller.abort();
		expect(await pending).toEqual({ error: "Aborted" });
		await vi.waitFor(() => { expect(processes.active).toBe(0); });
	});

	it("does not start an already cancelled subprocess", async () => {
		const signal = AbortSignal.abort();
		expect(await extractVideoFrame("/video.mp4", 1, signal)).toEqual({ error: "Aborted" });
		expect(await getLocalVideoDuration("/video.mp4", signal)).toEqual({ error: "Aborted" });
		expect(execFile).not.toHaveBeenCalled();
	});

	it("kills active subprocesses and cancels queued work promptly", async () => {
		const controller = new AbortController();
		const pending = Promise.all(Array.from({ length: 8 }, () => extractVideoFrame("/video.mp4", 1, controller.signal)));
		expect(await waitForReadyChildren(2)).toBe(2);
		controller.abort();
		expect(await pending).toEqual(Array.from({ length: 8 }, () => ({ error: "Aborted" })));
		await vi.waitFor(() => {
			expect(children.map(child => child.signalCode !== null || child.exitCode !== null)).toEqual([true, true]);
		});
		expect(children).toHaveLength(2);
	});
});
