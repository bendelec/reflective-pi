import type { Api, Model, ProviderHeaders } from "@earendil-works/pi-ai";

const OPENROUTER_HOST = "openrouter.ai";
const OPENCODE_HOST = "opencode.ai";

function matchesHost(baseUrl: string, expectedHost: string): boolean {
	try {
		return new URL(baseUrl).hostname === expectedHost;
	} catch {
		return false;
	}
}

function isOpenRouterModel(model: Model<Api>): boolean {
	return model.provider === "openrouter" || model.baseUrl.includes(OPENROUTER_HOST);
}

/**
 * OpenRouter uses these headers for its app registry and categorization, so
 * they identify this fork rather than upstream pi. Other providers get no
 * default attribution headers.
 */
function getDefaultAttributionHeaders(model: Model<Api>): Record<string, string> | undefined {
	if (isOpenRouterModel(model)) {
		return {
			"HTTP-Referer": "https://github.com/bendelec/reflective-pi",
			"X-OpenRouter-Title": "rxpi",
			"X-OpenRouter-Categories": "cli-agent",
		};
	}
	return undefined;
}

function getSessionHeaders(model: Model<Api>, sessionId: string | undefined): Record<string, string> | undefined {
	if (!sessionId) return undefined;
	if (
		model.provider !== "opencode" &&
		model.provider !== "opencode-go" &&
		!matchesHost(model.baseUrl, OPENCODE_HOST)
	) {
		return undefined;
	}
	return { "x-opencode-session": sessionId, "x-opencode-client": "pi" };
}

export function mergeProviderAttributionHeaders(
	model: Model<Api>,
	sessionId: string | undefined,
	...headerSources: Array<ProviderHeaders | undefined>
): ProviderHeaders | undefined {
	const merged: ProviderHeaders = {
		...getSessionHeaders(model, sessionId),
		...getDefaultAttributionHeaders(model),
	};

	for (const headers of headerSources) {
		if (headers) {
			Object.assign(merged, headers);
		}
	}

	return Object.keys(merged).length > 0 ? merged : undefined;
}
