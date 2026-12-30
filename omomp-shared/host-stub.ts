import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";

export class UnstubbedHostMember extends Error {
	readonly owner: string;
	readonly member: string;

	constructor(owner: string, member: string) {
		super(`${owner}.${member} is not stubbed; pass it in the members the stub is built from`);
		this.name = "UnstubbedHostMember";
		this.owner = owner;
		this.member = member;
	}
}

function required<Host, Key extends keyof Host>(owner: string, members: Partial<Host>, key: Key & string): Host[Key] {
	const value = members[key];
	if (value === undefined) throw new UnstubbedHostMember(owner, key);
	return value;
}

export function stubExtensionApi<Key extends keyof ExtensionAPI>(members: Pick<ExtensionAPI, Key>): ExtensionAPI {
	const given: Partial<ExtensionAPI> = members;
	const take = <Member extends keyof ExtensionAPI>(key: Member & string): ExtensionAPI[Member] => required("ExtensionAPI", given, key);
	return {
		get supportsFinalToolCall() {
			return given.supportsFinalToolCall;
		},
		get logger() {
			return take("logger");
		},
		get typebox() {
			return take("typebox");
		},
		get arktype() {
			return take("arktype");
		},
		get zod() {
			return take("zod");
		},
		get pi() {
			return take("pi");
		},
		get on() {
			return take("on");
		},
		get registerTool() {
			return take("registerTool");
		},
		get registerFileWriteFallback() {
			return take("registerFileWriteFallback");
		},
		get registerFileDeleteFallback() {
			return take("registerFileDeleteFallback");
		},
		get registerCommand() {
			return take("registerCommand");
		},
		get registerShortcut() {
			return take("registerShortcut");
		},
		get getShortcutConflict() {
			return take("getShortcutConflict");
		},
		get registerFlag() {
			return take("registerFlag");
		},
		get setLabel() {
			return take("setLabel");
		},
		get getFlag() {
			return take("getFlag");
		},
		get registerMessageRenderer() {
			return take("registerMessageRenderer");
		},
		get registerAssistantThinkingRenderer() {
			return take("registerAssistantThinkingRenderer");
		},
		get registerAssistantTextRenderer() {
			return take("registerAssistantTextRenderer");
		},
		get registerTranscriptPresenter() {
			return take("registerTranscriptPresenter");
		},
		get registerLinkScheme() {
			return take("registerLinkScheme");
		},
		get registerComposerShape() {
			return take("registerComposerShape");
		},
		get registerTodoBackend() {
			return take("registerTodoBackend");
		},
		get sendMessage() {
			return take("sendMessage");
		},
		get sendUserMessage() {
			return take("sendUserMessage");
		},
		get appendEntry() {
			return take("appendEntry");
		},
		get exec() {
			return take("exec");
		},
		get getActiveTools() {
			return take("getActiveTools");
		},
		get getAllTools() {
			return take("getAllTools");
		},
		get setActiveTools() {
			return take("setActiveTools");
		},
		get getCommands() {
			return take("getCommands");
		},
		get setModel() {
			return take("setModel");
		},
		get getThinkingLevel() {
			return take("getThinkingLevel");
		},
		get setThinkingLevel() {
			return take("setThinkingLevel");
		},
		get getServiceTiers() {
			return take("getServiceTiers");
		},
		get setServiceTier() {
			return take("setServiceTier");
		},
		get getSessionName() {
			return take("getSessionName");
		},
		get setSessionName() {
			return take("setSessionName");
		},
		get registerProvider() {
			return take("registerProvider");
		},
		get unregisterProvider() {
			return take("unregisterProvider");
		},
		get supportsCatalogRule() {
			return take("supportsCatalogRule");
		},
		get events() {
			return take("events");
		},
	};
}

export function stubExtensionContext<Key extends keyof ExtensionContext>(members: Pick<ExtensionContext, Key>): ExtensionContext {
	const given: Partial<ExtensionContext> = members;
	const take = <Member extends keyof ExtensionContext>(key: Member & string): ExtensionContext[Member] =>
		required("ExtensionContext", given, key);
	return {
		get getApprovalMode() {
			return take("getApprovalMode");
		},
		get ui() {
			return take("ui");
		},
		get mode() {
			return take("mode");
		},
		get getContextUsage() {
			return take("getContextUsage");
		},
		get getContextBreakdown() {
			return take("getContextBreakdown");
		},
		get getAsyncJobSnapshot() {
			return take("getAsyncJobSnapshot");
		},
		get cancelAsyncJob() {
			return take("cancelAsyncJob");
		},
		get compact() {
			return take("compact");
		},
		get hasUI() {
			return take("hasUI");
		},
		get cwd() {
			return take("cwd");
		},
		get sessionManager() {
			return take("sessionManager");
		},
		get modelRegistry() {
			return take("modelRegistry");
		},
		get localProtocolOptions() {
			return given.localProtocolOptions;
		},
		get model() {
			return "model" in given ? given.model : take("model");
		},
		get models() {
			return take("models");
		},
		get isIdle() {
			return take("isIdle");
		},
		get abort() {
			return take("abort");
		},
		get hasPendingMessages() {
			return take("hasPendingMessages");
		},
		get shutdown() {
			return take("shutdown");
		},
		get resolvePlanReview() {
			return take("resolvePlanReview");
		},
		get getPendingPlanReview() {
			return take("getPendingPlanReview");
		},
		get resolveToolApproval() {
			return take("resolveToolApproval");
		},
		get getPendingToolApprovals() {
			return take("getPendingToolApprovals");
		},
		get openPlanReview() {
			return take("openPlanReview");
		},
		get sessionModes() {
			return given.sessionModes;
		},
		get agent() {
			return take("agent");
		},
		get isProjectTrusted() {
			return take("isProjectTrusted");
		},
		get getSystemPrompt() {
			return take("getSystemPrompt");
		},
		get skills() {
			return take("skills");
		},
		get hideSkill() {
			return take("hideSkill");
		},
		get unhideSkill() {
			return take("unhideSkill");
		},
		get runEphemeralTurn() {
			return given.runEphemeralTurn;
		},
		get startLive() {
			return given.startLive;
		},
		get startAsyncJob() {
			return given.startAsyncJob;
		},
		get startAgent() {
			return given.startAgent;
		},
		get memory() {
			return given.memory;
		},
		get annotations() {
			return take("annotations");
		},
		get setInterval() {
			return take("setInterval");
		},
		get setTimeout() {
			return take("setTimeout");
		},
		get clearTimer() {
			return take("clearTimer");
		},
		get addAdditionalContext() {
			return given.addAdditionalContext;
		},
		get toolContext() {
			return given.toolContext;
		},
		get invokeTool() {
			return given.invokeTool;
		},
	};
}
