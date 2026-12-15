import { CONFIG_PATH, GENERATED_DOCKERFILE } from "./config.ts";

interface ToolTopic {
	readonly when: string;
	readonly body: string;
}

interface ToolDoc {
	readonly body: string;
	readonly topics: Readonly<Record<string, ToolTopic>>;
}

const TOPIC_INDEX_HEADER = "Topics — read the one a call needs before making it:";

const exitCodes: ToolTopic = {
	when: "before relying on a command's exit status",
	body: [
		"# Exit codes",
		"",
		"A container PTY runs through the local `km` client, and km always exits 0: the transport's exit code belongs to the local client only, never to the command you ran.",
		"",
		"Read a command's exit code from the container shell output instead, e.g. run `echo $?` right after the command.",
	].join("\n"),
};

const TOOL_DOCS = {
	container_exec: {
		body: "Open an interactive shell PTY in this worktree's remote-build container to run project commands.",
		topics: {
			sessions: {
				when: "before continuing, listing or ending container sessions",
				body: [
					"# Container sessions",
					"",
					"Each `container_exec` call opens a new PTY in the container's shell and returns its session ID; a session belongs to the current worktree's environment.",
					"",
					"- Continue a session with `container_write_stdin`, or send one line with `write cterm://<id>` (Enter is appended unless the text ends in CR or LF).",
					"- `read cterm://` lists this environment's container sessions, including ended ones whose final output was not read yet.",
					"- `write cterm://<id>/kill` ends a session and returns its final screen.",
					"- `remote_env_init` and `remote_env_build_image` recreate the container, which ends every open session.",
				].join("\n"),
			},
			"exit-codes": exitCodes,
		},
	},
	container_write_stdin: {
		body: "Send input to a container PTY opened by container_exec, or poll its output.",
		topics: {
			input: {
				when: "before combining input kinds or polling a session",
				body: [
					"# Input and polling",
					"",
					"- `text`, `special_key` and `enter` combine in one call and are written in that order.",
					"- `raw_base64` sends raw bytes on its own and cannot be combined with the other input kinds.",
					"- Omit every input to poll: the call only collects the screen within the attachment window.",
					"- One line of input can also be sent with `write cterm://<id>`.",
				].join("\n"),
			},
			"exit-codes": exitCodes,
		},
	},
	remote_env_init: {
		body: "Prepare this worktree's build container; call before container_exec and after dependency changes.",
		topics: {
			lifecycle: {
				when: "before the first call, or to know what a call replaces and returns",
				body: [
					"# What a call does",
					"",
					`1. Resolves the project image: the \`image\` configured in \`${CONFIG_PATH}\`, its \`dockerfile\`, or a detected \`.devcontainer/Dockerfile\` or \`Dockerfile\`; when none resolves, the preparer subagent writes \`${GENERATED_DOCKERFILE}\` first.`,
					"2. Builds the image only when its tag is missing: the tag is keyed by the Dockerfile's content, so an unchanged Dockerfile reuses the cached image.",
					"3. Recreates the container from the image, which ends every open container session.",
					"4. Runs the project's bootstrap command and returns a `key: value` report.",
				].join("\n"),
			},
			dependencies: {
				when: "after changing dependencies or the Dockerfile",
				body: [
					"# After dependency changes",
					"",
					"Local edits sync one-way into the container's working directory after each tool call; files created in the container are not copied back.",
					"",
					"- Edited Dockerfile: call again; the new content gets a new image tag and is built.",
					'- Unchanged Dockerfile that must be rebuilt anyway: call with `rebuild: "image"`.',
					`- Preparer-generated \`${GENERATED_DOCKERFILE}\` out of date: call with \`rebuild: "prepare"\` to run the preparer again; it is refused for a configured \`image\` or a hand-written Dockerfile.`,
				].join("\n"),
			},
		},
	},
	remote_env_build_image: {
		body: "Preparer-only: build and try a candidate project image; other agents use remote_env_init.",
		topics: {
			candidate: {
				when: "before building a candidate or reporting success",
				body: [
					"# Candidate image flow",
					"",
					"Only the `remote-env-preparer` subagent can call this tool; every other agent calls `remote_env_init`.",
					"",
					"1. Each call builds the Dockerfile from an empty build context into a content-keyed `rb-project-<project-id>:<hash>` image.",
					"2. It recreates this worktree's container from that image, ending open container sessions, and runs the bootstrap command when one is given.",
					"3. It keeps that Dockerfile and bootstrap as the latest candidate.",
					"",
					`The latest candidate is published to \`${GENERATED_DOCKERFILE}\` and \`${CONFIG_PATH}\` only when your final report has \`result: success\`; report that only after the project builds and its tests pass in the container.`,
				].join("\n"),
			},
		},
	},
} as const satisfies Readonly<Record<string, ToolDoc>>;

type PluginToolName = keyof typeof TOOL_DOCS;

export function toolDescription(name: PluginToolName): string {
	const doc: ToolDoc = TOOL_DOCS[name];
	const index = Object.entries(doc.topics).map(([topic, entry]) => `- \`help://${name}/${topic}\` — ${entry.when}`);
	return index.length === 0 ? doc.body : [doc.body, "", TOPIC_INDEX_HEADER, ...index].join("\n");
}

export function toolDocTopics(name: PluginToolName): Readonly<Record<string, string>> {
	const doc: ToolDoc = TOOL_DOCS[name];
	return Object.fromEntries(Object.entries(doc.topics).map(([topic, entry]) => [topic, entry.body]));
}
