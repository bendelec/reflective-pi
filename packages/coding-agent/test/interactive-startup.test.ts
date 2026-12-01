import { afterEach, expect, it, vi } from "vitest";
import * as crashLog from "../src/core/crash-log.ts";
import { InteractiveMode } from "../src/modes/interactive/interactive-mode.ts";
import { allowNetwork } from "./test-network-env.ts";

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	vi.unstubAllGlobals();
});

function startupContext(fetchMock: ReturnType<typeof vi.fn>) {
	const endOfStartup = new Error("startup finished");
	const context = {
		init: vi.fn(async () => {}),
		version: "0.87.1",
		options: {},
		session: {
			modelRuntime: {
				refresh: vi.fn(async () => ({ errors: new Map(), aborted: false })),
				getError: () => undefined,
			},
		},
		updateAvailableProviderCount: vi.fn(),
		checkForPackageUpdates: vi.fn(async () => []),
		checkTmuxKeyboardSetup: vi.fn(async () => undefined),
		showWarning: vi.fn(),
		showNewVersionNotification: vi.fn(),
		maybeWarnAboutAnthropicSubscriptionAuth: vi.fn(),
		getUserInput: vi.fn(async () => {
			throw endOfStartup;
		}),
	};
	vi.stubGlobal("fetch", fetchMock);
	return { context, endOfStartup };
}

it("checks the fork repository tags at startup, never upstream pi.dev", async () => {
	allowNetwork();
	vi.spyOn(crashLog, "takeUnnotifiedCrash").mockReturnValue(undefined);
	const fetchMock = vi.fn(async () => Response.json([{ name: "v0.87.1" }]));
	const { context, endOfStartup } = startupContext(fetchMock);
	const run = InteractiveMode.prototype.run as (this: typeof context) => Promise<void>;

	await expect(run.call(context)).rejects.toBe(endOfStartup);
	await vi.waitFor(() => expect(context.updateAvailableProviderCount).toHaveBeenCalledOnce());
	await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
	expect(fetchMock).toHaveBeenCalledWith(
		"https://api.github.com/repos/bendelec/reflective-pi/tags?per_page=100",
		expect.objectContaining({
			headers: expect.objectContaining({ accept: "application/vnd.github+json" }),
		}),
	);
	expect(context.session.modelRuntime.refresh).toHaveBeenCalledOnce();
	expect(context.checkForPackageUpdates).toHaveBeenCalledOnce();
	// Same version as the newest tag: no notification.
	expect(context.showNewVersionNotification).not.toHaveBeenCalled();
});

it("notifies at startup when a newer fork tag exists", async () => {
	allowNetwork();
	vi.spyOn(crashLog, "takeUnnotifiedCrash").mockReturnValue(undefined);
	const fetchMock = vi.fn(async () => Response.json([{ name: "v999.0.0" }]));
	const { context, endOfStartup } = startupContext(fetchMock);
	const run = InteractiveMode.prototype.run as (this: typeof context) => Promise<void>;

	await expect(run.call(context)).rejects.toBe(endOfStartup);
	await vi.waitFor(() =>
		expect(context.showNewVersionNotification).toHaveBeenCalledWith({
			version: "999.0.0",
			url: "https://github.com/bendelec/reflective-pi/tree/v999.0.0",
		}),
	);
});
