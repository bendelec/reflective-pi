import { openAICodexResponsesApi } from "../api/openai-codex-responses.lazy.ts";
import { lazyOAuth } from "../auth/helpers.ts";
import { loadOpenAICodexOAuth } from "../auth/oauth/load.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEFAULT_MODEL_REFRESH_MS } from "./discovery-utils.ts";
import { codexFetchModels } from "./openai-codex.discovery.ts";
import { OPENAI_CODEX_MODELS } from "./openai-codex.models.ts";

export function openaiCodexProvider(): Provider<"openai-codex-responses"> {
	const baseline = Object.values(OPENAI_CODEX_MODELS);
	return createProvider({
		id: "openai-codex",
		name: "OpenAI Codex",
		baseUrl: "https://chatgpt.com/backend-api",
		auth: {
			oauth: lazyOAuth({
				name: "OpenAI (ChatGPT Plus/Pro)",
				isSubscription: true,
				load: loadOpenAICodexOAuth,
			}),
		},
		models: baseline,
		authoritativeModels: true,
		modelRefreshMs: DEFAULT_MODEL_REFRESH_MS,
		fetchModels: codexFetchModels({ baseline }),
		api: openAICodexResponsesApi(),
	});
}
