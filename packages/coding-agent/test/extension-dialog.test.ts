import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeEach, describe, expect, it } from "vitest";
import { VirtualTerminal } from "../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { showSpecDialog, showSpecMenu } from "../src/modes/interactive/components/extension-dialog.ts";
import { createInteractiveTui } from "../src/modes/interactive/interactive-mode.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

const ENTER = "\r";
const ESCAPE = "\x1b";
const DOWN = "\x1b[B";

function createTui(columns = 60, rows = 20) {
	const terminal = new VirtualTerminal(columns, rows);
	const tui = createInteractiveTui({ showHardwareCursor: false, logDirectory: "/tmp", terminal });
	tui.start();
	return { terminal, tui };
}

describe("extension spec dialogs", () => {
	beforeEach(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager({}));
	});

	it("renders a dialog overlay and submits field values on enter", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecDialog(tui, {
				title: "Edit profile",
				fields: [
					{ type: "text", id: "name", label: "Name", value: "qwen_temp" },
					{ type: "toggle", id: "enabled", label: "Enabled", value: true },
				],
			});
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Edit profile");
			expect(tui.hasOverlay()).toBe(true);
			terminal.sendInput(ENTER);
			await expect(promise).resolves.toEqual({ name: "qwen_temp", enabled: true });
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("resolves undefined on escape", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecDialog(tui, { title: "T", fields: [] });
			await terminal.waitForRender();
			terminal.sendInput(ESCAPE);
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("blocks submit on required-field validation and shows the error", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecDialog(tui, {
				title: "T",
				fields: [{ type: "text", id: "name", label: "Name", required: true }],
			});
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Required");
			expect(tui.hasOverlay()).toBe(true);
			terminal.sendInput("x");
			terminal.sendInput(ENTER);
			await expect(promise).resolves.toEqual({ name: "x" });
		} finally {
			tui.stop();
		}
	});

	it("validates text patterns from the spec", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecDialog(tui, {
				title: "T",
				fields: [
					{
						type: "text",
						id: "num",
						label: "Number",
						value: "abc",
						pattern: "^[0-9]+$",
						patternError: "Digits only",
					},
				],
			});
			await terminal.waitForRender();
			terminal.sendInput(ENTER);
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Digits only");
			// Cursor starts at 0 after setValue; move to end (ctrl+e) and clear the line (ctrl+u).
			terminal.sendInput("\x05");
			terminal.sendInput("\x15");
			terminal.sendInput("123");
			terminal.sendInput(ENTER);
			await expect(promise).resolves.toEqual({ num: "123" });
		} finally {
			tui.stop();
		}
	});

	it("menu resolves the chosen value", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecMenu(tui, {
				title: "Pick one",
				items: [
					{ value: "a", label: "Alpha" },
					{ value: "b", label: "Beta" },
					{ value: "c", label: "Gamma" },
				],
			});
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Pick one");
			terminal.sendInput(DOWN);
			terminal.sendInput(ENTER);
			await expect(promise).resolves.toBe("b");
		} finally {
			tui.stop();
		}
	});

	it("filterable menu narrows items by typed prefix", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecMenu(tui, {
				title: "Pick one",
				items: [
					{ value: "alpha", label: "Alpha" },
					{ value: "beta", label: "Beta" },
				],
				filterable: true,
			});
			await terminal.waitForRender();
			terminal.sendInput("b");
			await terminal.waitForRender();
			const viewport = terminal.getViewport().join("\n");
			expect(viewport).toContain("Beta");
			expect(viewport).not.toContain("Alpha");
			terminal.sendInput(ENTER);
			await expect(promise).resolves.toBe("beta");
		} finally {
			tui.stop();
		}
	});

	it("dialogs stack: cancelling the top one keeps the lower one focused", async () => {
		const { terminal, tui } = createTui();
		try {
			const lower = showSpecDialog(tui, {
				title: "Lower",
				fields: [{ type: "text", id: "v", label: "V", value: "keep" }],
			});
			await terminal.waitForRender();
			const upper = showSpecDialog(tui, { title: "Upper", fields: [] });
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toContain("Upper");
			terminal.sendInput(ESCAPE);
			await expect(upper).resolves.toBeUndefined();
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			terminal.sendInput(ENTER);
			await expect(lower).resolves.toEqual({ v: "keep" });
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("abort signal dismisses the dialog", async () => {
		const { terminal, tui } = createTui();
		try {
			const controller = new AbortController();
			const promise = showSpecDialog(tui, { title: "T", fields: [] }, { signal: controller.signal });
			await terminal.waitForRender();
			expect(tui.hasOverlay()).toBe(true);
			controller.abort();
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	});

	it("timeout dismisses the dialog with a countdown in the title", async () => {
		const { terminal, tui } = createTui();
		try {
			const promise = showSpecDialog(tui, { title: "Timed", fields: [] }, { timeout: 1200 });
			await terminal.waitForRender();
			expect(terminal.getViewport().join("\n")).toMatch(/Timed \(\d+s\)/);
			await expect(promise).resolves.toBeUndefined();
			expect(tui.hasOverlay()).toBe(false);
		} finally {
			tui.stop();
		}
	}, 10000);

	it("track set dismisses open dialogs on reset", async () => {
		const { terminal, tui } = createTui();
		try {
			const track = new Set<() => void>();
			const promise = showSpecDialog(tui, { title: "T", fields: [] }, undefined, track);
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
