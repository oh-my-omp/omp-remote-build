import { shQuote } from "./remote-files.ts";
import type { PreparedEnv } from "./types.ts";

export interface ContainerTarget {
	readonly ssh: string;
	readonly container: string;
	readonly shell: string;
	readonly workdir: string;
}

export function containerTarget({ container, config, host }: PreparedEnv): ContainerTarget {
	return { ssh: host.ssh, container, shell: config.shell, workdir: config.workdir };
}

export const COMMANDS_PLACEHOLDER = "<commands>";

const DELIMITER = "CONTAINER_COMMANDS";

const END_TERMINAL_PROCESSES = [
	"tree() { for p; do echo $p; tree $(cat /proc/$p/task/*/children 2>/dev/null); done; }",
	`while pids=$(grep -lzxF "RB_TERMINAL=$1" /proc/[0-9]*/environ 2>/dev/null | cut -d/ -f3); [ -n "$pids" ]`,
	"do pids=$(tree $pids)",
	"kill -HUP $pids 2>/dev/null",
	"sleep 1",
	"kill -KILL $(tree $pids) 2>/dev/null",
	"done",
].join("; ");

const PLAIN_WORD = /^[\w@%+:,./][\w@%+:,./-]*$/;

function shellWord(word: string): string {
	return PLAIN_WORD.test(word) ? word : shQuote(word);
}

export function containerCommand(target: ContainerTarget): string {
	const shell = shellWord(shellWord(target.shell));
	return [
		`ssh -o BatchMode=yes ${shellWord(target.ssh)} docker exec -i ${target.container} ${shell} -s <<'${DELIMITER}'`,
		COMMANDS_PLACEHOLDER,
		DELIMITER,
	].join("\n");
}

export function containerTerminal(target: ContainerTarget, id: string): readonly string[] {
	const session = [
		"trap : HUP",
		`docker exec -it --detach-keys=ctrl-^,ctrl-^ -e RB_TERMINAL=${id} ${target.container} ${shellWord(target.shell)}`,
		"code=$?",
		`docker exec -u 0 --privileged ${target.container} sh -c ${shQuote(END_TERMINAL_PROCESSES)} sh ${id} </dev/null >/dev/null 2>&1`,
		"exit $code",
	].join("; ");
	return [
		"ssh",
		"-tt",
		...["-e", "none"],
		...["-o", "BatchMode=yes"],
		...["-o", "ControlPath=none"],
		...["-o", "LogLevel=ERROR"],
		target.ssh,
		`sh -c ${shQuote(session)}`,
	];
}

export const CONTAINER_COMMAND_RULES = [
	`- Replace only the \`${COMMANDS_PLACEHOLDER}\` line, with as many lines as you need. They run in the container's working directory. bash returns their output and the exit code of the last one; start with \`set -e\` to stop at the first failure.`,
	"- A command still running after 60 s returns a job ID first; its output and exit code follow when it ends, so wait for them before relying on the result.",
	"- The lines are the container shell's standard input: give a program that reads standard input `</dev/null`, or it swallows the lines after it.",
	"- bash ends the command after 300 s, also in the background, unless you pass `timeout` (seconds, at most 3600): set it for installs, builds and test suites. A command cut off by that deadline or by cancelling can keep running in the container.",
].join("\n");

export interface GuideOptions {
	readonly prepareTool: "remote_env_init" | "remote_env_build_image";
	readonly hostCopy: "kept" | "deleted";
}

export function subagentGuide(target: ContainerTarget, { prepareTool, hostCopy }: GuideOptions): string {
	return [
		`Run this worktree's project commands in your own remote-build container ${target.container} (working directory ${target.workdir}) with bash, in exactly this form:`,
		"",
		"```",
		containerCommand(target),
		"```",
		"",
		CONTAINER_COMMAND_RULES,
		`- Only you use this container. It starts with your first command, or with a call of ${prepareTool}, and is deleted when you hand in your result: finish what runs in it first. A command still running then, also one handed to another agent, ends with it.`,
		hostCopy === "kept"
			? "- If you are woken later, your next command makes it again from its image. Files in the working directory are still there; programs and files elsewhere are gone."
			: "- If you are woken later, your next command syncs the worktree again and makes the container again from its image. Files that existed only in the container, also in its working directory, are gone.",
		`- An error with \`No such container\` or \`is not running\`, or a refusal because the image is missing: call ${prepareTool}, then repeat the command.`,
		"- Local edits reach the container before your next bash call; files created in the container are not copied back.",
		"- While the environment is being prepared a call waits. If it is refused because omp-remote-build timed out, the preparation is still going on: repeat the call.",
	].join("\n");
}
