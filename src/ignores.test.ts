import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deriveIgnoreRules } from "./ignores.ts";
import type { RemoteBuildConfig } from "./types.js";

const scratchRepos: string[] = [];

afterAll(async () => {
	await Promise.all(scratchRepos.map((path) => rm(path, { force: true, recursive: true })));
});

const ignoreOnlyConfig: RemoteBuildConfig = {
	imageSource: { kind: "dockerfile", dockerfile: "Dockerfile" },
	dockerfile: null,
	bootstrap: null,
	workdir: "/workspace",
	shell: "bash",
	ignore: [],
	include: [],
	containerFiles: {},
	volumes: [],
	env: {},
} as unknown as RemoteBuildConfig;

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

async function gitInput(root: string, config: RemoteBuildConfig): Promise<{ readonly spawns: number; readonly stdinBytes: number }> {
	const spawns = spyOn(Bun, "spawn");
	try {
		await deriveIgnoreRules(root, config);
		const stdinBytes = spawns.mock.calls.reduce((total, [, options]) => {
			const stdin = typeof options === "object" && options !== null && "stdin" in options ? options.stdin : undefined;
			return total + (stdin instanceof Uint8Array ? stdin.byteLength : 0);
		}, 0);
		return { spawns: spawns.mock.calls.length, stdinBytes };
	} finally {
		spawns.mockRestore();
	}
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
