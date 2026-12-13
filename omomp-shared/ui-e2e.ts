export type UiBackend = "tui" | "tern";

export type UiSurfaceKind =
	| "thinking-renderer"
	| "message-renderer"
	| "tool-render"
	| "widget"
	| "status"
	| "custom-ui"
	| "command"
	| "tern-stylesheet";

export type UiSurfaceTarget = {
	readonly kind: UiSurfaceKind;
	readonly file: string;
	readonly name?: string;
};

export type UiSurfaceExemption = UiSurfaceTarget & {
	readonly reason: string;
	readonly backends?: readonly UiBackend[];
};

export type UiE2eModel = {
	readonly id: string;
	readonly reasoning?: boolean;
};

export type UiE2eToolCall = {
	readonly name: string;
	readonly arguments: Readonly<Record<string, unknown>>;
};

export type UiE2eTurn = {
	readonly text?: string;
	readonly thinking?: string;
	readonly calls?: readonly UiE2eToolCall[];
};

export type UiE2eRequest = {
	readonly index: number;
	readonly model: string;
	readonly stream: boolean;
	readonly messages: readonly unknown[];
	readonly tools: readonly unknown[];
	readonly toolNames: readonly string[];
	readonly body: string;
};

export type UiE2eProviderScript =
	| { readonly kind: "by-model"; readonly turns: Readonly<Record<string, readonly UiE2eTurn[]>> }
	| { readonly kind: "dynamic"; readonly reply: (request: UiE2eRequest) => UiE2eTurn | undefined };

export type UiE2eStep =
	| { readonly kind: "expect-text"; readonly text: string; readonly timeoutMs?: number }
	| { readonly kind: "type"; readonly text: string }
	| { readonly kind: "key"; readonly combo: string }
	| { readonly kind: "wait"; readonly ms: number }
	| {
			readonly kind: "resize";
			readonly cols: number;
			readonly rows: number;
			readonly widthPx?: number;
			readonly heightPx?: number;
	  }
	| { readonly kind: "tern-click"; readonly selector: string }
	| { readonly kind: "tern-appearance"; readonly theme: "dark" | "light" }
	| { readonly kind: "tern-css"; readonly name: string; readonly file: string }
	| { readonly kind: "tern-shot"; readonly name: string };

export type TuiColor =
	| { readonly kind: "default" }
	| { readonly kind: "palette"; readonly index: number }
	| { readonly kind: "rgb"; readonly r: number; readonly g: number; readonly b: number };

export type TuiCellStyle = {
	readonly fg: TuiColor;
	readonly bg: TuiColor;
	readonly bold: boolean;
	readonly dim: boolean;
	readonly italic: boolean;
	readonly underline: boolean;
	readonly inverse: boolean;
	readonly strikethrough: boolean;
};

export type TuiCell = {
	readonly col: number;
	readonly char: string;
	readonly width: 0 | 1 | 2;
	readonly style: TuiCellStyle;
};

export type TuiRow = {
	readonly index: number;
	readonly wrapped: boolean;
	readonly text: string;
	readonly indent: number;
	readonly cells: readonly TuiCell[];
};

export type TuiTextMatch = {
	readonly row: number;
	readonly col: number;
	readonly endCol: number;
	readonly indent: number;
	readonly lineText: string;
	readonly cells: readonly TuiCell[];
	readonly dominantStyle: TuiCellStyle;
	readonly prevLine: string | undefined;
	readonly nextLine: string | undefined;
};

export type TuiControlLeak = {
	readonly row: number;
	readonly col: number;
	readonly code: number;
};

export type TuiScreen = {
	readonly cols: number;
	readonly rows: number;
	readonly lines: readonly string[];
	readonly rawAnsi: string;
	rowAt(row: number): TuiRow | undefined;
	findText(needle: string): readonly TuiTextMatch[];
	hasControlLeak(): readonly TuiControlLeak[];
	dumpAnnotated(): string;
};

export type Rect = readonly [x: number, y: number, width: number, height: number];

export type TernTreeNode = {
	readonly tag: string;
	readonly className: string;
	readonly role: string | undefined;
	readonly text: string;
	readonly title: string | undefined;
	readonly rect: Rect;
	readonly focus: boolean;
};

export type TernComputedNode = {
	readonly path: string;
	readonly nth: string;
	readonly rect: Rect;
	readonly visible: boolean;
	readonly fontFamily: string;
	readonly fontSize: string;
	readonly fontWeight: string;
	readonly color: string;
	readonly backgroundColor: string;
	readonly opacity: string;
	readonly transform: string;
};

export type TernMatchedElement = {
	readonly tree: TernTreeNode;
	readonly computed: TernComputedNode;
};

export type TernScreen = {
	readonly appearance: "dark" | "light";
	tree(selector?: string): Promise<readonly TernTreeNode[]>;
	dump(selector?: string): Promise<readonly TernComputedNode[]>;
	findByText(selector: string, needle: string): Promise<TernMatchedElement | undefined>;
	click(selector: string): Promise<void>;
	key(combo: string): Promise<void>;
	type(text: string): Promise<void>;
	expectSurface(text: string, timeoutMs?: number): Promise<void>;
	shot(name: string): Promise<string>;
};

export type CommonVerifyContext = {
	readonly backend: UiBackend;
	readonly requests: readonly UiE2eRequest[];
	readonly observations: readonly unknown[];
};

export type TuiVerifyContext = CommonVerifyContext & {
	readonly backend: "tui";
	readonly screen: TuiScreen;
};

export type TernVerifyContext = CommonVerifyContext & {
	readonly backend: "tern";
	readonly screen: TernScreen;
};

/**
 * How the run's `omp` treats its session. `ephemeral` (the default) passes `--no-session`; `persist` saves the
 * session under the isolated agent directory; `resume` opens `file` with `--resume=<path>`, `file` taken relative
 * to the run's `cwd` and required to stay inside the run's temporary directory (a fixture writes it there).
 */
export type UiE2eSession =
	| { readonly kind: "ephemeral" }
	| { readonly kind: "persist" }
	| { readonly kind: "resume"; readonly file: string };

/** What a scenario fixture receives: the run's isolated directories, its backend and its loopback endpoints. */
export type UiE2eFixtureContext = {
	readonly backend: UiBackend;
	readonly cwd: string;
	readonly homeDir: string;
	readonly agentDir: string;
	readonly providerBaseUrl: string;
	readonly observeUrl: string;
	/** Host environment with the scenario `env` and the runner's isolation variables applied, for subprocesses the fixture starts. */
	readonly env: Readonly<Record<string, string>>;
};

/** What a scenario fixture adds to its run; `cleanup` runs once the run ends, before its temporary directory is removed. */
export type UiE2eFixtureRun = {
	readonly env?: Readonly<Record<string, string>>;
	readonly extraArgs?: readonly string[];
	readonly cleanup?: () => void | Promise<void>;
};

export type UiE2eScenario = {
	readonly id: string;
	readonly covers: readonly UiSurfaceTarget[];
	readonly backends?: readonly UiBackend[];
	readonly extensions?: readonly string[];
	readonly models?: readonly UiE2eModel[];
	readonly model?: string;
	readonly config?: Readonly<Record<string, unknown>>;
	readonly pluginSettings?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
	readonly extraArgs?: readonly string[];
	readonly env?: Readonly<Record<string, string>>;
	readonly session?: UiE2eSession;
	/** Runs after the runner writes `models.yml`, `config.yml` and `plugin-overrides.json`, before it starts `omp`. */
	readonly fixture?: (context: UiE2eFixtureContext) => UiE2eFixtureRun | undefined | Promise<UiE2eFixtureRun | undefined>;
	readonly cols?: number;
	readonly rows?: number;
	readonly appearance?: "dark" | "light";
	readonly timeoutMs?: number;
	readonly provider: UiE2eProviderScript;
	readonly steps: readonly UiE2eStep[];
	readonly activationMarkers: readonly string[];
	readonly assertTui?: (ctx: TuiVerifyContext) => void | Promise<void>;
	readonly assertTern?: (ctx: TernVerifyContext) => void | Promise<void>;
	readonly assertCommon?: (ctx: CommonVerifyContext) => void | Promise<void>;
};

export type UiE2eSuite = {
	readonly scenarios: readonly UiE2eScenario[];
	readonly exemptions?: readonly UiSurfaceExemption[];
};

export function defineUiE2eSuite(suite: UiE2eSuite): UiE2eSuite {
	return suite;
}

export function tuiColorKey(color: TuiColor): string {
	switch (color.kind) {
		case "default":
			return "default";
		case "palette":
			return `p:${color.index}`;
		case "rgb":
			return `#${color.r.toString(16).padStart(2, "0")}${color.g.toString(16).padStart(2, "0")}${color.b.toString(16).padStart(2, "0")}`;
	}
}

export function tuiStyleKey(style: TuiCellStyle): string {
	const flags: string[] = [];
	if (style.bold) flags.push("bold");
	if (style.dim) flags.push("dim");
	if (style.italic) flags.push("italic");
	if (style.underline) flags.push("underline");
	if (style.inverse) flags.push("inverse");
	if (style.strikethrough) flags.push("strikethrough");
	return `fg=${tuiColorKey(style.fg)} bg=${tuiColorKey(style.bg)}${flags.length > 0 ? ` ${flags.join(" ")}` : ""}`;
}

export function tuiStylesDiffer(left: TuiCellStyle, right: TuiCellStyle): boolean {
	return tuiStyleKey(left) !== tuiStyleKey(right);
}

export function ternStyleKey(node: TernComputedNode): string {
	return `color=${node.color} bg=${node.backgroundColor} size=${node.fontSize} weight=${node.fontWeight} opacity=${node.opacity} x=${Math.round(node.rect[0])} w=${Math.round(node.rect[2])}`;
}

export function ternStylesDiffer(left: TernComputedNode, right: TernComputedNode): boolean {
	return (
		left.color !== right.color ||
		left.backgroundColor !== right.backgroundColor ||
		left.fontSize !== right.fontSize ||
		left.fontWeight !== right.fontWeight ||
		left.opacity !== right.opacity ||
		Math.abs(left.rect[0] - right.rect[0]) >= 2 ||
		Math.abs(left.rect[2] - right.rect[2]) >= 2
	);
}
