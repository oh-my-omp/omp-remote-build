import { afterAll, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveIgnoreRules } from "./ignores.ts";
import { shQuote } from "./remote-files.ts";
import type { RemoteBuildConfig } from "./types.js";

const scratchRepos: string[] = [];

afterAll(async () => {
	await Promise.all(scratchRepos.map((path) => rm(path, { force: true, recursive: true })));
});

const ignoreOnlyConfig: RemoteBuildConfig = {
	imageSource: { kind: "dockerfile", path: "Dockerfile" },
	bootstrap: null,
	workdir: "/workspace",
	shell: "bash",
	ignore: [],
	include: [],
	containerFiles: {},
	volumes: [],
	env: {},
};

async function trackedRepo(files: number): Promise<string> {
	const root = await mkdtemp(join(tmpdir(), "rb-ignore-load-"));
	scratchRepos.push(root);
	await Bun.spawn(["git", "-C", root, "init", "-q"]).exited;
	await mkdir(join(root, "src"), { recursive: true });
	await mkdir(join(root, "build"), { recursive: true });
	await writeFile(join(root, ".gitignore"), "build/\n*.log\n");
	await writeFile(join(root, "build", "artifact.o"), "");
	await writeFile(join(root, "err.log"), "");
	for (let index = 0; index < files; index++) await writeFile(join(root, "src", `file-${index}.rs`), "");
	await Bun.spawn(["git", "-C", root, "add", "-f", "-A"]).exited;
	await Bun.spawn(["git", "-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]).exited;
	return root;
}

const realGit = Bun.which("git");
if (realGit === null) throw new Error("git is not on PATH");
const shimDir = await mkdtemp(join(tmpdir(), "rb-ignore-shim-"));
scratchRepos.push(shimDir);
const gitInputLog = join(shimDir, "git-input.log");
await mkdir(join(shimDir, "bin"));
await writeFile(
	join(shimDir, "bin", "git"),
	[
		"#!/bin/sh",
		"input=$(mktemp)",
		'cat > "$input"',
		`wc -c < "$input" >> ${shQuote(gitInputLog)}`,
		`${shQuote(realGit)} "$@" < "$input"`,
		"status=$?",
		'rm -f "$input"',
		"exit $status",
		"",
	].join("\n"),
	{ mode: 0o755 },
);

const DERIVE_CHILD = `
import { deriveIgnoreRules } from ${JSON.stringify(join(import.meta.dir, "ignores.ts"))};
await deriveIgnoreRules(process.env.RB_ROOT, JSON.parse(process.env.RB_CONFIG));`;

async function gitInput(root: string, config: RemoteBuildConfig): Promise<{ readonly spawns: number; readonly stdinBytes: number }> {
	await rm(gitInputLog, { force: true });
	const child = Bun.spawn([process.execPath, "-e", DERIVE_CHILD], {
		env: { ...process.env, PATH: `${join(shimDir, "bin")}:${process.env.PATH}`, RB_ROOT: root, RB_CONFIG: JSON.stringify(config) },
		stdout: "ignore",
		stderr: "pipe",
	});
	const [stderr, code] = await Promise.all([new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`ignore derivation exited ${code}: ${stderr}`);
	const counts = (await readFile(gitInputLog, "utf8"))
		.split("\n")
		.filter((line) => line.trim() !== "")
		.map((line) => Number(line.trim()));
	return { spawns: counts.length, stdinBytes: counts.reduce((total, bytes) => total + bytes, 0) };
}

test("git receives the same input whether a checkout tracks five files or four hundred, and only include paths grow it", async () => {
	const small = await trackedRepo(5);
	const large = await trackedRepo(400);
	expect(await gitInput(large, ignoreOnlyConfig)).toEqual(await gitInput(small, ignoreOnlyConfig));

	const include = (count: number): RemoteBuildConfig => ({
		...ignoreOnlyConfig,
		include: Array.from({ length: count }, (_, index) => `build/keep-${index}/out.o`),
	});
	const few = await gitInput(small, include(1));
	const many = await gitInput(small, include(200));
	expect(many.spawns).toBe(few.spawns);
	expect(many.stdinBytes).toBeGreaterThan(few.stdinBytes + 199 * "build/keep-0".length);
});

test("derivation negates exactly git's tracked-and-ignored set and nothing else", async () => {
	const root = await mkdtemp(join(tmpdir(), "rb-ignore-"));
	scratchRepos.push(root);
	await Bun.spawn(["git", "-C", root, "init", "-q"]).exited;
	await mkdir(join(root, "build"), { recursive: true });
	await mkdir(join(root, "vendored/lib"), { recursive: true });
	await mkdir(join(root, "src"), { recursive: true });
	for (const [name, text] of Object.entries({
		".gitignore": "build/\nvendored/\nspace*\n*.log\n!keep.log\n",
		"src/main.rs": "fn main() {}\n",
		"build/artifact.o": "",
		"vendored/lib/dep.rs": "",
		"space file.txt": "",
		"err.log": "",
		"keep.log": "",
	})) {
		await writeFile(join(root, name!), text);
	}
	await Bun.spawn(["git", "-C", root, "add", "-f", "-A"]).exited;
	await Bun.spawn(["git", "-C", root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"]).exited;

	const { patterns } = await deriveIgnoreRules(root, ignoreOnlyConfig);
	expect(patterns.filter((pattern) => pattern === "!/build/artifact.o").length).toBe(1);
	expect(patterns.filter((pattern) => pattern === "!/vendored/lib/dep.rs").length).toBe(1);
	expect(patterns.filter((pattern) => pattern === "!/space file.txt").length).toBe(1);
	expect(patterns.filter((pattern) => pattern === "!/err.log").length).toBe(1);
	expect(patterns.filter((pattern) => pattern === "!/keep.log").length).toBe(0);
	expect(patterns.filter((pattern) => pattern === "!/src/main.rs").length).toBe(0);
});
