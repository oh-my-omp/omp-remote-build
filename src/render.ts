import { z } from "@oh-my-pi/omptype/zod";
import type { AgentToolResult, ExtensionTheme, ToolRenderResultOptions } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx, nativeRendering, type UiKind, type UiProps } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { shellToolHooks } from "omp-actual-terminal/src/omp-presentation.ts";
import { tr } from "../omomp-shared/i18n.ts";
import { parseReportDetails, type Report, type ReportField, type ReportKey } from "./report.ts";

type ReportToolName = "remote_env_init" | "remote_env_build_image";

export type ToolName = "container_exec" | ReportToolName;

type Outcome = "running" | "success" | "error";

type KvItem = UiProps<"kv">["items"][number];

type TextValue = KvItem["v"];

const COLLAPSED_LINES = 8;

export function toolLabel(name: ToolName): string {
	switch (name) {
		case "container_exec":
			return tr("Container exec", "容器执行");
		case "remote_env_init":
			return tr("Remote env init", "远程环境初始化");
		case "remote_env_build_image":
			return tr("Remote env build image", "远程环境构建镜像");
	}
}

function element<K extends UiKind>(kind: K, attributes: JSX.IntrinsicElements[K] & Readonly<Record<string, unknown>>): JSXNode {
	return jsx(kind, attributes);
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function oneLine(text: string): string {
	return clean(text).replace(/\s+/g, " ").trim();
}

const execArgsSchema = z.object({ input: z.string().optional() });

const initArgsSchema = z.object({ rebuild: z.string().optional() });

const buildArgsSchema = z.object({ bootstrap: z.string().optional(), no_bootstrap: z.boolean().optional() });

export function execHooks() {
	return shellToolHooks({ label: () => toolLabel("container_exec"), headline: "command" }, (args) => {
		const parsed = execArgsSchema.safeParse(args);
		const input = parsed.success ? parsed.data.input?.trim() : undefined;
		return { command: input ? input : tr("# interactive shell", "# 交互式 shell") };
	});
}

function initSummary(args: unknown): readonly string[] {
	const parsed = initArgsSchema.safeParse(args);
	return parsed.success && parsed.data.rebuild !== undefined ? [tr(`rebuild ${parsed.data.rebuild}`, `重建 ${parsed.data.rebuild}`)] : [];
}

function buildSummary(args: unknown): readonly string[] {
	const parsed = buildArgsSchema.safeParse(args);
	if (!parsed.success) return [];
	if (parsed.data.bootstrap !== undefined) return [parsed.data.bootstrap];
	return parsed.data.no_bootstrap === true ? [tr("no bootstrap", "无 bootstrap")] : [];
}

function argsSummary(name: ReportToolName, args: unknown): string {
	const parts = (() => {
		switch (name) {
			case "remote_env_init":
				return initSummary(args);
			case "remote_env_build_image":
				return buildSummary(args);
		}
	})();
	return parts
		.map(oneLine)
		.filter((part) => part.length > 0)
		.join(" · ");
}

function glyph(outcome: Outcome, theme: ExtensionTheme): JSXNode {
	switch (outcome) {
		case "running":
			return element("spinner", {});
		case "success":
			return element("text", { spans: [{ t: theme.symbols.symbol("status.success"), s: "success" }] });
		case "error":
			return element("text", { spans: [{ t: theme.symbols.symbol("status.error"), s: "error" }] });
	}
}

function headRow(name: ReportToolName, args: unknown, outcome: Outcome, theme: ExtensionTheme): JSXNode {
	const children: JSXNode[] = [
		glyph(outcome, theme),
		element("text", { spans: [{ t: toolLabel(name), s: "toolTitle strong" }], wrap: "none" }),
	];
	const summary = argsSummary(name, args);
	if (summary.length > 0) children.push(element("text", { spans: [{ t: summary, s: "muted" }], wrap: "none", truncate: "end" }));
	return element("row", { gap: "xs", children });
}

function fieldLabel(key: ReportKey): string {
	switch (key) {
		case "status":
			return tr("status", "状态");
		case "worktree":
			return tr("worktree", "工作树");
		case "project":
			return tr("project", "项目");
		case "container":
			return tr("container", "容器");
		case "image":
			return tr("image", "镜像");
		case "image_source":
			return tr("image source", "镜像来源");
		case "persisted":
			return tr("persisted", "已保存");
		case "base_image":
			return tr("base image", "基础镜像");
		case "note":
			return tr("note", "注意");
		case "build_output_tail":
			return tr("build output", "构建输出");
		case "bootstrap":
			return tr("bootstrap", "bootstrap");
		case "bootstrap_exit_code":
			return tr("bootstrap exit code", "bootstrap 退出码");
		case "bootstrap_output_tail":
			return tr("bootstrap output", "bootstrap 输出");
		case "preparer_report":
			return tr("preparer report", "准备器报告");
		case "usage":
			return tr("usage", "用法");
		case "preparer_history":
			return tr("preparer history", "准备器过程");
		case "preparer":
			return tr("preparer", "准备器");
		case "elapsed":
			return tr("elapsed", "已用时间");
		case "candidate":
			return tr("candidate", "候选");
		case "result":
			return tr("result", "结果");
		case "not_passed":
			return tr("not passed", "未通过");
		case "toolchain":
			return tr("toolchain", "工具链");
		case "packages":
			return tr("packages", "软件包");
		case "verified":
			return tr("verified", "已验证");
		case "how_to":
			return tr("how to", "用法");
		case "caveats":
			return tr("caveats", "注意事项");
		case "error":
			return tr("error", "错误");
	}
}

function lineText(key: ReportKey, value: string): TextValue {
	if (key === "error") return [{ t: clean(value), s: "error" }];
	if (key === "status" && value === "ready") return [{ t: tr("ready", "就绪"), s: "success" }];
	if (key === "status" && value === "failed") return [{ t: tr("failed", "失败"), s: "error" }];
	return clean(value);
}

function blockLabel(key: ReportKey): JSXNode {
	return element("text", { spans: [{ t: fieldLabel(key), s: "muted" }] });
}

function block(entry: Exclude<ReportField, { readonly kind: "line" }>, options: ToolRenderResultOptions): readonly JSXNode[] {
	const preview = options.expanded ? undefined : { lines: COLLAPSED_LINES };
	switch (entry.kind) {
		case "tail":
		case "verbatim":
			return [blockLabel(entry.key), element("code", { text: clean(entry.text), preview })];
		case "list":
			return [
				blockLabel(entry.key),
				element("list", {
					children: entry.items.map((item) => element("item", { label: oneLine(item) })),
				}),
			];
	}
}

function reportBody(report: Report, options: ToolRenderResultOptions): JSXNode {
	const items: KvItem[] = [];
	const blocks: JSXNode[] = [];
	for (const entry of report) {
		if (entry.kind === "line") items.push({ k: fieldLabel(entry.key), v: lineText(entry.key, entry.value) });
		else blocks.push(...block(entry, options));
	}
	const children: JSXNode[] = items.length > 0 ? [element("kv", { items }), ...blocks] : blocks;
	return element("col", { gap: "xs", children });
}

function contentText(result: AgentToolResult<unknown>): string {
	return clean(
		result.content
			.map((part) => (part.type === "text" ? part.text : ""))
			.join("\n")
			.trim(),
	);
}

function resultOutcome(result: AgentToolResult<unknown>, options: ToolRenderResultOptions): Outcome {
	if (options.isPartial) return "running";
	return result.isError === true ? "error" : "success";
}

type BodyOf = (details: unknown, options: ToolRenderResultOptions) => JSXNode | undefined;

interface RenderHooks {
	readonly mergeCallAndResult: true;
	renderCall(args: unknown, options: ToolRenderResultOptions, theme: ExtensionTheme): JSXNode | undefined;
	renderResult(
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: ExtensionTheme,
		args?: unknown,
	): JSXNode | undefined;
}

function hooks(name: ReportToolName, bodyOf: BodyOf): RenderHooks {
	return {
		mergeCallAndResult: true,
		renderCall(args, _options, theme) {
			if (nativeRendering()) return undefined;
			return headRow(name, args, "running", theme);
		},
		renderResult(result, options, theme, args) {
			const body = bodyOf(result.details, options);
			if (nativeRendering()) return body;
			const head = headRow(name, args, resultOutcome(result, options), theme);
			if (body !== undefined) return element("col", { gap: "xs", children: [head, body] });
			const text = contentText(result);
			if (text.length === 0) return head;
			return element("col", {
				gap: "xs",
				children: [head, element("text", { spans: [{ t: text, s: result.isError === true ? "error" : undefined }], wrap: "word" })],
			});
		},
	};
}

export function reportHooks(name: ReportToolName): RenderHooks {
	return hooks(name, (details, options) => {
		const parsed = parseReportDetails(details);
		return parsed === undefined ? undefined : reportBody(parsed.fields, options);
	});
}
