import path from "node:path";
import type { Api, Message, Model, Context as ModelContext } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { Settings } from "@oh-my-pi/pi-coding-agent";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { COMMANDS_PLACEHOLDER } from "../src/container-command.ts";

const PROVIDER = "scriptedproof";
const API = "scriptedproof-mock";
const MODEL = "scripted";

export const SCRIPTED_MODEL = `${PROVIDER}/${MODEL}`;

export type Script = (turn: number, context: ModelContext) => MockResponse | Promise<MockResponse>;

export interface ScriptedModel {
	readonly registry: ModelRegistry;
	readonly model: Model<Api> | undefined;
	readonly turns: () => number;
	unregister(): void;
}

export async function scriptModel(dir: string, settings: Settings, script: Script): Promise<ScriptedModel> {
	const registry = new ModelRegistry(await AuthStorage.create(":memory:"), path.join(dir, "models.yml"), {
		ignoreLocalModelConfig: true,
		cacheDbPath: path.join(dir, "models.db"),
		settings,
	});
	let turns = 0;
	const mock = createMockModel({ id: MODEL, provider: PROVIDER, handler: (context: ModelContext) => script(++turns, context) });
	registerCustomApi(API, (model, context, options) => mock.stream(model, context, options), API);
	registry.registerProvider(PROVIDER, {
		api: API,
		baseUrl: "mock://",
		apiKey: "test-key",
		models: [
			{
				id: MODEL,
				name: "Scripted Model",
				api: API,
				input: ["text"],
				supportsTools: true,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			},
		],
	});
	return { registry, model: registry.find(PROVIDER, MODEL), turns: () => turns, unregister: () => unregisterCustomApis(API) };
}

export function call(name: string, params: Readonly<Record<string, unknown>>): MockResponse {
	return { content: [{ type: "toolCall", name, arguments: params }] };
}

function messageText(message: Message | undefined): string {
	if (message === undefined || message.role === "assistant") return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map((block) => (block.type === "text" ? block.text : "")).join("\n");
}

export function lastResult(context: ModelContext, toolName: string): string {
	return messageText(context.messages.findLast((message) => message.role === "toolResult" && message.toolName === toolName));
}

export function conversationText(context: ModelContext): string {
	return context.messages.map(messageText).join("\n");
}

export function offeredTools(context: ModelContext): readonly string[] {
	return (context.tools ?? []).map((tool) => tool.name);
}

export function toldCommands(context: ModelContext): readonly string[] {
	return context.messages.flatMap((message) =>
		Array.from(messageText(message).matchAll(/^```\n(ssh [\s\S]*?)\n```$/gm), (match) => match[1] ?? ""),
	);
}

export function runTold(context: ModelContext, commands: string, params: Readonly<Record<string, unknown>> = {}): MockResponse {
	const told = toldCommands(context).at(-1);
	if (told === undefined) throw new Error("the model was told no container command");
	return call("bash", { command: told.replace(COMMANDS_PLACEHOLDER, () => commands), ...params });
}
