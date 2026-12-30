import { expect, test } from "bun:test";
import { preparerReportFields } from "./preparer.ts";
import { field, formatReport, lineValue, parseReportDetails, tailValue } from "./report.ts";

test("an init report formats status, fields in order, fenced tails, verbatim text and the error line byte for byte", () => {
	const text = formatReport([
		field("status", lineValue("failed")),
		field("worktree", lineValue("/w")),
		field("image", lineValue("rb-project-p:abc")),
		field("build_output_tail", tailValue("step 1\n```inner```\ndone")),
		field("preparer_report", { kind: "verbatim", text: "result: success\ntoolchain: bun" }),
		field("error", lineValue("image build failed (exit 1)")),
	]);
	expect(text).toBe(
		[
			"status: failed",
			"worktree: /w",
			"image: rb-project-p:abc",
			"build_output_tail:",
			"````",
			"step 1",
			"```inner```",
			"done",
			"````",
			"preparer_report:",
			"result: success",
			"toolchain: bun",
			"error: image build failed (exit 1)",
		].join("\n"),
	);
});

test("a tail keeps only the last 80 lines of the output inside a three-backtick fence", () => {
	const output = Array.from({ length: 100 }, (_, index) => `line ${index + 1}`).join("\n");
	const text = formatReport([field("bootstrap_output_tail", tailValue(output))]);
	const lines = text.split("\n");
	expect(lines[0]).toBe("bootstrap_output_tail:");
	expect(lines[1]).toBe("```");
	expect(lines[2]).toBe("line 21");
	expect(lines.at(-2)).toBe("line 100");
	expect(lines.at(-1)).toBe("```");
	expect(lines).toHaveLength(83);
});

test("the preparer report formats its fields with a verified list, or 'verified: none' when nothing was verified", () => {
	const report = {
		result: "success" as const,
		not_passed: [],
		toolchain: "bun 1.3",
		packages: "official: git; aur -bin: none; compiled from source: none",
		bootstrap: "bun install",
		verified: ["`bun test` -> exit 0 (12 pass)", "`bun run build` -> exit 0 (ok)"],
		how_to: "build: bun run build; test: bun test; run: n/a",
		caveats: "none",
	};
	expect(formatReport(preparerReportFields(report))).toBe(
		[
			"result: success",
			"toolchain: bun 1.3",
			"packages: official: git; aur -bin: none; compiled from source: none",
			"bootstrap: bun install",
			"verified:",
			"- `bun test` -> exit 0 (12 pass)",
			"- `bun run build` -> exit 0 (ok)",
			"how_to: build: bun run build; test: bun test; run: n/a",
			"caveats: none",
		].join("\n"),
	);
	expect(formatReport(preparerReportFields({ ...report, verified: [] }))).toContain("\nverified: none\n");
	const unfinished = {
		...report,
		result: "partial" as const,
		not_passed: [{ command: "bun run e2e", exit_code: 1, reason: "needs a token" }],
	};
	expect(formatReport(preparerReportFields(unfinished))).toStartWith(
		"result: partial\nnot_passed:\n- `bun run e2e` -> exit 1 (needs a token)\ntoolchain: bun 1.3\n",
	);
});

test("report details parse back into fields and reject a free-text report", () => {
	const fields = [field("image", lineValue("x")), field("build_output_tail", tailValue("out"))];
	expect(parseReportDetails({ fields })).toEqual({ fields });
	expect(parseReportDetails({ report: "status: ready" })).toBeUndefined();
	expect(parseReportDetails({ fields: [{ key: "bogus", kind: "line", value: "x" }] })).toBeUndefined();
});
