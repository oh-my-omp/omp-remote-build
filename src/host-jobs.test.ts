import { afterEach, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import * as sessionHandle from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import * as collect from "omp-actual-terminal/src/collect.ts";
import * as longWait from "omp-actual-terminal/src/long-wait.ts";
import * as outputSafety from "omp-actual-terminal/src/output-safety.ts";
import * as pty from "omp-actual-terminal/src/pty.ts";
import * as terminalSession from "omp-actual-terminal/src/session.ts";
import * as sessionStore from "omp-actual-terminal/src/session-store.ts";
import { describeProbeGaps, type MemberKind, probeMembers } from "../omomp-shared/host-probe.ts";
import { hostJobRegistry, jobHostFor } from "./host-jobs.ts";

type Expected = Readonly<Record<string, MemberKind>>;

const JOB_MANAGER_METHODS = { register: "function", acknowledgeDeliveries: "function", cancel: "function" } as const satisfies Expected;

const SESSION_GETTERS = ["asyncJobManager"] as const;

const EXEC_SESSION_METHODS = {
	liveSnapshot: "function",
	collect: "function",
	onScreenChange: "function",
	onExit: "function",
	write: "function",
	kill: "function",
	terminate: "function",
	touch: "function",
	release: "function",
	releaseForShutdown: "function",
} as const satisfies Expected;

const EXEC_SESSION_GETTERS = ["hasExited", "exitCode", "signal", "failureMessage", "totalBytesSeen", "exited"] as const;

const SESSION_STORE_METHODS = { get: "function", values: "function", remove: "function", insert: "function" } as const satisfies Expected;

function gaps(owner: string, target: object, expected: Expected): string[] {
	const found = describeProbeGaps(owner, probeMembers(target, expected));
	return found === "" ? [] : found.split("\n");
}

function getterGaps(owner: string, target: object, members: readonly string[]): string[] {
	return members.flatMap((member) => {
		for (let at: object | null = target; at !== null; at = Object.getPrototypeOf(at)) {
			const descriptor = Object.getOwnPropertyDescriptor(at, member);
			if (descriptor === undefined) continue;
			return typeof descriptor.get === "function" ? [] : [`${owner}.${member}: expected getter, found ${typeof descriptor.value}`];
		}
		return [`${owner}.${member}: expected getter, found undefined`];
	});
}

function hostGaps(session: object, jobs: object): string[] {
	return [
		...getterGaps("AgentSession.prototype", session, SESSION_GETTERS),
		...gaps("AsyncJobManager.prototype", jobs, JOB_MANAGER_METHODS),
	];
}

function terminalGaps(session: object, store: object): string[] {
	return [
		...gaps("ExecSession.prototype", session, EXEC_SESSION_METHODS),
		...getterGaps("ExecSession.prototype", session, EXEC_SESSION_GETTERS),
		...gaps("SessionStore.prototype", store, SESSION_STORE_METHODS),
	];
}

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	await Promise.all(managers.splice(0).map((manager) => manager.dispose({ timeoutMs: 1_000 })));
});

type ContextSessionManager = ExtensionContext["sessionManager"];

function sessionManager(): ContextSessionManager {
	return SessionManager.inMemory(tmpdir());
}

function hostSession(manager: ContextSessionManager, jobs: AsyncJobManager | undefined): AgentSessionHandle {
	// SAFETY: the registry stores the handle as is; the lookup reads only these two members of a local AgentSession.
	return { sessionManager: manager, asyncJobManager: jobs } as unknown as AgentSessionHandle;
}

function jobManager(): AsyncJobManager {
	const created = new AsyncJobManager({});
	managers.push(created);
	return created;
}

function context(agentId: string, manager: ContextSessionManager): Pick<ExtensionContext, "agent" | "sessionManager"> {
	return { agent: { kind: "sub", id: agentId, name: "task", depth: 1 }, sessionManager: manager };
}

describe("host and omp-actual-terminal surface remote-build reaches past the extension API", () => {
	test("every module, prototype member and registry method exists in the installed omp and omp-actual-terminal", () => {
		expect([
			...gaps("pi-coding-agent/session/agent-session-handle", sessionHandle, { isLocalAgentSession: "function" }),
			...gaps("AgentRegistry", AgentRegistry, { global: "function" }),
			...gaps("hostJobRegistry()", hostJobRegistry(), { get: "function" }),
			...hostGaps(AgentSession.prototype, AsyncJobManager.prototype),
			...gaps("omp-actual-terminal/src/output-safety.ts", outputSafety, { sanitizeOutputText: "function" }),
			...gaps("omp-actual-terminal/src/collect.ts", collect, { NO_OUTPUT: "object" }),
			...gaps("omp-actual-terminal/src/long-wait.ts", longWait, { waitForExitOrDeadline: "function" }),
			...gaps("omp-actual-terminal/src/pty.ts", pty, { requireBunRuntime: "function" }),
			...gaps("omp-actual-terminal/src/session.ts", terminalSession, { ExecSession: "function" }),
			...gaps("ExecSession", terminalSession.ExecSession, { spawn: "function" }),
			...gaps("omp-actual-terminal/src/session-store.ts", sessionStore, { SessionStore: "function" }),
			...terminalGaps(terminalSession.ExecSession.prototype, sessionStore.SessionStore.prototype),
		]).toEqual([]);
	});

	test("a missing or retyped member is reported by owner, name and found kind", () => {
		const session = Object.create(AgentSession.prototype, { asyncJobManager: { value: undefined } });
		const jobs = Object.create(AsyncJobManager.prototype, { cancel: { value: "cancel" } });
		expect(hostGaps(session, jobs)).toEqual([
			"AgentSession.prototype.asyncJobManager: expected getter, found undefined",
			"AsyncJobManager.prototype.cancel: expected function, found string",
		]);
		const execSession = Object.create(terminalSession.ExecSession.prototype, {
			collect: { value: undefined },
			hasExited: { value: false },
		});
		const store = Object.create(sessionStore.SessionStore.prototype, { insert: { value: 1 } });
		expect(terminalGaps(execSession, store)).toEqual([
			"ExecSession.prototype.collect: expected function, found undefined",
			"ExecSession.prototype.hasExited: expected getter, found boolean",
			"SessionStore.prototype.insert: expected function, found number",
		]);
		expect(gaps("omp-actual-terminal/src/pty.ts", {}, { requireBunRuntime: "function" })).toEqual([
			"omp-actual-terminal/src/pty.ts.requireBunRuntime: expected function, found undefined",
		]);
	});
});

test("a session homed on another thread gets no job host", () => {
	const registry = new AgentRegistry();
	const manager = sessionManager();
	const remote = Object.assign(hostSession(manager, jobManager()), { instanceKey: "another-thread:1" });
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: remote });
	expect(sessionHandle.isLocalAgentSession(remote)).toBe(false);
	expect(jobHostFor(registry, context("Main", manager))).toEqual({ kind: "missing", reason: "no-registry-entry" });
});

test("a subagent's container sessions become jobs of its session's manager, owned by the root agent", () => {
	const registry = new AgentRegistry();
	const rootManager = sessionManager();
	const subManager = sessionManager();
	const jobs = jobManager();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: hostSession(rootManager, jobs) });
	registry.register({ id: "0-Task", displayName: "Task", kind: "sub", parentId: "Main", session: hostSession(subManager, jobs) });
	const lookup = jobHostFor(registry, context("0-Task", subManager));
	expect(lookup.kind).toBe("found");
	if (lookup.kind !== "found") return;
	expect(lookup.host.manager).toBe(jobs);
	expect(lookup.host.ownerId).toBe("Main");
});

test("a context the registry does not resolve to its own session gets no job host", () => {
	const registry = new AgentRegistry();
	const manager = sessionManager();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: hostSession(manager, jobManager()) });
	registry.register({ id: "Bare", displayName: "Bare", kind: "main", session: hostSession(manager, undefined) });
	expect(jobHostFor(registry, context("Ghost", manager))).toEqual({ kind: "missing", reason: "no-registry-entry" });
	expect(jobHostFor(registry, context("Main", sessionManager()))).toEqual({ kind: "missing", reason: "identity-mismatch" });
	expect(jobHostFor(registry, context("Bare", manager))).toEqual({ kind: "missing", reason: "no-job-manager" });
	expect(jobHostFor(registry, { sessionManager: manager } as Pick<ExtensionContext, "agent" | "sessionManager">)).toEqual({
		kind: "missing",
		reason: "no-agent",
	});
});
