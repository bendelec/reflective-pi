import type { RefreshModelsContext } from "../models.ts";
import type { Api, Model, ThinkingLevelMap } from "../types.ts";
import { getPiUserAgent } from "../utils/pi-user-agent.ts";
import {
	credentialToken,
	DEFAULT_CONTEXT_WINDOW,
	DEFAULT_MAX_TOKENS,
	discoverySignal,
	positiveNumber,
	type RecordValue,
	recordObject,
} from "./discovery-utils.ts";

const BASE_URL = "https://chatgpt.com/backend-api";
const VERSION_URL = "https://registry.npmjs.org/@openai/codex/latest";
export const FALLBACK_CLIENT_VERSION = "0.170.0";

type Effort = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
const efforts: readonly Effort[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function usableName(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value : undefined;
}

function hidden(record: RecordValue): boolean {
	const visibility = record.visibility;
	return (
		visibility === "hide" ||
		visibility === "none" ||
		(Array.isArray(visibility) && visibility.some((value) => value === "hide" || value === "none"))
	);
}

function modalities(value: unknown): ("text" | "image")[] | undefined {
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string")) return undefined;
	return [...new Set(value.filter((entry): entry is "text" | "image" => entry === "text" || entry === "image"))];
}

function reasoningEfforts(record: RecordValue): string[] | undefined {
	if (!("supported_reasoning_levels" in record)) return undefined;
	const value = record.supported_reasoning_levels;
	if (!Array.isArray(value)) return undefined;
	const values: string[] = [];
	for (const entry of value) {
		const effort = typeof entry === "string" ? entry : usableName(recordObject(entry)?.effort);
		if (effort && !values.includes(effort)) values.push(effort);
	}
	return values;
}

function effortMap(advertised: readonly string[]): ThinkingLevelMap {
	const map: ThinkingLevelMap = {
		off: null,
		minimal: null,
		low: null,
		medium: null,
		high: null,
		xhigh: null,
		max: null,
	};
	if (advertised.includes("none")) map.off = "none";
	for (const effort of efforts) {
		if (effort !== "off" && advertised.includes(effort)) map[effort] = effort;
	}
	return map;
}

/** Resolve the account-scoped Codex catalog; hidden/unusable records are dropped. */
export function resolveCodexModels(
	records: readonly unknown[],
	baseline: readonly Model<Api>[],
	providerId: string,
): {
	models: Model<"openai-codex-responses">[];
	unsupportedEfforts: Map<string, string[]>;
	usedDefaultOutput: string[];
} {
	const baselineById = new Map(
		baseline.filter((model) => model.provider === providerId).map((model) => [model.id, model]),
	);
	const models: Model<"openai-codex-responses">[] = [];
	const unsupportedEfforts = new Map<string, string[]>();
	const usedDefaultOutput: string[] = [];
	const seen = new Set<string>();

	for (const value of records) {
		const record = recordObject(value);
		const id = usableName(record?.slug);
		if (!record || !id || seen.has(id) || hidden(record)) continue;
		seen.add(id);

		const base = baselineById.get(id);
		const nativeContext = positiveNumber(record.context_window, record.max_context_window);
		const contextWindow = nativeContext ?? positiveNumber(base?.contextWindow) ?? DEFAULT_CONTEXT_WINDOW;
		const nativeOutput = positiveNumber(record.max_output_tokens, record.max_completion_tokens);
		const baselineOutput = positiveNumber(base?.maxTokens);
		const maxTokens = Math.min(nativeOutput ?? baselineOutput ?? DEFAULT_MAX_TOKENS, contextWindow);

		const nativeInput = modalities(record.input_modalities);
		if (nativeInput && !nativeInput.includes("text")) continue;
		if (nativeOutput === undefined && baselineOutput === undefined) usedDefaultOutput.push(id);
		const input: ("text" | "image")[] = nativeInput ?? base?.input ?? ["text"];
		const nativeEfforts = reasoningEfforts(record);
		if (nativeEfforts && nativeEfforts.length > 0) {
			const unrecognized = nativeEfforts.filter(
				(effort) => effort !== "none" && (effort === "off" || !efforts.includes(effort as Effort)),
			);
			if (unrecognized.length > 0) unsupportedEfforts.set(id, unrecognized);
		}

		const candidate: Model<"openai-codex-responses"> = {
			id,
			name: usableName(record.display_name) ?? base?.name ?? id,
			api: "openai-codex-responses",
			provider: providerId,
			baseUrl: BASE_URL,
			reasoning: nativeEfforts
				? nativeEfforts.some(
						(effort) => effort !== "none" && effort !== "off" && efforts.includes(effort as Effort),
					)
				: (base?.reasoning ?? false),
			input: [...input],
			cost: base?.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow,
			maxTokens,
		};
		if (nativeEfforts) candidate.thinkingLevelMap = effortMap(nativeEfforts);
		else if (base?.thinkingLevelMap) candidate.thinkingLevelMap = base.thinkingLevelMap;
		if (base?.headers) candidate.headers = base.headers;
		if (base?.compat) candidate.compat = base.compat;
		if (base?.inputLimits) candidate.inputLimits = base.inputLimits;
		if (base?.promptCache) candidate.promptCache = base.promptCache;
		models.push(candidate);
	}
	return { models, unsupportedEfforts, usedDefaultOutput };
}

/** Extract the ChatGPT account routing claim from the OAuth JWT (backend validates the token). */
function accountIdFromToken(token: string): string | undefined {
	try {
		const part = token.split(".")[1] ?? "";
		const base64 = part
			.replace(/-/g, "+")
			.replace(/_/g, "/")
			.padEnd(Math.ceil(part.length / 4) * 4, "=");
		const payload: unknown = JSON.parse(atob(base64));
		const claim = recordObject(payload)?.["https://api.openai.com/auth"];
		const accountId = recordObject(claim)?.chatgpt_account_id;
		return typeof accountId === "string" && accountId.trim() ? accountId : undefined;
	} catch {
		return undefined;
	}
}

export interface CodexDiscoveryOptions {
	baseline: readonly Model<Api>[];
	fetch?: typeof globalThis.fetch;
	clientVersion?: string;
}

/**
 * fetchModels for OpenAI Codex. Consumes only catalog metadata from the
 * account-scoped endpoint, never its instructions. The client_version query
 * negotiates catalog schema/visibility, not rxpi feature claims.
 */
export function codexFetchModels(options: CodexDiscoveryOptions) {
	const fetcher = options.fetch ?? globalThis.fetch;
	let clientVersion = options.clientVersion ?? FALLBACK_CLIENT_VERSION;
	return async (context: RefreshModelsContext): Promise<readonly Model<"openai-codex-responses">[]> => {
		const credential = context.credential;
		const token = credentialToken(credential);
		if (!token) throw new Error("Codex discovery needs an OAuth token; use /login openai-codex.");
		const accountId =
			(credential?.type === "oauth" && typeof credential.accountId === "string"
				? credential.accountId
				: undefined) ?? accountIdFromToken(token);
		if (!accountId?.trim()) throw new Error("Codex discovery needs a valid OAuth account; use /login openai-codex.");

		let version = clientVersion;
		if (!options.clientVersion) {
			try {
				// Public package metadata ONLY. Never install/execute it or forward OAuth headers.
				const response = await fetcher(VERSION_URL, { signal: discoverySignal(context.signal) });
				if (!response.ok) throw new Error(`HTTP ${response.status}`);
				const body: unknown = await response.json();
				const reported = recordObject(body)?.version;
				if (typeof reported !== "string" || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(reported)) {
					throw new Error("invalid version metadata");
				}
				version = reported;
			} catch (error) {
				if (context.signal.aborted) throw error;
				// Version lookup unavailable; keep the last known/fallback version.
			}
		}
		const url = new URL(`${BASE_URL}/codex/models`);
		url.searchParams.set("client_version", version);
		const response = await fetcher(url, {
			method: "GET",
			redirect: "error",
			headers: {
				Authorization: `Bearer ${token}`,
				"chatgpt-account-id": accountId,
				originator: "pi",
				"User-Agent": getPiUserAgent(),
				Accept: "application/json",
			},
			signal: discoverySignal(context.signal),
		});
		if (!response.ok) throw new Error(`Codex model discovery: HTTP ${response.status}`);
		const body: unknown = await response.json();
		const records = recordObject(body)?.models;
		if (!Array.isArray(records)) {
			throw new Error("Codex discovery returned an invalid catalog; retaining known models.");
		}
		const resolved = resolveCodexModels(records, options.baseline, "openai-codex");
		if (!resolved.models.length) {
			throw new Error(
				"Codex discovery returned no usable models (possibly client-version gating); retaining known models.",
			);
		}
		clientVersion = version;
		return resolved.models;
	};
}
