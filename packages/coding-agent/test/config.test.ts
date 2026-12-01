import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, describe, expect, test } from "vitest";
import { findNodePackageDir, resolveVersion } from "../src/config.ts";

let tempDir: string | undefined;

afterEach(() => {
	if (tempDir) {
		rmSync(tempDir, { recursive: true, force: true });
		tempDir = undefined;
	}
});

describe("resolveVersion", () => {
	test("prefers the build-time binary version over the package version", () => {
		expect(resolveVersion("0.84.2", "0.0.0")).toBe("0.84.2");
		expect(resolveVersion("0.84.2", "0.84.2")).toBe("0.84.2");
	});

	test("falls back to the package version when no binary version is baked in", () => {
		expect(resolveVersion(undefined, "0.84.2")).toBe("0.84.2");
	});

	test("falls back to 0.0.0 when neither version is available", () => {
		expect(resolveVersion(undefined, undefined)).toBe("0.0.0");
	});
});

describe("findNodePackageDir", () => {
	test("skips binary metadata copied into dist", () => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-package-dir-"));
		const distDir = join(tempDir, "dist");
		const bundleDir = join(distDir, "bundle");
		mkdirSync(bundleDir, { recursive: true });
		writeFileSync(join(tempDir, "package.json"), "{}");
		writeFileSync(join(distDir, "package.json"), "{}");

		expect(findNodePackageDir(bundleDir)).toBe(tempDir);
	});
});
