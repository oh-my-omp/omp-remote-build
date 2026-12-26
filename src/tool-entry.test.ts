import { expect, test } from "bun:test";
import type { ExtensionContext, ToolDefinition } from "@oh-my-pi/pi-coding-agent";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { provideOpener } from "omp-actual-terminal/src/terminal-opener.ts";
import { stubExtensionApi, stubExtensionContext } from "../omomp-shared/host-stub.ts";
import { omompTool } from "../omomp-shared/tool-entry.ts";
import { createAgentEnvironments } from "./agent-environments.ts";
import { registerContainerTools } from "./container-tools.ts";
import { registerInitTools } from "./init.ts";
import { PREPARER_AGENT_NAME } from "./preparer.ts";
import { createRemoteBuildStatus } from "./status.ts";
import type { AgentName, PreparedEnv } from "./types.ts";

const ENSURE_ENV_SENTINEL = "ensureEnv-reached-sentinel";

type RegisteredTool = Pick<ToolDefinition, "name" | "parameters" | "execute">;

function collectTools(): Map<string, RegisteredTool> {
	const tools = new Map<string, RegisteredTool>();
	const pi = stubExtensionApi({
		registerTool(tool) {
			tools.set(tool.name, tool);
		},
		on() {},
	});
	const ensureEnv = async (): Promise<PreparedEnv> => {
		throw new Error(ENSURE_ENV_SENTINEL);
	};
	registerContainerTools(pi, ensureEnv);
	const own = createAgentEnvironments({ name: "main-0" as AgentName, image: "project", ownWorktree: undefined });
	registerInitTools(pi, { of: () => own, synced: ensureEnv }, createRemoteBuildStatus());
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

test("container_exec names the missing omp-actual-terminal plugin before it prepares anything", async () => {
	const execTool = collectTools().get("container_exec")!;
	const ctx = fakeContext("main");
	await expect(callTool(execTool, {}, ctx)).rejects.toThrow(
		"container_exec needs the omp-actual-terminal plugin, which is not loaded for this agent.",
	);
	const withdraw = provideOpener(ctx.agent.id, () => ({ open: () => Promise.reject(new Error("not reached")) }));
	try {
		await expect(callTool(execTool, {}, ctx)).rejects.toThrow(ENSURE_ENV_SENTINEL);
	} finally {
		withdraw();
	}
});

test("container_exec.input keeps whitespace-only input verbatim", () => {
	const execTool = collectTools().get("container_exec")!;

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
