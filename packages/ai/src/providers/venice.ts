import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEFAULT_MODEL_REFRESH_MS } from "./discovery-utils.ts";
import { VENICE_BASE_URL, veniceFetchModels } from "./venice.discovery.ts";

/** Venice provider: purely dynamic catalog from the authenticated /models endpoint. */
export function veniceProvider(): Provider<"openai-completions"> {
	return createProvider({
		id: "venice",
		name: "Venice",
		baseUrl: VENICE_BASE_URL,
		auth: { apiKey: envApiKeyAuth("Venice API key", ["VENICE_API_KEY"]) },
		models: [],
		authoritativeModels: true,
		modelRefreshMs: DEFAULT_MODEL_REFRESH_MS,
		fetchModels: veniceFetchModels(),
		api: openAICompletionsApi(),
	});
}
