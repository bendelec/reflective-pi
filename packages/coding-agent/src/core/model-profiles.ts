import type { Api, Model } from "@earendil-works/pi-ai";
import type { Settings } from "./settings-manager.ts";

export const MODEL_TIERS = ["high", "mid", "low"] as const;
export type ModelTier = (typeof MODEL_TIERS)[number];

export interface ModelProfile {
	high: string;
	mid: string;
	low: string;
	/** Optional settings overlay applied while this profile is active. Absent keys inherit. */
	settings?: Partial<Settings>;
}

export function isModelTier(value: unknown): value is ModelTier {
	return MODEL_TIERS.some((tier) => value === tier);
}

export function resolveProfileTier(
	profiles: Readonly<Record<string, ModelProfile>>,
	name: string,
	tier: ModelTier,
	getModel: (provider: string, modelId: string) => Model<Api> | undefined,
): Model<Api> {
	if (!isModelTier(tier)) throw new Error("Model tier must be high, mid, or low.");
	if (!Object.hasOwn(profiles, name)) {
		throw new Error(`Unknown model profile "${name}". Run /model-profile to list profiles.`);
	}

	const profile = profiles[name];
	// Settings are loaded from JSON, so check the three references before using a profile.
	for (const key of MODEL_TIERS) {
		const reference = profile?.[key];
		if (typeof reference !== "string" || !/^[^\s/]+\/\S+$/.test(reference)) {
			throw new Error(`Model profile "${name}" needs a provider/model ID for tier "${key}".`);
		}
	}

	const reference = profile[tier];
	const separator = reference.indexOf("/");
	const model = getModel(reference.slice(0, separator), reference.slice(separator + 1));
	if (!model) {
		throw new Error(`Model ${reference} for tier "${tier}" in profile "${name}" is not available.`);
	}
	return model;
}
