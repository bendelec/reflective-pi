import assert from "node:assert/strict";
import { it } from "node:test";
import { AltScreenSearchIndex } from "../src/alt-screen-search.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { WindowedDocument, WindowedList } from "../src/components/windowed-document.ts";
import { getScrollbarGeometry, renderLayoutFrame } from "../src/layout.ts";
import { encodeKitty, registerKittyImageMetadata } from "../src/terminal-image.ts";
import { type Component, Container, type TuiMouseEvent } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class Rows implements Component {
	calls = 0;
	lines: string[];
	constructor(...lines: string[]) {
		this.lines = lines;
	}
	render(_width: number): string[] {
		this.calls++;
		return this.lines;
	}
	invalidate(): void {}
}

it("lays out only the visible entries and measures dirty and live entries outside the viewport", () => {
	const body = new WindowedList();
	const entries = Array.from({ length: 10_000 }, (_, i) => new Rows(`entry ${i}`));
	for (const entry of entries) body.addChild(entry);
	const [assistant, tool] = entries.slice(-2) as [Rows, Rows];
	body.setLive(tool, true);
	const view = new ScrollView(new WindowedDocument([], body), { follow: "end", scrollbar: "always" });
	const render = () => renderLayoutFrame(view, 60, 4, () => {});
	assert.equal(render().root.children.length, 4);
	assert.equal(view.scrollTop, 9996);

	view.scrollTo(200);
	// Rename in place and change the height of two offscreen entries independently.
	assistant.lines[0] = "answer";
	assistant.lines.push("answer continued");
	body.markDirty(assistant);
	tool.lines = ["tool result", "tool continued", "tool done"];
	const frame = render();
	assert.equal(view.scrollTop, 200);
	assert.equal(getScrollbarGeometry(frame.root)?.maxScrollTop, 9999);
	assert.deepEqual(
		frame.root.children.map((box) => box.component),
		entries.slice(200, 204),
	);
	assert.equal(entries[0]!.calls, 1);
	assert.equal(entries[200]!.calls, 1);
	assert.equal(assistant.calls, 2);
	assert.equal(tool.calls, 2);

	body.setLive(tool, false);
	view.scrollToEnd();
	assert.deepEqual(render().root.scrollContentLines?.slice(-4), [
		"answer continued",
		"tool result",
		"tool continued",
		"tool done",
	]);
	assistant.lines = ["answer"];
	body.markDirty(assistant);
	render();
	assert.equal(view.scrollTop, 9998);
	assert.equal(view.isFollowingEnd, true);
	assert.equal(tool.calls, 3);
});

it("reindexes structural edits, invalidation and width changes without stale search rows", () => {
	const body = new WindowedList();
	const first = new Rows("obsolete");
	const tail = new Rows("tail", "end");
	const wrapped: Component = { render: (width) => (width < 10 ? ["wrap", "ped"] : ["wrapped"]), invalidate() {} };
	const document = new WindowedDocument([new Rows("header")], body);
	const view = new ScrollView(document);
	body.addChild(first);
	body.addChild(new Rows());
	body.addChild(tail);
	const render = (width = 40) => renderLayoutFrame(view, width, 3, () => {}).root.scrollContentLines!;
	const original = render();
	const search = new AltScreenSearchIndex();
	assert.equal(search.search(original, "obsolete").matches.length, 1);
	assert.equal(search.search(render(), "obsolete").changed, false);

	body.removeChild(first);
	body.insertBefore(tail, wrapped);
	assert.deepEqual(original.slice(), ["header", "obsolete", "tail", "end"]);
	assert.deepEqual(render().slice(), ["header", "wrapped", "tail", "end"]);
	assert.equal(search.search(render(), "obsolete").matches.length, 0);
	assert.equal(tail.calls, 1);
	assert.deepEqual(render(9).slice(), ["header", "wrap", "ped", "tail", "end"]);

	tail.lines[0] = "new theme";
	view.invalidate();
	assert.equal(search.search(render(9), "new theme").matches[0]?.segments[0]?.row, 3);
	body.clear();
	body.addChild(new Rows("replacement"));
	assert.deepEqual(render().slice(), ["header", "replacement"]);
	// The same document's regular-mode render path still produces all the lines.
	const main = new Container();
	main.addChild(document);
	assert.deepEqual(main.render(40), ["header", "replacement"]);
});

it("crops a Kitty image whose anchor lies above the window", () => {
	const body = new WindowedList();
	const imageId = 38109;
	registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
	const image = new Rows(encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false }), "", "");
	body.addChild(new Rows("before"));
	body.addChild(image);
	body.addChild(new Rows("after", "end"));
	const view = new ScrollView(new WindowedDocument([], body), { follow: "end" });
	const frame = renderLayoutFrame(view, 60, 3, () => {});
	assert.equal(view.scrollTop, 3);
	assert.match(frame.lines[0]!, /y=66,h=34,r=1/);
	assert.deepEqual(frame.lines.slice(1), ["after", "end"]);
});

it("routes a click through the scrolled viewport and copies text from indexed transcript rows", async () => {
	const terminal = new VirtualTerminal(24, 4);
	const body = new WindowedList();
	const clicks: number[] = [];
	const copied: string[] = [];
	const tui = new TuiAltScreen(terminal, undefined, undefined, {
		copySelection: async (text) => {
			copied.push(text);
			return true;
		},
	});
	const first = new Rows("not onscreen");
	body.addChild(first);
	body.addChild(new Rows("skip"));
	class Expandable extends Rows {
		handleMouse(event: TuiMouseEvent) {
			if (event.type !== "click") return undefined;
			clicks.push(event.y);
			this.lines.push("expanded");
			body.markDirty(this);
			return { handled: true };
		}
	}
	body.addChild(new Expandable("click me"));
	body.addChild(new Rows("copy this", "and this", "last row", "extra row"));
	const view = new ScrollView(new WindowedDocument([], body));
	tui.setLayoutRoot(view);
	tui.start();
	try {
		await terminal.waitForRender();
		view.scrollTo(2);
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.deepEqual(clicks, [0]);
		assert.equal(terminal.getViewport()[1]?.trimEnd(), "expanded");
		assert.equal(first.calls, 1);
		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;9;4M");
		terminal.sendInput("\x1b[<0;9;4m");
		await terminal.waitForRender();
		assert.deepEqual(copied, ["copy this\nand this"]);
	} finally {
		tui.stop();
	}
});
