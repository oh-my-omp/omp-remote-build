import type { ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import type { AsyncJobManagerApi } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { type AgentRef, AgentRegistry, type AgentRegistryApi } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isLocalAgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";

export type ContainerJobs = Pick<AsyncJobManagerApi, "register" | "acknowledgeDeliveries" | "cancel">;

export interface JobHost {
	readonly manager: ContainerJobs;
	readonly ownerId: string;
}

export type JobRegistry = Pick<AgentRegistryApi, "get">;

export type JobHostLookup =
	| { readonly kind: "found"; readonly host: JobHost }
	| { readonly kind: "missing"; readonly reason: "no-agent" | "no-registry-entry" | "identity-mismatch" | "no-job-manager" };

type JobSession = Pick<AgentSession, "sessionManager" | "asyncJobManager">;

function isJobSession(session: AgentRef["session"] | null): session is AgentSession {
	return (
		typeof session === "object" &&
		session !== null &&
		isLocalAgentSession(session) &&
		"sessionManager" in session &&
		"asyncJobManager" in session
	);
}

function rootAgentOf(registry: JobRegistry, agentId: string): string {
	let id = agentId;
	for (let parent = registry.get(id)?.parentId; parent !== undefined; parent = registry.get(id)?.parentId) id = parent;
	return id;
}

export function hostJobRegistry(): JobRegistry {
	const registry = AgentRegistry.global();
	return { get: (id) => registry.get(id) };
}

export function jobHostFor(registry: JobRegistry, ctx: Pick<ExtensionContext, "agent" | "sessionManager">): JobHostLookup {
	const agent: Partial<ExtensionContext["agent"]> | undefined = ctx.agent;
	const agentId = agent?.id;
	if (typeof agentId !== "string") return { kind: "missing", reason: "no-agent" };
	const found = registry.get(agentId)?.session ?? null;
	if (!isJobSession(found)) return { kind: "missing", reason: "no-registry-entry" };
	const session: JobSession = found;
	if (session.sessionManager !== ctx.sessionManager) return { kind: "missing", reason: "identity-mismatch" };
	const manager = session.asyncJobManager;
	if (manager === undefined) return { kind: "missing", reason: "no-job-manager" };
	return { kind: "found", host: { manager, ownerId: rootAgentOf(registry, agentId) } };
}
