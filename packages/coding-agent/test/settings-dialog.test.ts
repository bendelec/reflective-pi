import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { showSpecDialog } from "../src/modes/interactive/components/extension-dialog.ts";
import { showSettingsDialog } from "../src/modes/interactive/components/settings-dialog.ts";
import type { SettingsCallbacks, SettingsConfig } from "../src/modes/interactive/components/settings-selector.ts";
import { createInteractiveTui } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";

function createTui(columns = 100, rows = 40) {
	const terminal = new VirtualTerminal(columns, rows);
	const tui = createInteractiveTui({ showHardwareCursor: false, logDirectory: "/tmp", terminal });
	tui.start();
	return { terminal, tui };
}

function baseConfig(): SettingsConfig {
	return {
		fullscreenExitOutput: "transcript",
		fullscreenScrollbar: "auto",
		fullscreenCopyOnSelect: true,
		warnings: {},
		subagentMaxParallel: 2,
		subagentTierCaps: { high: null, mid: null, low: null },
		defaultModel: "not set",
		availableDefaultModels: [],
		availableThinkingLevels: [],
		modelThinkingLevels: {},
		currentTheme: "dark",
		terminalTheme: "dark",
		availableThemes: ["dark", "light"],
	} as unknown as SettingsConfig;
}

describe("settings overlay dialog", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({}));
	});

	it("opens as an overlay, searches, and applies value changes immediately", async () => {
		const { terminal, tui } = createTui();
		try {
			const onExitOutputChange = vi.fn();
			const callbacks = { onFullscreenExitOutputChange: onExitOutputChange } as unknown as Omit<
				SettingsCallbacks,
				"onCancel"
			>;
			const promise = showSettingsDialog(tui, baseConfig(), callbacks);
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			const viewport = terminal.getViewport().join("\n");
			expect(viewport).toContain("Settings");
			expect(viewport).toContain("Auto-compact");

			// Fuzzy search narrows to the row; Enter cycles its value.
			terminal.sendInput("Fullscreen exit output");
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			expect(onExitOutputChange).toHaveBeenCalledWith("resume-hint");

			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("opens submenus inside the dialog and returns to the list on escape", async () => {
		const { terminal, tui } = createTui();
		try {
			const onThemePreview = vi.fn();
			const callbacks = { onThemePreview } as unknown as Omit<SettingsCallbacks, "onCancel">;
			const promise = showSettingsDialog(tui, baseConfig(), callbacks);
			await terminal.waitForRender();
			terminal.sendInput("Theme");
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Automatic");

			// Escape closes the submenu (restoring the preview), not the dialog.
			terminal.sendInput(ESCAPE);
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			expect(onThemePreview).toHaveBeenCalledWith("dark");
			// Search filter "Theme" is still active: the main list shows the Theme row.
			expect(terminal.getViewport().join("\n")).toContain("Color theme for the interface");

			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("stacks with extension dialogs: escape closes the top one first", async () => {
		const { terminal, tui } = createTui();
		try {
			const callbacks = {} as unknown as Omit<SettingsCallbacks, "onCancel">;
			const settings = showSettingsDialog(tui, baseConfig(), callbacks);
			await terminal.waitForRender();
			const upper = showSpecDialog(tui, { title: "Upper", fields: [] });
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Upper");

			terminal.sendInput(ESCAPE);
			await expect(upper).resolves.toBeUndefined();
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			expect(terminal.getViewport().join("\n")).toContain("Settings");

			terminal.sendInput(ESCAPE);
			await expect(settings).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("track set dismisses the settings dialog on reset", async () => {
		const { terminal, tui } = createTui();
		try {
			const track = new Set<() => void>();
			const callbacks = {} as unknown as Omit<SettingsCallbacks, "onCancel">;
			const promise = showSettingsDialog(tui, baseConfig(), callbacks, track);
			await terminal.waitForRender();
			expect(track.size).toBe(1);
			for (const dismiss of [...track]) dismiss();
			await expect(promise).resolves.toBeUndefined();
			expect(track.size).toBe(0);
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});
});
