import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	checkForNewRxpiVersion,
	comparePackageVersions,
	formatVersionCheckError,
	getLatestRxpiRelease,
	isNewerPackageVersion,
	RXPI_REPO_URL,
} from "../src/utils/version-check.ts";
import { allowNetwork } from "./test-network-env.ts";

const TAGS_URL = "https://api.github.com/repos/bendelec/reflective-pi/tags?per_page=100";

function tagsResponse(names: string[]): Response {
	return Response.json(names.map((name) => ({ name, commit: { sha: "0".repeat(40) } })));
}

beforeEach(() => {
	allowNetwork();
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
});

describe("version checks", () => {
	it("compares package versions", () => {
		expect(comparePackageVersions("0.70.6", "0.70.5")).toBeGreaterThan(0);
		expect(comparePackageVersions("0.70.5", "0.70.5")).toBe(0);
		expect(comparePackageVersions("0.70.4", "0.70.5")).toBeLessThan(0);
		expect(comparePackageVersions("5.0.0-beta.20", "5.0.0-beta.9")).toBeGreaterThan(0);
		expect(isNewerPackageVersion("0.70.5", "0.70.5")).toBe(false);
		expect(isNewerPackageVersion("0.70.6", "0.70.5")).toBe(true);
	});

	it("reads the highest semver tag from the fork repository", async () => {
		const fetchMock = vi.fn(async () => tagsResponse(["v0.87.1", "v0.88.0", "v0.9.0", "nightly", "v2.x"]));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestRxpiRelease("0.87.1")).resolves.toEqual({
			version: "0.88.0",
			url: `${RXPI_REPO_URL}/tree/v0.88.0`,
		});
		expect(fetchMock).toHaveBeenCalledWith(
			TAGS_URL,
			expect.objectContaining({
				headers: expect.objectContaining({
					"User-Agent": expect.stringMatching(/^rxpi\/0\.87\.1 /),
					accept: "application/vnd.github+json",
				}),
			}),
		);
	});

	it("retries a transient version request when explicitly requested", async () => {
		const fetchMock = vi
			.fn()
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockRejectedValueOnce(new Error("fetch failed"))
			.mockResolvedValueOnce(tagsResponse(["v1.2.4"]));
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestRxpiRelease("1.2.3", { retry: true })).resolves.toEqual({
			version: "1.2.4",
			url: `${RXPI_REPO_URL}/tree/v1.2.4`,
		});
		expect(fetchMock).toHaveBeenCalledTimes(3);
	});

	it("formats nested network error details", () => {
		const error = new Error("fetch failed", {
			cause: new AggregateError([
				Object.assign(new Error("connect timeout"), { code: "ETIMEDOUT" }),
				Object.assign(new Error("network unreachable"), { code: "ENETUNREACH" }),
			]),
		});

		expect(formatVersionCheckError(error)).toBe("fetch failed (ETIMEDOUT, ENETUNREACH)");
	});

	it("returns undefined when the response has no usable tags", async () => {
		for (const body of [{ message: "rate limited" }, [], [{ name: "nightly" }], [{ commit: {} }]]) {
			const fetchMock = vi.fn(async () => Response.json(body));
			vi.stubGlobal("fetch", fetchMock);
			await expect(getLatestRxpiRelease("1.2.3")).resolves.toBeUndefined();
		}
	});

	it("returns undefined on a non-ok response", async () => {
		const fetchMock = vi.fn(async () => new Response("no", { status: 403 }));
		vi.stubGlobal("fetch", fetchMock);
		await expect(getLatestRxpiRelease("1.2.3")).resolves.toBeUndefined();
	});

	it("does not fetch release metadata offline", async () => {
		vi.stubEnv("PI_OFFLINE", "1");
		const fetchMock = vi.fn();
		vi.stubGlobal("fetch", fetchMock);

		await expect(getLatestRxpiRelease("1.2.3", { retry: true })).resolves.toBeUndefined();
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("startup check returns only newer versions", async () => {
		const fetchMock = vi.fn(async () => tagsResponse(["v1.2.3"]));
		vi.stubGlobal("fetch", fetchMock);
		await expect(checkForNewRxpiVersion("1.2.3")).resolves.toBeUndefined();
		await expect(checkForNewRxpiVersion("1.2.2")).resolves.toEqual({
			version: "1.2.3",
			url: `${RXPI_REPO_URL}/tree/v1.2.3`,
		});
	});

	it("startup check keeps to one request and never throws", async () => {
		const fetchMock = vi.fn().mockRejectedValue(new Error("fetch failed"));
		vi.stubGlobal("fetch", fetchMock);

		await expect(checkForNewRxpiVersion("1.2.3")).resolves.toBeUndefined();
		expect(fetchMock).toHaveBeenCalledOnce();
	});
});
