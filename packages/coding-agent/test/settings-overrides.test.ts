import { setKeybindings } from "@earendil-works/pi-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import type { Settings } from "../src/core/settings-manager.ts";
import { createProfileOverridesList } from "../src/modes/interactive/components/settings-overrides.ts";
import type { SettingsConfig } from "../src/modes/interactive/components/settings-selector.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

const CONFIG = {
	autoCompact: true,
	defaultModel: "not set",
	availableDefaultModels: [],
	showImages: true,
	imageWidthCells: 60,
	autoResizeImages: true,
	blockImages: false,
	enableSkillCommands: true,
	steeringMode: "one-at-a-time",
	followUpMode: "one-at-a-time",
	transport: "auto",
	httpIdleTimeoutMs: 300000,
	cacheWarmingMode: "off",
	thinkingLevel: "off",
	availableThinkingLevels: [],
	modelThinkingLevels: {},
	currentTheme: "dark",
	terminalTheme: "dark",
	availableThemes: ["dark", "light"],
	hideThinkingBlock: false,
	mermaidRenderingMode: "streaming",
	showCacheMissNotices: false,
	collapseChangelog: false,
	doubleEscapeAction: "tree",
	treeFilterMode: "default",
	showHardwareCursor: false,
	editorPaddingX: 0,
	outputPad: 1,
	autocompleteMaxVisible: 5,
	quietStartup: false,
	defaultProjectTrust: "ask",
	clearOnShrink: false,
	showTerminalProgress: false,
	fullscreenExitOutput: "transcript",
	fullscreenScrollbar: "auto",
	fullscreenCopyOnSelect: true,
	warnings: {},
	subagentMaxParallel: 2,
	subagentTierCaps: { high: null, mid: null, low: null },
} as unknown as SettingsConfig;

function createList(overrides: Partial<Settings>, onChange = vi.fn()) {
	const list = createProfileOverridesList({ config: CONFIG, overrides, onChange, onCancel: () => {} });
	return { list, onChange };
}

describe("profile settings overrides list", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	it("shows (inherit) for unset keys and hides global-only settings", () => {
		const { list } = createList({});
		const output = stripAnsi(list.render(120).join("\n"));
		expect(output).toContain("(inherit)");
		expect(output).not.toContain("Cache warming");
		expect(output).not.toContain("Default project trust");
	});

	it("cycling from inherit writes the override and reports the change", () => {
		const draft: Partial<Settings> = {};
		const { list, onChange } = createList(draft);
		list.selectItem("hide-thinking");
		list.handleInput("\r"); // (inherit) -> true
		expect(draft.hideThinkingBlock).toBe(true);
		expect(onChange).toHaveBeenCalled();
	});

	it("prunes empty parents when returning to inherit", () => {
		const draft: Partial<Settings> = { terminal: { clearOnShrink: false } };
		const { list } = createList(draft);
		list.selectItem("clear-on-shrink");
		list.handleInput("\r"); // false -> (inherit)
		expect(draft.terminal).toBeUndefined();
	});

	it("autocompact writes compaction.enabled", () => {
		const draft: Partial<Settings> = {};
		const { list } = createList(draft);
		list.selectItem("autocompact");
		list.handleInput("\r"); // (inherit) -> true... config shows true; first cycle lands on true
		expect(draft.compaction?.enabled).toBeDefined();
	});

	it("replaces the warnings submenu with an inheritable toggle", () => {
		const draft: Partial<Settings> = {};
		const { list } = createList(draft);
		list.selectItem("warnings.anthropic-extra-usage");
		list.handleInput("\r"); // (inherit) -> true
		expect(draft.warnings?.anthropicExtraUsage).toBe(true);
		list.handleInput("\r"); // true -> false
		expect(draft.warnings?.anthropicExtraUsage).toBe(false);
		list.handleInput("\r"); // false -> (inherit)
		expect(draft.warnings).toBeUndefined();
	});

	it("theme submenu offers inherit", () => {
		const { list } = createList({});
		list.selectItem("theme");
		list.handleInput("\r");
		const output = stripAnsi(list.render(120).join("\n"));
		expect(output).toContain("(inherit)");
	});
});
