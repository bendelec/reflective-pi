import { compare, valid } from "semver";
import { fetchWithRetry } from "./management-http.ts";
import { getPiUserAgent } from "./pi-user-agent.ts";

/**
 * rxpi is published by pushing git tags to the fork repository; there is no
 * npm release or upstream release service. The highest semver tag is the
 * latest release.
 */
export const RXPI_REPO_URL = "https://github.com/bendelec/reflective-pi";
const LATEST_VERSION_URL = "https://api.github.com/repos/bendelec/reflective-pi/tags?per_page=100";
const DEFAULT_VERSION_CHECK_TIMEOUT_MS = 10000;

export interface LatestRxpiRelease {
	version: string;
	url: string;
}

/** Include useful errno details hidden behind Node's generic "fetch failed" error. */
export function formatVersionCheckError(error: unknown): string {
	const rootMessage = error instanceof Error && error.message ? error.message : String(error);
	const cause = error instanceof Error ? error.cause : undefined;
	const causes = cause instanceof AggregateError ? cause.errors : cause === undefined ? [] : [cause];
	const codes = causes
		.map((value) =>
			typeof value === "object" && value !== null && "code" in value && typeof value.code === "string"
				? value.code
				: undefined,
		)
		.filter((code): code is string => code !== undefined);

	if (codes.length > 0) return `${rootMessage} (${[...new Set(codes)].join(", ")})`;
	const causeMessage = causes.find(
		(value): value is Error => value instanceof Error && Boolean(value.message),
	)?.message;
	return causeMessage ? `${rootMessage} (cause: ${causeMessage})` : rootMessage;
}

export function comparePackageVersions(leftVersion: string, rightVersion: string): number | undefined {
	const left = valid(leftVersion.trim());
	const right = valid(rightVersion.trim());
	if (!left || !right) {
		return undefined;
	}
	return compare(left, right);
}

export function isNewerPackageVersion(candidateVersion: string, currentVersion: string): boolean {
	const comparison = comparePackageVersions(candidateVersion, currentVersion);
	if (comparison !== undefined) {
		return comparison > 0;
	}
	return candidateVersion.trim() !== currentVersion.trim();
}

/** Fetch the fork's tags and return the highest semver version, or undefined if unavailable. */
export async function getLatestRxpiRelease(
	currentVersion: string,
	options: { timeoutMs?: number; retry?: boolean } = {},
): Promise<LatestRxpiRelease | undefined> {
	if (process.env.PI_OFFLINE) return undefined;

	const response = await fetchWithRetry(
		LATEST_VERSION_URL,
		{
			headers: {
				"User-Agent": getPiUserAgent(currentVersion),
				accept: "application/vnd.github+json",
			},
		},
		{
			maxRetries: options.retry ? 2 : 0,
			timeoutMs: options.timeoutMs ?? DEFAULT_VERSION_CHECK_TIMEOUT_MS,
		},
	);
	if (!response.ok) return undefined;

	const data: unknown = await response.json();
	if (!Array.isArray(data)) return undefined;
	let latest: string | undefined;
	for (const tag of data as { name?: unknown }[]) {
		const name = typeof tag.name === "string" ? tag.name : undefined;
		if (!name?.startsWith("v")) continue;
		const version = name.slice(1);
		if (!valid(version)) continue;
		if (latest === undefined || compare(version, latest) > 0) {
			latest = version;
		}
	}
	if (latest === undefined) return undefined;
	return { version: latest, url: `${RXPI_REPO_URL}/tree/v${latest}` };
}

/** Startup check: one attempt, never throws, returns a release only when it is newer. */
export async function checkForNewRxpiVersion(currentVersion: string): Promise<LatestRxpiRelease | undefined> {
	try {
		const latestRelease = await getLatestRxpiRelease(currentVersion);
		if (latestRelease && isNewerPackageVersion(latestRelease.version, currentVersion)) {
			return latestRelease;
		}
		return undefined;
	} catch {
		return undefined;
	}
}
