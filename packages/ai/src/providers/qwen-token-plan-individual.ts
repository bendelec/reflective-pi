import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEFAULT_MODEL_REFRESH_MS } from "./discovery-utils.ts";
import { qwenFetchModels } from "./qwen-token-plan.discovery.ts";
import { QWEN_TOKEN_PLAN_INDIVIDUAL_MODELS } from "./qwen-token-plan-individual.models.ts";

const BASE_URL = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";

export function qwenTokenPlanIndividualProvider(): Provider<"openai-completions"> {
	const baseline = Object.values(QWEN_TOKEN_PLAN_INDIVIDUAL_MODELS);
	return createProvider({
		id: "qwen-token-plan-individual",
		name: "Qwen Token Plan Individual",
		baseUrl: BASE_URL,
		auth: { apiKey: envApiKeyAuth("Qwen Token Plan Individual API key", ["QWEN_TOKEN_PLAN_API_KEY"]) },
		models: baseline,
		authoritativeModels: true,
		modelRefreshMs: DEFAULT_MODEL_REFRESH_MS,
		fetchModels: qwenFetchModels({
			providerId: "qwen-token-plan-individual",
			baseUrl: BASE_URL,
			label: "Qwen Token Plan Individual",
			baseline,
		}),
		api: openAICompletionsApi(),
	});
}
