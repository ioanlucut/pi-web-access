export function parseConfigJson(raw: string, filename: string): unknown {
	try {
		return JSON.parse(raw);
	} catch (err) {
		const message = err instanceof Error ? err.message : "";
		const position = message.match(/at position (\d+)(?: \(line (\d+) column (\d+)\))?/i);
		const detail = position
			? ` at position ${position[1]}${position[2] ? ` (line ${position[2]} column ${position[3]})` : ""}`
			: "";
		throw new Error(`Failed to parse ${filename}: invalid JSON${detail}`);
	}
}
