import { afterEach, expect, test } from "bun:test";
import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { hostJobRegistry, jobHostFor } from "./host-jobs.ts";

const managers: AsyncJobManager[] = [];

afterEach(async () => {
	await Promise.all(managers.splice(0).map((manager) => manager.dispose({ timeoutMs: 1_000 })));
});

type SessionManager = ExtensionContext["sessionManager"];

function sessionManager(): SessionManager {
	// SAFETY: only its identity is compared, as omp compares a session's manager.
	return {} as unknown as SessionManager;
}

function hostSession(manager: SessionManager, jobs: AsyncJobManager | undefined): AgentSessionHandle {
	// SAFETY: the registry stores the handle as is; the lookup reads only these two members of a local AgentSession.
	return { sessionManager: manager, asyncJobManager: jobs } as unknown as AgentSessionHandle;
}

function jobManager(): AsyncJobManager {
	const created = new AsyncJobManager({});
	managers.push(created);
	return created;
}

function context(agentId: string, manager: SessionManager): Pick<ExtensionContext, "agent" | "sessionManager"> {
	return { agent: { kind: "sub", id: agentId, name: "task" } as ExtensionContext["agent"], sessionManager: manager };
}

test("the host members the job lookup reaches exist in the installed omp", () => {
	expect(typeof hostJobRegistry().get).toBe("function");
	expect(typeof Object.getOwnPropertyDescriptor(AgentSession.prototype, "asyncJobManager")?.get).toBe("function");
	for (const member of ["register", "acknowledgeDeliveries", "cancel"]) {
		expect(typeof Reflect.get(AsyncJobManager.prototype, member)).toBe("function");
	}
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
