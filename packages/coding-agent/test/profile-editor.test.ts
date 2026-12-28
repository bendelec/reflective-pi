import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { ModelProfile } from "../src/core/model-profiles.ts";
import { type ProfileEditorDeps, showProfileEditor } from "../src/modes/interactive/components/profile-editor.ts";
import { createInteractiveTui } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";

function createTui(columns = 100, rows = 40) {
	const terminal = new VirtualTerminal(columns, rows);
	const tui = createInteractiveTui({ showHardwareCursor: false, logDirectory: "/tmp", terminal });
	tui.start();
	return { terminal, tui };
}

const MODEL_OPTIONS = [
	{ value: "p/alpha", label: "p/alpha" },
	{ value: "p/beta", label: "p/beta" },
];

function createDeps(initial: Record<string, ModelProfile>, active?: string) {
	let profiles = { ...initial };
	let activeName = active;
	const saveProfiles = vi.fn((next: Record<string, ModelProfile>) => {
		profiles = next;
	});
	const activateProfile = vi.fn(async (name: string) => {
		activeName = name;
	});
	const showStatus = vi.fn();
	const showError = vi.fn();
	const deps: ProfileEditorDeps = {
		getProfiles: () => profiles,
		getActiveProfile: () => activeName,
		getModelOptions: () => MODEL_OPTIONS,
		saveProfiles,
		activateProfile,
		showStatus,
		showError,
	};
	return { deps, saveProfiles, activateProfile, showStatus, showError };
}

const PROFILE: ModelProfile = { high: "p/alpha", mid: "p/alpha", low: "p/beta" };

describe("profile editor", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({}));
	});

	it("lists profiles with the active marker and closes on escape", async () => {
		const { terminal, tui } = createTui();
		try {
			const { deps } = createDeps({ main: PROFILE }, "main");
			const promise = showProfileEditor(tui, deps);
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			const viewport = terminal.getViewport().join("\n");
			expect(viewport).toContain("Model profiles");
			expect(viewport).toContain("main (active)");
			expect(viewport).toContain("New profile");

			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("creates a new profile with default tier selections", async () => {
		const { terminal, tui } = createTui();
		try {
			const { deps, saveProfiles, showStatus } = createDeps({});
			const promise = showProfileEditor(tui, deps);
			await terminal.waitForRender();

			// Only "New profile…" is listed; Enter opens the edit dialog.
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("New model profile");

			// Name field is focused; Enter in a text field submits the dialog.
			terminal.sendInput("test");
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(saveProfiles).toHaveBeenCalledWith({
				test: { high: "p/alpha", mid: "p/alpha", low: "p/alpha" },
			});
			expect(showStatus).toHaveBeenCalledWith(expect.stringContaining('Profile "test" saved'));

			// The menu reopens with the new profile; escape leaves the editor.
			expect(terminal.getViewport().join("\n")).toContain("test");
			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
		} finally {
			tui.stop();
		}
	});

	it("renames the active profile and reactivates it under the new name", async () => {
		const { terminal, tui } = createTui();
		try {
			const { deps, saveProfiles, activateProfile } = createDeps({ old: PROFILE }, "old");
			const promise = showProfileEditor(tui, deps);
			await terminal.waitForRender();

			terminal.sendInput(ENTER); // select "old (active)"
			await terminal.waitForRender();
			terminal.sendInput(DOWN); // Activate -> Edit…
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain('Edit profile "old"');

			// Clear the prefilled name (ctrl+e, ctrl+u) and type the new one.
			terminal.sendInput("\x05");
			terminal.sendInput("\x15");
			terminal.sendInput("new");
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(saveProfiles).toHaveBeenCalledWith({ new: PROFILE });
			expect(activateProfile).toHaveBeenCalledWith("new");

			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
		} finally {
			tui.stop();
		}
	});

	it("deletes a profile only after confirmation", async () => {
		const { terminal, tui } = createTui();
		try {
			const { deps, saveProfiles } = createDeps({ gone: PROFILE });
			const promise = showProfileEditor(tui, deps);
			await terminal.waitForRender();

			terminal.sendInput(ENTER); // select "gone"
			await terminal.waitForRender();
			terminal.sendInput(DOWN);
			terminal.sendInput(DOWN); // Activate -> Edit… -> Delete…
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain('Delete profile "gone"?');

			// Escape cancels the confirmation; nothing is saved.
			terminal.sendInput(ESCAPE);
			await terminal.waitForRender();
			expect(saveProfiles).not.toHaveBeenCalled();

			// Re-enter the delete flow and confirm with Enter (Delete button).
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			terminal.sendInput(DOWN);
			terminal.sendInput(DOWN);
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(saveProfiles).toHaveBeenCalledWith({});

			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
		} finally {
			tui.stop();
		}
	});

	it("rejects a duplicate profile name and keeps the dialog open", async () => {
		const { terminal, tui } = createTui();
		try {
			const { deps, saveProfiles, showError } = createDeps({ taken: PROFILE });
			const promise = showProfileEditor(tui, deps);
			await terminal.waitForRender();

			// Filter to "New profile…" by typing its label prefix.
			terminal.sendInput("new");
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			await terminal.waitForRender();

			terminal.sendInput("taken");
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(showError).toHaveBeenCalledWith('Profile "taken" already exists.');
			expect(saveProfiles).not.toHaveBeenCalled();
			// The edit dialog reopened with the entered name.
			expect(terminal.getViewport().join("\n")).toContain("New model profile");

			terminal.sendInput(ESCAPE); // cancel edit
			await terminal.waitForRender();
			terminal.sendInput(ESCAPE); // leave menu
			await expect(promise).resolves.toBeUndefined();
		} finally {
			tui.stop();
		}
	});
});
