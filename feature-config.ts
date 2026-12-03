import { existsSync, readFileSync } from "node:fs";
import { parseConfigJson } from "./config-json.ts";
import { getWebSearchConfigPath } from "./utils.ts";

const CONFIG_PATH = getWebSearchConfigPath();

type FeatureConfig = { image?: { enabled?: unknown } };

function loadFeatureConfig(): FeatureConfig {
	if (!existsSync(CONFIG_PATH)) return {};
	const raw = parseConfigJson(readFileSync(CONFIG_PATH, "utf-8"), CONFIG_PATH);
	return raw && typeof raw === "object" ? raw as FeatureConfig : {};
}

export function isImageEnabled(): boolean {
	return loadFeatureConfig().image?.enabled !== false;
}

export function canAttachImages(): boolean {
	try {
		return isImageEnabled();
	} catch {
		return false;
	}
}
