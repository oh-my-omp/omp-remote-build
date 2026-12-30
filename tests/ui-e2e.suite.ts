import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import {
	type CommonVerifyContext,
	defineUiE2eSuite,
	type TernMatchedElement,
	type TernScreen,
	type TernTreeNode,
	type TernVerifyContext,
	type TuiCellStyle,
	type TuiScreen,
	type TuiTextMatch,
	type TuiVerifyContext,
	ternStyleKey,
	ternStylesDiffer,
	tuiColorKey,
	tuiStyleKey,
	tuiStylesDiffer,
	type UiE2eFixtureContext,
	type UiE2eProviderScript,
	type UiE2eRequest,
	type UiE2eScenario,
	type UiE2eTurn,
	type UiSurfaceTarget,
} from "../omomp-shared/ui-e2e.ts";
import { field, formatReport, lineValue, type ReportField, tailValue } from "../src/report.ts";
import { LOOPBACK_IMAGE, LOOPBACK_SERVER, type LoopbackTiming, startLoopbackHost } from "./loopback-host.ts";

const TOOL_CARDS: UiSurfaceTarget = { kind: "tool-render", file: "src/render.ts" };
const STATUS_BAR: UiSurfaceTarget = { kind: "status", file: "src/status.ts", name: "remote-build" };

const PROMPT = "prepare the loopback build environment";
const INIT_NOTE = "Initializing the remote-build environment on the loopback host.";
const DONE = "Loopback environment checked.";
const DONE_FAILED = "The loopback deployment failed as reported.";
const STATUS_PREFIX = "remote-build:";
const STATUS_SYNC = "remote-build: init sync";
const STATUS_DEPLOY = "remote-build: init deploy";
const EXEC_OUTPUT = "ui-e2e-42";
const PROJECT_TOOLS = ["container_exec", "remote_env_init"] as const;
const PLUGINS = ["node_modules/omp-actual-terminal/src/index.ts", "src/index.ts"];
const TIMING: LoopbackTiming = { flushMs: 2_500, deployMs: 2_500, failDeploy: false };
const LIVE_TIMEOUT_MS = 60_000;

const REPLAY_FILE = "preparer-session.jsonl";
const REPLAY_USER = "build the preparer image";
const REPLAY_DONE = "The preparer image is built.";
const REPLAY_IMAGE = "ui-e2e/project-0123456789:4f2a";
const REPLAY_BUILD_TAIL = `#4 [1/2] FROM ui-e2e/base\n#5 [2/2] RUN apk add make\n#6 naming to ${REPLAY_IMAGE} done`;
const REPLAY_FIELDS: readonly ReportField[] = [
	field("image", lineValue(`${REPLAY_IMAGE} built`)),
	field("build_output_tail", tailValue(REPLAY_BUILD_TAIL)),
	field("container", lineValue(`rb-work-0123456789-preparer-01234567 recreated from ${REPLAY_IMAGE}; what ran in the old one has ended`)),
	field("bootstrap", lineValue("none")),
	field("candidate", lineValue("this Dockerfile and bootstrap are published when your final report has result: success")),
];

const EXEC_INPUT = "echo ui-e2e-$((6*7))";
const SESSION_OPEN_TURNS: readonly UiE2eTurn[] = [
	{ text: INIT_NOTE, calls: [{ name: "remote_env_init", arguments: {} }] },
	{ calls: [{ name: "container_exec", arguments: { input: `${EXEC_INPUT}\n`, yield_time_ms: 1_500 } }] },
];
const SESSION_TOOL_ROWS = 4;
const JOB_ID = /^job_id: (\S+)$/m;

type WireMessage = { readonly role: string; readonly text: string };

function partText(part: unknown): string {
	if (typeof part === "string") return part;
	if (typeof part === "object" && part !== null && "text" in part && typeof part.text === "string") return part.text;
	return "";
}

function wireMessages(request: UiE2eRequest | undefined): readonly WireMessage[] {
	return (request?.messages ?? []).map((message) => {
		if (typeof message !== "object" || message === null) return { role: "", text: "" };
		const role = "role" in message && typeof message.role === "string" ? message.role : "";
		const content = "content" in message ? message.content : undefined;
		return { role, text: Array.isArray(content) ? content.map(partText).join("") : partText(content) };
	});
}

function toolResults(request: UiE2eRequest | undefined): readonly string[] {
	return wireMessages(request).flatMap((message) => (message.role === "tool" ? [message.text] : []));
}

function jobIdOf(request: UiE2eRequest | undefined): string {
	for (const text of toolResults(request)) {
		const id = JOB_ID.exec(text)?.[1];
		if (id !== undefined) return id;
	}
	assert.fail("no container tool result reported a job_id");
}

function sessionTurn(request: UiE2eRequest): UiE2eTurn | undefined {
	const results = toolResults(request);
	if (results.length < SESSION_OPEN_TURNS.length) return SESSION_OPEN_TURNS[results.length];
	const jobId = jobIdOf(request);
	switch (results.length) {
		case 2:
			return { calls: [{ name: "terminal_steps", arguments: { job_id: jobId, steps: "line exit\nexit" } }] };
		case 3:
			return { calls: [{ name: "terminal_steps", arguments: { job_id: jobId, steps: "line pwd" } }] };
		default:
			return undefined;
	}
}

function sessionScripted(last: string): UiE2eProviderScript {
	return { kind: "dynamic", reply: (request) => sessionTurn(request) ?? { text: last } };
}

/** Answers each request with the turn for the number of tool results it carries, then with `last`. */
function scripted(turns: readonly UiE2eTurn[], last: string): UiE2eProviderScript {
	return {
		kind: "dynamic",
		reply(request: UiE2eRequest) {
			return turns[toolResults(request).length] ?? { text: last };
		},
	};
}

/** The loopback worktree gives the main agent its two project tools and keeps the preparer's tool from it. */
function assertProjectTools(ctx: CommonVerifyContext): void {
	const first = ctx.requests[0];
	assert.ok(first !== undefined, "omp sent no request");
	for (const name of PROJECT_TOOLS) assert.ok(first.toolNames.includes(name), `${name} is not offered: ${first.toolNames.join(", ")}`);
	assert.ok(!first.toolNames.includes("remote_env_build_image"), "remote_env_build_image is offered outside the preparer");
}

// ── omp TUI ────────────────────────────────────────────────────────────────

function below(screen: TuiScreen, text: string, after: number): TuiTextMatch {
	const match = screen.findText(text).find((candidate) => candidate.row > after);
	assert.ok(match !== undefined, `${JSON.stringify(text)} is not on the screen below row ${after}\n${screen.dumpAnnotated()}`);
	return match;
}

/** A kv row of a card body: `key` then `value` on one row below `after`. */
function kvRow(screen: TuiScreen, key: string, value: string, after: number): { readonly key: TuiTextMatch; readonly value: TuiTextMatch } {
	const valueMatch = screen
		.findText(value)
		.find((candidate) => candidate.row > after && candidate.lineText.trimStart().startsWith(`${key} `));
	assert.ok(valueMatch !== undefined, `no "${key}  ${value}" row below row ${after}\n${screen.dumpAnnotated()}`);
	const keyMatch = screen.findText(key).find((candidate) => candidate.row === valueMatch.row && candidate.col < valueMatch.col);
	assert.ok(keyMatch !== undefined, `the "${value}" row has no "${key}" key\n${screen.dumpAnnotated()}`);
	return { key: keyMatch, value: valueMatch };
}

/** The head row of a card: outcome glyph, the label in the tool title style, then the muted argument summary. */
function headRow(
	screen: TuiScreen,
	label: string,
	summary: string | undefined,
	after: number,
): { readonly label: TuiTextMatch; readonly glyph: TuiCellStyle } {
	const labelMatch = below(screen, label, after);
	const glyph = screen.rowAt(labelMatch.row)?.cells.find((cell) => cell.col === labelMatch.col - 2);
	assert.ok(glyph !== undefined && glyph.char.trim() !== "", `the ${label} head row has no outcome glyph\n${screen.dumpAnnotated()}`);
	assert.ok(
		labelMatch.dominantStyle.bold,
		`the ${label} label is not in the bold tool title style (${tuiStyleKey(labelMatch.dominantStyle)})`,
	);
	if (summary !== undefined) {
		const summaryMatch = screen
			.findText(summary)
			.find((candidate) => candidate.row === labelMatch.row && candidate.col > labelMatch.endCol);
		assert.ok(summaryMatch !== undefined, `the ${label} head row lacks the summary ${JSON.stringify(summary)}\n${screen.dumpAnnotated()}`);
		assert.ok(
			tuiStylesDiffer(summaryMatch.dominantStyle, labelMatch.dominantStyle),
			`the ${label} summary is not muted against the label (${tuiStyleKey(summaryMatch.dominantStyle)})`,
		);
	}
	return { label: labelMatch, glyph: glyph.style };
}

function shellHeadRow(screen: TuiScreen, label: string, command: string, glyph: string | undefined, after: number): TuiTextMatch {
	const head = below(screen, `${label} ${command}`, after);
	const labelMatch = screen.findText(label).find((candidate) => candidate.row === head.row);
	const commandMatch = screen.findText(command).find((candidate) => candidate.row === head.row);
	assert.ok(labelMatch !== undefined && commandMatch !== undefined, `the ${label} head row is split\n${screen.dumpAnnotated()}`);
	assert.ok(labelMatch.dominantStyle.bold, `the ${label} label is not strong (${tuiStyleKey(labelMatch.dominantStyle)})`);
	assert.ok(tuiStylesDiffer(commandMatch.dominantStyle, labelMatch.dominantStyle), `the ${label} command is not muted against the label`);
	assert.equal(
		head.lineText.slice(0, head.col).trim(),
		glyph ?? "",
		`the ${label} card has another outcome glyph\n${screen.dumpAnnotated()}`,
	);
	return head;
}

function assertTone(glyph: TuiCellStyle, tone: TuiCellStyle, what: string): void {
	assert.notEqual(glyph.fg.kind, "default", `${what}: the outcome glyph has no colour`);
	assert.equal(tuiColorKey(glyph.fg), tuiColorKey(tone.fg), `${what}: the outcome glyph is not painted in the outcome tone`);
}

function assertStatusCleared(screen: TuiScreen): void {
	assert.equal(screen.findText(STATUS_PREFIX).length, 0, `the remote-build status outlived the init call\n${screen.dumpAnnotated()}`);
}

function assertSessionTui(ctx: TuiVerifyContext): void {
	const { screen } = ctx;
	const jobId = jobIdOf(ctx.requests.at(-1));
	assertStatusCleared(screen);
	const note = below(screen, INIT_NOTE, -1);

	const init = headRow(screen, "Remote env init", undefined, note.row);
	const ready = kvRow(screen, "status", "ready", init.label.row);
	assert.ok(tuiStylesDiffer(ready.value.dominantStyle, ready.key.dominantStyle), "ready is painted like its muted key");
	assertTone(init.glyph, ready.value.dominantStyle, "remote_env_init ready");
	kvRow(screen, "container", `on server ${LOOPBACK_SERVER}`, init.label.row);
	kvRow(screen, "image", LOOPBACK_IMAGE, init.label.row);
	kvRow(screen, "image source", "configured image", init.label.row);

	const exec = shellHeadRow(screen, "Container exec", EXEC_INPUT, undefined, init.label.row);
	const output = screen.findText(EXEC_OUTPUT).find((match) => match.row > exec.row && match.lineText.trim() === EXEC_OUTPUT);
	assert.ok(output !== undefined, `the container_exec body does not show the container output line\n${screen.dumpAnnotated()}`);
	const open = below(screen, `background · terminal ${jobId}`, output.row);

	const exited = shellHeadRow(screen, "Terminal steps", `# steps → ${jobId} line exit exit`, "✓", open.row);
	const closed = below(screen, "exit 0", exited.row);

	const refused = shellHeadRow(screen, "Terminal steps", `# steps → ${jobId} line pwd`, "✘", closed.row);
	const refusal = `terminal_closed: Terminal ${jobId} is closed and takes no more operations; read term://${jobId} for its record.`;
	const message = below(screen, `terminal_closed: Terminal ${jobId}`, refused.row);
	const shown = screen.lines.slice(message.row).join("").replace(/\s+/g, "");
	assert.ok(shown.includes(refusal.replace(/\s+/g, "")), `the refusal does not read ${JSON.stringify(refusal)}\n${screen.dumpAnnotated()}`);
	const failed = below(screen, "failed", message.row);
	const tones = [open, closed, failed].map((match) => tuiColorKey(match.dominantStyle.fg));
	assert.equal(new Set(tones).size, 3, `an open, an exited and a refused terminal share a footer color: ${tones.join(", ")}`);
	assert.equal(tones[1], tuiColorKey(ready.value.dominantStyle.fg), "exit 0 is not painted in the success tone");
	below(screen, DONE, failed.row);
}

function assertFailureTui(ctx: TuiVerifyContext): void {
	const { screen } = ctx;
	assertStatusCleared(screen);
	const init = headRow(screen, "Remote env init", undefined, below(screen, INIT_NOTE, -1).row);
	const failed = kvRow(screen, "status", "failed", init.label.row);
	assert.ok(tuiStylesDiffer(failed.value.dominantStyle, failed.key.dominantStyle), "failed is painted like its muted key");
	assertTone(init.glyph, failed.value.dominantStyle, "remote_env_init failed");
	kvRow(screen, "image", LOOPBACK_IMAGE, init.label.row);
	const error = kvRow(screen, "error", "Komodo deployment", init.label.row);
	assert.equal(tuiStyleKey(error.value.dominantStyle), tuiStyleKey(failed.value.dominantStyle), "the error line is not in the error tone");
	below(screen, DONE_FAILED, error.value.row);
}

function assertReplayTui(ctx: TuiVerifyContext): void {
	const { screen } = ctx;
	const build = headRow(screen, "Remote env build image", "no bootstrap", below(screen, REPLAY_USER, -1).row);
	assert.notEqual(build.glyph.fg.kind, "default", "the remote_env_build_image outcome glyph has no colour");
	const image = kvRow(screen, "image", `${REPLAY_IMAGE} built`, build.label.row);
	kvRow(screen, "bootstrap", "none", build.label.row);
	kvRow(screen, "candidate", "published when your final report has result: success", build.label.row);
	const label = below(screen, "build output", image.value.row);
	assert.equal(label.lineText.trim(), "build output", `the build output label is not on its own row\n${screen.dumpAnnotated()}`);
	const tail = below(screen, `#6 naming to ${REPLAY_IMAGE} done`, label.row);
	assert.ok(tail.row <= label.row + 4, `the build output tail does not follow its label\n${screen.dumpAnnotated()}`);
	below(screen, REPLAY_DONE, tail.row);
}

// ── Tern ───────────────────────────────────────────────────────────────────

async function poll<T>(read: () => Promise<T | undefined>, timeoutMs: number): Promise<T | undefined> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = await read();
		if (value !== undefined || Date.now() > deadline) return value;
		await Bun.sleep(150);
	}
}

async function waitFor<T>(what: string, read: () => Promise<T | undefined>, timeoutMs = 5_000): Promise<T> {
	const value = await poll(read, timeoutMs);
	if (value === undefined) assert.fail(`Tern: timed out after ${timeoutMs}ms waiting for ${what}`);
	return value;
}

function centre(node: TernTreeNode): string {
	return `${Math.round(node.rect[0] + node.rect[2] / 2)} ${Math.round(node.rect[1] + node.rect[3] / 2)}`;
}

/**
 * Polls the composer while the turn runs: the distinct remote-build statuses in the order they showed, each in the
 * composer's fact row beside the place chip, until `done` is shown with no status left.
 */
async function watchStatus(screen: TernScreen, done: string): Promise<readonly string[]> {
	const seen: string[] = [];
	await waitFor(
		`${JSON.stringify(done)} with the remote-build status cleared`,
		async () => {
			const nodes = await screen.tree();
			const status = nodes.find((node) => node.className.includes("sf-seg-t") && node.text.startsWith(STATUS_PREFIX));
			if (status !== undefined) {
				const place = nodes.find((node) => node.className.includes("sf-place-leaf"));
				assert.ok(place !== undefined, "Tern shows no composer place chip");
				assert.ok(status.rect[2] > 0 && status.rect[3] > 0, `the status ${status.text} has no area`);
				assert.ok(Math.abs(status.rect[1] - place.rect[1]) <= 4, `the status ${status.text} is not in the composer fact row`);
				if (seen.at(-1) !== status.text) seen.push(status.text);
				return undefined;
			}
			return nodes.some((node) => node.text === done) ? true : undefined;
		},
		LIVE_TIMEOUT_MS,
	);
	return seen;
}

/** The tool rows once two reads agree on their places: the transcript has stopped scrolling. */
async function stableRows(screen: TernScreen): Promise<readonly TernTreeNode[]> {
	let previous = "";
	return waitFor("the tool rows to stop moving", async () => {
		const rows = await screen.tree(".sf-work-text");
		const layout = JSON.stringify(rows.map((row) => [row.text, row.rect]));
		const stable = layout === previous;
		previous = layout;
		return stable ? rows : undefined;
	});
}

/** Lets the finished turn settle: `plugins expect` runs the pane's virtual time until `done` shows, then all tool rows hold still. */
async function settle(screen: TernScreen, done: string, toolRows: number): Promise<void> {
	await screen.expectSurface(done);
	await waitFor(`${toolRows} tool rows`, async () => ((await stableRows(screen)).length === toolRows ? true : undefined));
}

/**
 * Clicks the `index`-th tool row until it is the only open row with the only open card and card body (`open`), or
 * until no row, card or body is open: a card still folding away keeps its body on screen. A scroll that starts
 * after the rows held still can move the row from under the click, so a click that missed is aimed again.
 */
async function toggleCard(screen: TernScreen, index: number, title: string, open: boolean): Promise<void> {
	const want = JSON.stringify({ rows: open ? [index] : [], cards: open ? 1 : 0, bodies: open ? 1 : 0 });
	const state = async (): Promise<string> => {
		const [lines, cards, bodies] = await Promise.all([
			screen.tree(".sf-work-line"),
			screen.tree(".sf-work-open"),
			screen.tree(".sf-tool-body"),
		]);
		return JSON.stringify({
			rows: lines.flatMap((line, at) => (line.className.split(" ").includes("open") ? [at] : [])),
			cards: cards.length,
			bodies: bodies.filter((body) => body.rect[3] > 0).length,
		});
	};
	for (let attempt = 0; attempt < 3; attempt++) {
		const row = (await stableRows(screen))[index];
		assert.ok(row?.text === title, `tool row ${index} is not ${title}`);
		await screen.click(centre(row));
		if (await poll(async () => ((await state()) === want ? true : undefined), 3_000)) return;
	}
	assert.fail(`Tern: three clicks on ${title} left ${await state()}, not ${want}`);
}

type TernCard = {
	readonly kv: ReadonlyMap<string, TernTreeNode>;
	readonly body: readonly TernTreeNode[];
};

/** What the screen shows between the `index`-th tool row and the next one, with its kv rows by key. */
async function cardBody(screen: TernScreen, index: number): Promise<TernCard> {
	const nodes = await screen.tree();
	const titles = nodes.filter((node) => node.className.includes("sf-work-text"));
	const top = titles[index];
	assert.ok(top !== undefined, `tool row ${index} vanished once opened`);
	const end = titles[index + 1]?.rect[1] ?? Number.POSITIVE_INFINITY;
	const body = nodes.filter((node) => node.rect[1] > top.rect[1] + top.rect[3] && node.rect[1] < end && node.rect[3] > 0);
	const kv = new Map<string, TernTreeNode>();
	for (const key of body.filter((node) => node.className === "sf-kv-k")) {
		const value = body.find(
			(node) =>
				node !== key &&
				Math.abs(node.rect[1] - key.rect[1]) <= 2 &&
				node.rect[0] > key.rect[0] &&
				node.text !== "" &&
				node.className.startsWith("sf-"),
		);
		if (value !== undefined) kv.set(key.text, value);
	}
	return { kv, body };
}

/**
 * Opens the `index`-th tool card of the folded work group (its native title must be `title`, its outcome state
 * `state`) and reads its body once the kv rows `keys` show and it holds still; a body the host clamps is shown in
 * full first. Callers open one card at a time and fold it before the next, so every row on screen between this
 * title and the next belongs to it; the last one stays open for the run's final screenshot.
 */
async function openCard(
	screen: TernScreen,
	index: number,
	title: string,
	state: "st-done" | "st-error",
	keys: readonly string[],
): Promise<TernCard> {
	await toggleCard(screen, index, title, true);
	const opened = await waitFor(`the ${title} card to open`, async () => {
		const cards = await screen.tree(".sf-work-open");
		return cards.length === 1 ? cards[0] : undefined;
	});
	assert.ok(opened.className.split(" ").includes(state), `${title} is not an ${state} card: ${opened.className}`);
	let previous = "";
	let shownAll = false;
	let last: TernCard | undefined;
	const card = await poll(async () => {
		last = await cardBody(screen, index);
		const missing = keys.some((key) => !last?.kv.has(key));
		const more = last.body.find((node) => node.className.split(" ").includes("sf-tool-more"));
		if (missing && more !== undefined && !shownAll) {
			shownAll = true;
			await screen.click(centre(more));
			return undefined;
		}
		const layout = JSON.stringify(last.body.map((node) => [node.className, node.text, node.rect]));
		const ready = !missing && layout === previous && last.body.some((node) => node.className.split(" ").includes("sf-tool-body"));
		previous = layout;
		return ready ? last : undefined;
	}, 8_000);
	assert.ok(
		card !== undefined,
		`${title}: the body never held [${keys.join(", ")}]; it shows [${[...(last?.kv.keys() ?? [])].join(", ")}]`,
	);
	return card;
}

function assertKv(card: TernCard, title: string, expected: Readonly<Record<string, string>>): void {
	for (const [key, value] of Object.entries(expected)) {
		const node = card.kv.get(key);
		assert.ok(node !== undefined, `${title}: no ${key} row in [${[...card.kv.keys()].join(", ")}]`);
		assert.ok(node.text.includes(value), `${title}: ${key} shows ${JSON.stringify(node.text)}, not ${JSON.stringify(value)}`);
	}
}

/** `value` is painted with `toneClass` and in another computed style than its kv key. */
async function assertToned(screen: TernScreen, key: string, value: string, toneClass: string): Promise<TernMatchedElement> {
	const toned = await screen.findByText(`.${toneClass}`, value);
	const label = await screen.findByText(".sf-kv-k", key);
	assert.ok(toned !== undefined && label !== undefined, `Tern: ${key} ${value} is not painted with .${toneClass}`);
	assert.ok(toned.computed.visible, `Tern: ${value} is not visible`);
	assert.ok(
		ternStylesDiffer(toned.computed, label.computed) && toned.computed.color !== label.computed.color,
		`Tern: ${value} (${ternStyleKey(toned.computed)}) is painted like its key (${ternStyleKey(label.computed)})`,
	);
	return toned;
}

async function assertShellCard(
	screen: TernScreen,
	card: TernCard,
	title: string,
	expected: { readonly headline: string; readonly output: string; readonly state: string; readonly tone: string },
): Promise<void> {
	const shown = JSON.stringify(card.body.map((node) => [node.className, node.text]));
	const tokens = card.body.filter((node) => node.className.startsWith("tk-"));
	const headline =
		tokens.map((node) => node.text).join("") === expected.headline
			? tokens[0]
			: card.body.find((node) => node.text.replace(/\s+/g, " ").trim() === expected.headline);
	assert.ok(headline !== undefined, `${title}: no headline ${JSON.stringify(expected.headline)} in ${shown}`);
	const state = card.body.find((node) => node.text.trim() === expected.state && node.className.split(" ").includes(expected.tone));
	assert.ok(state !== undefined, `${title}: no ${JSON.stringify(expected.state)} in .${expected.tone} in ${shown}`);
	assert.ok(state.rect[1] > headline.rect[1], `${title}: the state is not below the headline`);
	const block = card.body.find((node) => node.className.split(" ").includes("sf-ansi"));
	assert.ok(block !== undefined && block.rect[2] > 0 && block.rect[3] >= 16, `${title}: the body shows no terminal screen`);
	assert.ok(block.rect[1] > headline.rect[1] && block.rect[1] < state.rect[1], `${title}: the screen is not between headline and state`);
	await screen.expectSurface(expected.output);
}

async function assertSessionTern(ctx: TernVerifyContext): Promise<void> {
	const { screen } = ctx;
	assert.deepEqual(
		await watchStatus(screen, DONE),
		[STATUS_SYNC, STATUS_DEPLOY],
		"the remote-build status did not step from sync to deploy",
	);
	await settle(screen, DONE, SESSION_TOOL_ROWS);
	const jobId = jobIdOf(ctx.requests.at(-1));
	const exec = await openCard(screen, 1, "Container exec", "st-done", []);
	await assertShellCard(screen, exec, "Container exec", {
		headline: `$ ${EXEC_INPUT}`,
		output: EXEC_OUTPUT,
		state: `background · terminal ${jobId}`,
		tone: "sf-t-warning",
	});
	await toggleCard(screen, 1, "Container exec", false);
	const exited = await openCard(screen, 2, "Terminal steps", "st-done", []);
	await assertShellCard(screen, exited, "Terminal steps", {
		headline: `# steps → ${jobId} line exit exit`,
		output: EXEC_OUTPUT,
		state: "exit 0",
		tone: "sf-t-success",
	});
	await toggleCard(screen, 2, "Terminal steps", false);
	const refused = await openCard(screen, 3, "Terminal steps", "st-error", []);
	await assertShellCard(screen, refused, "Terminal steps", {
		headline: `# steps → ${jobId} line pwd`,
		output: `terminal_closed: Terminal ${jobId}`,
		state: "failed",
		tone: "sf-t-error",
	});
	await toggleCard(screen, 3, "Terminal steps", false);
	const init = await openCard(screen, 0, "Remote env init", "st-done", ["status", "container", "image", "image source", "bootstrap"]);
	assertKv(init, "Remote env init", {
		status: "ready",
		container: `on server ${LOOPBACK_SERVER}`,
		image: LOOPBACK_IMAGE,
		"image source": "configured image",
		bootstrap: "none",
	});
	await assertToned(screen, "status", "ready", "sf-t-success");
}

async function assertFailureTern(ctx: TernVerifyContext): Promise<void> {
	const { screen } = ctx;
	assert.deepEqual(
		await watchStatus(screen, DONE_FAILED),
		[STATUS_SYNC, STATUS_DEPLOY],
		"the remote-build status did not step from sync to deploy",
	);
	await settle(screen, DONE_FAILED, 1);
	const init = await openCard(screen, 0, "Remote env init", "st-error", ["status", "image", "error"]);
	assertKv(init, "Remote env init", { status: "failed", image: LOOPBACK_IMAGE, error: "Komodo deployment" });
	const failed = await assertToned(screen, "status", "failed", "sf-t-error");
	const error = await assertToned(screen, "error", "Komodo deployment", "sf-t-error");
	assert.equal(error.computed.color, failed.computed.color, "the error line is not in the error tone");
}

async function assertReplayTern(ctx: TernVerifyContext): Promise<void> {
	const { screen } = ctx;
	await settle(screen, REPLAY_DONE, 1);
	const card = await openCard(screen, 0, "Remote env build image", "st-done", ["image", "bootstrap", "candidate"]);
	assertKv(card, "Remote env build image", { image: `${REPLAY_IMAGE} built`, bootstrap: "none", candidate: "result: success" });
	const label = card.body.find((node) => node.text === "build output");
	const code = card.body.find((node) => node.className.split(" ").includes("sf-code"));
	const last = card.body.find((node) => node.text === `#6 naming to ${REPLAY_IMAGE} done`);
	assert.ok(label !== undefined, "Tern: the build output label is missing");
	assert.ok(code !== undefined && last !== undefined, "Tern: the build output tail is not shown as a code block");
	assert.ok(label.className.includes("sf-t-muted"), `Tern: the build output label is not muted (${label.className})`);
	assert.ok(code.rect[1] > label.rect[1], "Tern: the build output tail is not below its label");
	assert.ok(
		last.rect[1] >= code.rect[1] && last.rect[1] + last.rect[3] <= code.rect[1] + code.rect[3] + 1,
		"Tern: the last build output line is outside the code block",
	);
}

// ── scenarios ──────────────────────────────────────────────────────────────

function replaySession(cwd: string): string {
	const at = (second: number): string => new Date(Date.UTC(2026, 11, 12, 0, 0, second)).toISOString();
	const usage = {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	const assistant = (second: number, stopReason: "toolUse" | "stop", content: readonly unknown[]) => ({
		role: "assistant",
		content,
		api: "openai-completions",
		provider: "scripted",
		model: "main",
		usage,
		stopReason,
		timestamp: Date.parse(at(second)),
	});
	const messages = [
		{ role: "user", content: [{ type: "text", text: REPLAY_USER }], timestamp: Date.parse(at(1)) },
		assistant(2, "toolUse", [
			{
				type: "toolCall",
				id: "call_build_1",
				name: "remote_env_build_image",
				arguments: { dockerfile: "FROM ui-e2e/base\nRUN apk add make\n", no_bootstrap: true },
			},
		]),
		{
			role: "toolResult",
			toolCallId: "call_build_1",
			toolName: "remote_env_build_image",
			content: [{ type: "text", text: formatReport(REPLAY_FIELDS) }],
			details: { fields: REPLAY_FIELDS },
			isError: false,
			timestamp: Date.parse(at(3)),
		},
		assistant(4, "stop", [{ type: "text", text: REPLAY_DONE }]),
	];
	const entries = [
		{ type: "session", version: 3, id: "01a26a27-0000-7000-8000-00000000b11d", timestamp: at(0), cwd },
		...messages.map((message, index) => ({
			type: "message",
			id: `b11d000${index + 1}`,
			parentId: index === 0 ? null : `b11d000${index}`,
			timestamp: at(index + 1),
			message,
		})),
	];
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}

type LiveFlow = {
	readonly id: string;
	readonly covers: readonly UiSurfaceTarget[];
	readonly failDeploy: boolean;
	readonly provider: UiE2eProviderScript;
	readonly done: string;
	readonly rows: number;
	readonly assertTui: (ctx: TuiVerifyContext) => void;
	readonly assertTern: (ctx: TernVerifyContext) => Promise<void>;
};

/**
 * One flow against the loopback host, as a TUI scenario and a Tern scenario. The TUI one waits for each status on
 * the screen; the Tern composer is no surface `plugins expect` reads, so the Tern one hands over once the turn's
 * opening text shows and polls the composer and cards itself.
 */
function liveScenarios(flow: LiveFlow): readonly UiE2eScenario[] {
	const shared = {
		covers: flow.covers,
		extensions: PLUGINS,
		models: [{ id: "main" }],
		timeoutMs: LIVE_TIMEOUT_MS,
		fixture: (context: UiE2eFixtureContext) => startLoopbackHost(context, { ...TIMING, failDeploy: flow.failDeploy }),
		provider: flow.provider,
		assertCommon: assertProjectTools,
	} satisfies Partial<UiE2eScenario>;
	return [
		{
			...shared,
			id: `${flow.id}-tui`,
			backends: ["tui"],
			rows: flow.rows,
			steps: [
				{ kind: "type", text: PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: STATUS_SYNC },
				{ kind: "expect-text", text: STATUS_DEPLOY },
				{ kind: "expect-text", text: flow.done },
			],
			activationMarkers: [INIT_NOTE, "Remote env init", flow.done],
			assertTui: flow.assertTui,
		},
		{
			...shared,
			id: `${flow.id}-tern`,
			backends: ["tern"],
			steps: [
				{ kind: "type", text: PROMPT },
				{ kind: "key", combo: "Enter" },
				{ kind: "expect-text", text: INIT_NOTE },
			],
			activationMarkers: [INIT_NOTE],
			assertTern: flow.assertTern,
		},
	];
}

export default defineUiE2eSuite({
	scenarios: [
		...liveScenarios({
			id: "loopback-session",
			covers: [TOOL_CARDS, STATUS_BAR],
			failDeploy: false,
			provider: sessionScripted(DONE),
			done: DONE,
			rows: 90,
			assertTui: assertSessionTui,
			assertTern: assertSessionTern,
		}),
		...liveScenarios({
			id: "loopback-deploy-failure",
			covers: [TOOL_CARDS, STATUS_BAR],
			failDeploy: true,
			provider: scripted(SESSION_OPEN_TURNS.slice(0, 1), DONE_FAILED),
			done: DONE_FAILED,
			rows: 50,
			assertTui: assertFailureTui,
			assertTern: assertFailureTern,
		}),
		{
			id: "preparer-build-image-replay",
			covers: [TOOL_CARDS],
			models: [{ id: "main" }],
			session: { kind: "resume", file: REPLAY_FILE },
			async fixture(context) {
				await writeFile(path.join(context.cwd, REPLAY_FILE), replaySession(context.cwd));
				return undefined;
			},
			provider: { kind: "by-model", turns: {} },
			steps: [{ kind: "expect-text", text: REPLAY_DONE }],
			activationMarkers: [REPLAY_USER, REPLAY_DONE],
			assertTui: assertReplayTui,
			assertTern: assertReplayTern,
		},
	],
});
