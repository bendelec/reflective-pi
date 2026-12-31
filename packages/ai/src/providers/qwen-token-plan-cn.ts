import { openAICompletionsApi } from "../api/openai-completions.lazy.ts";
import { envApiKeyAuth } from "../auth/helpers.ts";
import { createProvider, type Provider } from "../models.ts";
import { DEFAULT_MODEL_REFRESH_MS } from "./discovery-utils.ts";
import { qwenFetchModels } from "./qwen-token-plan.discovery.ts";
import { QWEN_TOKEN_PLAN_CN_MODELS } from "./qwen-token-plan-cn.models.ts";

const BASE_URL = "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1";

export function qwenTokenPlanCnProvider(): Provider<"openai-completions"> {
	const baseline = Object.values(QWEN_TOKEN_PLAN_CN_MODELS);
	return createProvider({
		id: "qwen-token-plan-cn",
		name: "Qwen Token Plan CN",
		baseUrl: BASE_URL,
		auth: { apiKey: envApiKeyAuth("Qwen Token Plan CN API key", ["QWEN_TOKEN_PLAN_CN_API_KEY"]) },
		models: baseline,
		authoritativeModels: true,
		modelRefreshMs: DEFAULT_MODEL_REFRESH_MS,
		fetchModels: qwenFetchModels({
			providerId: "qwen-token-plan-cn",
			baseUrl: BASE_URL,
			label: "Qwen Token Plan CN",
			baseline,
		}),
		api: openAICompletionsApi(),
	});
}
