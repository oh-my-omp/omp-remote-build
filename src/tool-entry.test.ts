import { afterEach, beforeEach, expect, test } from "bun:test";
import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { dropOpen, holdOpen } from "omp-actual-terminal/src/terminal-resource.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { omompTool } from "../omomp-shared/tool-entry.ts";
import { registerContainerTools } from "./container-tools.ts";
import { registerInitTools } from "./init.ts";
import { PREPARER_AGENT_NAME } from "./preparer.ts";
import { createRemoteBuildStatus } from "./status.ts";
import type { PreparedEnv } from "./types.ts";

const ENSURE_ENV_SENTINEL = "ensureEnv-reached-sentinel";
const JOB_ID = "00c0de0000000001";

type RegisteredTool = Pick<ToolDefinition, "name" | "parameters" | "execute">;

function collectTools(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = stubExtensionApi({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		on() {},
	});
	const ensureEnv = async (_cwd: string): Promise<PreparedEnv> => {
		throw new Error(ENSURE_ENV_SENTINEL);
	};
	registerContainerTools(pi, ensureEnv);
	registerInitTools(pi, ensureEnv, createRemoteBuildStatus());
	return tools;
}

function fakeContext(agentName: string): ExtensionContext {
	return stubExtensionContext({
		cwd: "/tmp/worktree",
		sessionManager: SessionManager.inMemory("/tmp"),
		agent: { name: agentName, id: "a1", kind: "main", depth: 0 },
		ui: createNoOpUIContext(() => false),
	});
}

async function callTool(tool: RegisteredTool, args: unknown, ctx: ExtensionContext): Promise<unknown> {
	return await tool.execute("tc-1", args, undefined, undefined, ctx);
}

beforeEach(() => {
	InternalUrlRouter.resetForTests();
});

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

test("container_write_stdin takes raw_base64 or text, enter and special_key, never both", async () => {
	const writeTool = collectTools().get("container_write_stdin")!;
	const ctx = fakeContext("main");

	for (const args of [
		{ job_id: JOB_ID, raw_base64: "YQ==" },
		{ job_id: JOB_ID, text: "ls", enter: true },
		{ job_id: JOB_ID, special_key: "ctrl-c" },
	]) {
		await expect(callTool(writeTool, args, ctx)).rejects.toThrow(/unknown_terminal/);
	}
	for (const args of [
		{ job_id: JOB_ID, raw_base64: "YQ==", text: "ls" },
		{ job_id: JOB_ID, raw_base64: "YQ==", enter: true },
		{ job_id: JOB_ID, raw_base64: "YQ==", special_key: "ctrl-c" },
	]) {
		await expect(callTool(writeTool, args, ctx)).rejects.toThrow(/cannot be combined/);
	}
});

test("container_write_stdin sends the owner of an open terminal of another kind to term://, and nobody else", async () => {
	const writeTool = collectTools().get("container_write_stdin")!;
	const hold = (agentId: string): void =>
		holdOpen({
			id: JOB_ID,
			agentId,
			project: () => {
				throw new Error("not read");
			},
			operations: undefined,
		});
	try {
		hold("a1");
		await expect(callTool(writeTool, { job_id: JOB_ID, text: "ls" }, fakeContext("main"))).rejects.toThrow(
			`Terminal ${JOB_ID} is open, but it is not a session container_write_stdin can reach; write to term://${JOB_ID} instead.`,
		);
		hold("someone-else");
		await expect(callTool(writeTool, { job_id: JOB_ID, text: "ls" }, fakeContext("main"))).rejects.toThrow(/unknown_terminal/);
	} finally {
		dropOpen(JOB_ID);
	}
});

test("container_write_stdin.text and container_exec.input keep whitespace-only input verbatim", async () => {
	const tools = collectTools();
	const writeTool = tools.get("container_write_stdin")!;
	const execTool = tools.get("container_exec")!;
	const ctx = fakeContext("main");

	for (const text of [" ", "\n"]) {
		await expect(callTool(writeTool, { job_id: JOB_ID, raw_base64: "YQ==", text }, ctx)).rejects.toThrow(/cannot be combined/);
	}

	let seen: unknown;
	const execProbe = omompTool({
		name: execTool.name,
		parameters: execTool.parameters,
		execute(_id: unknown, params: unknown) {
			seen = params;
			return params;
		},
	});
	for (const input of [" ", "\n"]) {
		execProbe.execute("tc-1", { input });
		expect(seen).toEqual({ input });
	}
});

test("remote_env_build_image requires a dockerfile and exactly one of a one-line bootstrap or no_bootstrap: true", async () => {
	const buildTool = collectTools().get("remote_env_build_image")!;
	const ctx = fakeContext(PREPARER_AGENT_NAME);
	const dockerfile = "FROM rb-base-archlinux:latest\n";

	for (const args of [
		{ dockerfile, no_bootstrap: true },
		{ dockerfile, bootstrap: "npm ci" },
	]) {
		await expect(callTool(buildTool, args, ctx)).rejects.toThrow(ENSURE_ENV_SENTINEL);
	}
	await expect(callTool(buildTool, { dockerfile }, ctx)).rejects.toThrow(/pass either `bootstrap` or `no_bootstrap: true`/);
	await expect(callTool(buildTool, { dockerfile, bootstrap: "npm ci", no_bootstrap: true }, ctx)).rejects.toThrow(/cannot be combined/);
	await expect(callTool(buildTool, { dockerfile, bootstrap: "echo a\necho b" }, ctx)).rejects.toThrow(/bootstrap must be a single line/);
	for (const args of [{ dockerfile, no_bootstrap: false }, { no_bootstrap: true }]) {
		await expect(callTool(buildTool, args, ctx)).rejects.toThrow(/Validation failed for tool "remote_env_build_image"/);
	}
});
