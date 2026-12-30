import { z } from "@oh-my-pi/omptype/zod";
import { outputTail } from "./project.ts";

export const REPORT_KEYS = [
	"status",
	"worktree",
	"project",
	"container",
	"image",
	"image_source",
	"persisted",
	"base_image",
	"note",
	"build_output_tail",
	"bootstrap",
	"bootstrap_exit_code",
	"bootstrap_output_tail",
	"preparer_report",
	"usage",
	"preparer_history",
	"preparer",
	"elapsed",
	"candidate",
	"result",
	"not_passed",
	"toolchain",
	"packages",
	"verified",
	"how_to",
	"caveats",
	"error",
] as const;

export type ReportKey = (typeof REPORT_KEYS)[number];

export type ReportValue =
	| { readonly kind: "line"; readonly value: string }
	| { readonly kind: "tail"; readonly text: string }
	| { readonly kind: "list"; readonly items: readonly string[] }
	| { readonly kind: "verbatim"; readonly text: string };

export type ReportField = { readonly key: ReportKey } & ReportValue;

export type Report = readonly ReportField[];

export interface ReportDetails {
	readonly fields: Report;
}

export class ReportFailure extends Error {
	constructor(readonly fields: Report) {
		super(formatReport(fields));
		this.name = "ReportFailure";
	}
}

export function lineValue(value: string): ReportValue {
	return { kind: "line", value };
}

export function tailValue(output: string): ReportValue {
	return { kind: "tail", text: outputTail(output) };
}

export function field(key: ReportKey, value: ReportValue): ReportField {
	return { key, ...value };
}

function fenced(key: string, text: string): string {
	const longest = Math.max(0, ...Array.from(text.matchAll(/`+/g), (match) => match[0].length));
	const fence = "`".repeat(Math.max(3, longest + 1));
	return `${key}:\n${fence}\n${text}\n${fence}`;
}

function formatField(entry: ReportField): string {
	switch (entry.kind) {
		case "line":
			return `${entry.key}: ${entry.value}`;
		case "tail":
			return fenced(entry.key, entry.text);
		case "list":
			return entry.items.length === 0 ? `${entry.key}: none` : [`${entry.key}:`, ...entry.items.map((item) => `- ${item}`)].join("\n");
		case "verbatim":
			return `${entry.key}:\n${entry.text}`;
	}
}

export function formatReport(report: Report): string {
	return report.map(formatField).join("\n");
}

const keySchema = z.enum(REPORT_KEYS);

const reportDetailsSchema = z.object({
	fields: z.array(
		z.union([
			z.object({ key: keySchema, kind: z.literal("line"), value: z.string() }),
			z.object({ key: keySchema, kind: z.literal("tail"), text: z.string() }),
			z.object({ key: keySchema, kind: z.literal("list"), items: z.array(z.string()) }),
			z.object({ key: keySchema, kind: z.literal("verbatim"), text: z.string() }),
		]),
	),
});

export function parseReportDetails(details: unknown): ReportDetails | undefined {
	const parsed = reportDetailsSchema.safeParse(details);
	return parsed.success ? parsed.data : undefined;
}
