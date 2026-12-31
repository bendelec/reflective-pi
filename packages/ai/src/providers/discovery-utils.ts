import type { Credential } from "../auth/types.ts";

/**
 * Conservative defaults for discovered models whose endpoint exposes little or
 * no metadata. Assumed floor for current-generation models (2026): any model
 * below this is long obsolete. User models.json overrides always win.
 */
export const DEFAULT_CONTEXT_WINDOW = 262144;
export const DEFAULT_MAX_TOKENS = 32768;

/** Default freshness window for dynamic catalogs (15 minutes). */
export const DEFAULT_MODEL_REFRESH_MS = 15 * 60 * 1000;

/** Per-request timeout for discovery fetches. */
export const DISCOVERY_TIMEOUT_MS = 10_000;

export type RecordValue = Record<string, unknown>;

export function recordObject(value: unknown): RecordValue | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as RecordValue) : undefined;
}

/** First positive safe-integer value, accepting numeric strings. */
export function positiveNumber(...values: unknown[]): number | undefined {
	for (const value of values) {
		const candidate = typeof value === "string" && value.trim() !== "" ? Number(value) : value;
		if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0) return candidate;
	}
	return undefined;
}

export function booleanValue(...values: unknown[]): boolean | undefined {
	return values.find((value): value is boolean => typeof value === "boolean");
}

/** Validate an OpenAI-style `{ data: [...] }` model list body and return the records. */
export function parseModelList(body: unknown, label: string): unknown[] {
	if (typeof body !== "object" || body === null || !("data" in body) || !Array.isArray(body.data)) {
		throw new Error(`${label} returned an invalid model list`);
	}
	return body.data;
}

/** Discovery request signal: caller cancellation plus a per-request timeout. */
export function discoverySignal(signal: AbortSignal, timeoutMs: number = DISCOVERY_TIMEOUT_MS): AbortSignal {
	return AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
}

/** Bearer token from either credential shape. */
export function credentialToken(credential: Credential | undefined): string | undefined {
	if (!credential) return undefined;
	return credential.type === "oauth" ? credential.access : credential.key;
}
