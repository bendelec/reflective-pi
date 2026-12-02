import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SessionManager } from "../../src/core/session-manager.ts";
import { SettingsManager } from "../../src/core/settings-manager.ts";
import { assistantMsg, userMsg } from "../utilities.ts";
import { createHarness, type Harness } from "./harness.ts";

const profile = { high: "faux/large", mid: "faux/work", low: "faux/lab/small" };
const profiles = { Coding: profile, Alternate: { ...profile, mid: profile.low } };
const models = [{ id: "manual" }, { id: "large" }, { id: "work" }, { id: "lab/small" }];

let harness: Harness | undefined;
afterEach(() => {
	harness?.cleanup();
	harness = undefined;
});

describe("model profiles", () => {
	it("activates mid and exposes the current profile to extensions independently of manual model changes", async () => {
		const selected: string[] = [];
		harness = await createHarness({
			models,
			settings: { modelProfiles: profiles },
			extensionFactories: [
				(pi) => {
					pi.on("model_select", (event, ctx) => {
						selected.push(`${event.model.id}:${ctx.resolveModelTier("mid").id}`);
					});
				},
			],
		});
		const { session, settingsManager } = harness;
		expect(session.getModelProfileNames()).toEqual(["Alternate", "Coding"]);
		await expect(session.setModelTier("low")).rejects.toThrow("No active model profile");
		expect((await session.setModelProfile("Coding")).id).toBe("work");
		expect(session.model?.id).toBe("work");
		expect(session.activeModelProfile).toBe("Coding");
		expect(session.resolveModelTier("high").id).toBe("large");
		expect((await session.setModelTier("low")).id).toBe("lab/small");
		await session.setModel(harness.getModel("manual")!);
		expect(session.model?.id).toBe("manual");
		expect(session.activeModelProfile).toBe("Coding");
		expect(settingsManager.getDefaultModel()).toBeUndefined();
		expect((await session.setModelProfile("Alternate")).id).toBe("lab/small");
		expect(selected).toEqual(["work:work", "lab/small:work", "manual:work", "lab/small:lab/small"]);
	});

	it("keeps the selected tier when switching profiles, but resets to mid after an explicit model choice", async () => {
		harness = await createHarness({ models, settings: { modelProfiles: profiles } });
		const { session } = harness;
		await session.setModelProfile("Coding");
		expect(session.activeModelTier).toBe("mid");
		await session.setModelTier("low");
		expect((await session.setModelProfile("Alternate")).id).toBe("lab/small");
		expect(session.activeModelTier).toBe("low");
		await session.setModelTier("high");
		expect((await session.setModelProfile("Coding")).id).toBe("large");
		expect(session.activeModelTier).toBe("high");
		await session.setModel(harness.getModel("manual")!);
		expect(session.activeModelTier).toBeUndefined();
		expect((await session.setModelProfile("Alternate")).id).toBe("lab/small");
		expect(session.activeModelTier).toBe("mid");
	});

	it("reports invalid or unavailable profiles without changing the existing main model or profile", async () => {
		harness = await createHarness({
			models,
			settings: {
				modelProfiles: {
					...profiles,
					Broken: { ...profile, high: "large" },
					Missing: { ...profile, mid: "faux/not-there" },
				},
			},
		});
		const { session } = harness;
		await session.setModelProfile("Coding");
		await expect(session.setModelProfile("toString")).rejects.toThrow("Unknown model profile");
		await expect(session.setModelProfile("Broken")).rejects.toThrow('provider/model ID for tier "high"');
		await expect(session.setModelProfile("Missing")).rejects.toThrow("faux/not-there");
		const auth = vi.spyOn(session.modelRuntime, "checkAuth").mockResolvedValue(undefined);
		try {
			await expect(session.setModelProfile("Alternate")).rejects.toThrow("No API key for faux/lab/small");
		} finally {
			auth.mockRestore();
		}
		expect(session.activeModelProfile).toBe("Coding");
		expect(session.model?.id).toBe("work");
	});

	it("loads profile definitions from user settings and ignores trusted project definitions", async () => {
		harness = await createHarness();
		const cwd = harness.tempDir;
		const agentDir = join(cwd, "agent");
		const projectDir = join(cwd, ".pi");
		mkdirSync(agentDir);
		mkdirSync(projectDir);
		const userSettings = join(agentDir, "settings.json");
		writeFileSync(userSettings, JSON.stringify({ modelProfiles: { Coding: profile } }));
		writeFileSync(join(projectDir, "settings.json"), JSON.stringify({ modelProfiles: profiles }));
		const settings = SettingsManager.create(cwd, agentDir, { projectTrusted: true });
		expect(settings.getModelProfiles()).toEqual({ Coding: profile });
		writeFileSync(userSettings, JSON.stringify({ modelProfiles: profiles }));
		await settings.reload();
		expect(settings.getModelProfiles()).toEqual(profiles);
	});

	it("keeps the active profile in the saved session across manual model changes and branches", async () => {
		harness = await createHarness();
		const { tempDir } = harness;
		const manager = SessionManager.create(tempDir, tempDir);
		const root = manager.appendMessage(userMsg("hello"));
		manager.appendMessage(assistantMsg("hi"));
		manager.appendModelChange("faux", "work", "Coding");
		manager.branch(root);
		manager.appendModelChange("faux", "manual");
		const path = manager.getSessionFile()!;
		const reopened = SessionManager.open(path);
		expect(reopened.getActiveModelProfile()).toBe("Coding");
		expect(reopened.buildSessionContext().model).toEqual({ provider: "faux", modelId: "manual" });
		expect(SessionManager.create(tempDir, tempDir).getActiveModelProfile()).toBeUndefined();
	});
});
