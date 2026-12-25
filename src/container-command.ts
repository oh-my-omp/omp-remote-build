import { shQuote } from "./remote-files.ts";

export interface ContainerTarget {
	readonly ssh: string;
	readonly container: string;
	readonly shell: string;
	readonly workdir: string;
}

export const COMMANDS_PLACEHOLDER = "<commands>";

const DELIMITER = "CONTAINER_COMMANDS";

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

export const CONTAINER_COMMAND_RULES = [
	`- Replace only the \`${COMMANDS_PLACEHOLDER}\` line, with as many lines as you need. They run in the container's working directory. bash returns their output and the exit code of the last one; start with \`set -e\` to stop at the first failure.`,
	"- The lines are the container shell's standard input: give a program that reads standard input `</dev/null`, or it swallows the lines after it.",
	"- bash ends a call after 300 s unless you pass `timeout` (seconds, at most 3600): set it for installs, builds and test suites. A command cut off by that deadline or by cancelling can keep running in the container.",
].join("\n");

export function subagentGuide(target: ContainerTarget): string {
	return [
		`Run this worktree's project commands in its remote-build container ${target.container} (working directory ${target.workdir}) with bash, in exactly this form:`,
		"",
		"```",
		containerCommand(target),
		"```",
		"",
		CONTAINER_COMMAND_RULES,
		"- An error with `No such container` or `is not running` means the container is missing or stopped: call remote_env_init, then repeat the command.",
		"- Local edits reach the container before your next bash call; files created in the container are not copied back.",
		"- While the environment is being prepared a call waits. If it is refused because omp-remote-build timed out, the preparation is still going on: repeat the call.",
	].join("\n");
}
