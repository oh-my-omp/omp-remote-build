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

const TOOL_DOCS = {
	container_exec: {
		body: "Open a shell terminal in your remote-build container to run project commands.",
		topics: {
			sessions: {
				when: "before continuing, listing or ending container sessions",
				body: [
					"# Container sessions",
					"",
					"Every `container_exec` call starts a shell of its own in the container, with its own directory, variables, input and screen, as a terminal of omp-actual-terminal, and returns its `job_id` and `terminal_url`. Operate it by that `job_id` with the same tools as a terminal that `bash` opened with `pty: true`:",
					"",
					"- `terminal_steps` types lines, presses keys and waits; syntax: `help://terminal_steps/operations`.",
					"- `monitor` wakes you when matching output appears or the session ends; see `help://monitor/subscription`.",
					"- `set_on_exit` arms or disarms a wake for the end of the session.",
					"- `list_sessions` lists your open terminals, container sessions and local ones together.",
					"- `kill_session` ends the session.",
					"- `read term://<job_id>` shows its history and screen, also after it closed; every agent of the conversation can read it, only you can operate it.",
					"",
					"Container sessions and local terminals share one limit of 64 open terminals.",
					"",
					"A session closes when its shell ends (e.g. you type `exit`), when it is killed, and when the conversation ends, is switched or is branched. Everything started in it then ends in the container too, also under `nohup`, `setsid` or `sudo`. Only a program whose environment was cleared or overwritten, and whose parents in the session have all ended, keeps running, for example after `env -i server &` followed by `exit`. `remote_env_init` recreates the container, which also ends every open session.",
					"",
					"The container is yours alone and starts with the first `container_exec` when its image exists. See `help://remote_env_init/lifecycle` for when it is deleted.",
					"",
					"When the network to the build host drops, programs keep running in the container until the host's TCP connection times out, which can take hours.",
					"",
					"The session's `exit_code` is the container shell's; 255 also means that the ssh connection failed. For one command's exit code, run `echo $?` right after it.",
				].join("\n"),
			},
		},
	},
	remote_env_init: {
		body: "Prepare your build container for this worktree; call before using it and after dependency changes.",
		topics: {
			lifecycle: {
				when: "before the first call, or to know what a call replaces and returns",
				body: [
					"# What a call does",
					"",
					`1. Resolves the project image: the \`image\` configured in \`${CONFIG_PATH}\`, its \`dockerfile\`, or a detected \`.devcontainer/Dockerfile\` or \`Dockerfile\`; when none resolves, the preparer subagent writes \`${GENERATED_DOCKERFILE}\` first.`,
					"2. Builds the image only when its tag is missing: the tag is keyed by the Dockerfile's content, so an unchanged Dockerfile reuses the cached image.",
					"3. Recreates the container from the image, which ends every open container session and every command running in it.",
					"4. Runs the project's bootstrap command and returns a `key: value` report.",
					"",
					"# What the preparer's result means",
					"",
					"- `result: success`: the project's build and tests passed. The Dockerfile, bootstrap command and report are published into the worktree.",
					"- `result: partial`: the environment is usable and published in the same way, but the commands under `not_passed` did not pass for a reason outside it, such as a missing secret or a failing test in the code. Expect them to fail for you too.",
					"- `result: failed`: there is no usable environment. Nothing is published and the call fails, as it does when no candidate was built, or when the last build failed before `result: partial`.",
					"",
					"When a call fails after the preparer started, `preparer_history` gives the `history://` address with everything the preparer did; a session that is not saved (`--no-session`) has none.",
					"",
					"# How long the container lives",
					"",
					"Every agent has a container of its own, also when several work in one worktree. The main agent's is deleted when the conversation ends, is switched or is branched, a subagent's when it hands in its result, and either when omp quits or crashes. Programs still running in it end then, also those of a command handed to another agent.",
					"",
					"The next `container_exec`, or a subagent's next container command, makes it again from the image that exists; when the image is missing the call says so: call `remote_env_init`. Files in the working directory on the build host stay, except those of a subagent with an isolated worktree, whose synced copy is deleted with its container. Programs, and files elsewhere in the container, are gone.",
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
				when: "before building a candidate or reporting your result",
				body: [
					"# Candidate image flow",
					"",
					"Only the `remote-env-preparer` subagent can call this tool; every other agent calls `remote_env_init`.",
					"",
					"1. Each call builds the Dockerfile from an empty build context into a content-keyed `rb-project-<project-id>:<hash>` image.",
					"2. It recreates your container from that image, ending every open container session and every command running in it, and runs the bootstrap command when one is given.",
					"3. It keeps that Dockerfile and bootstrap as the latest candidate.",
					"",
					`Your final report's \`result\` decides whether the latest candidate is published to \`${GENERATED_DOCKERFILE}\` and \`${CONFIG_PATH}\`:`,
					"",
					"- `success`: the project builds and its tests pass in the container. Published.",
					"- `partial`: the environment is usable, but a command did not pass for a reason outside it; list it in `not_passed`. Published when your last call of this tool succeeded.",
					"- `failed`: there is no usable environment. Not published.",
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
