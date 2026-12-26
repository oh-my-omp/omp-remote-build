import { RemoteBuildError } from "./diagnostics.ts";
import { shQuote } from "./remote-files.ts";
import type { HostConfig } from "./types.ts";

const HELD = /^rb-held (.*)\n/m;

export interface MountedCopy {
	readonly path: string;
	readonly bootstrapKey: string | null;
}

export function bootstrapMarkOf(copy: string): string {
	return `${copy}.bootstrap`;
}

export interface Hold {
	readonly bootstrapped: boolean;
	readonly closed: Promise<void>;
	say(word: "deploying" | "settled" | "bootstrapped"): void;
	close(): void;
}

export function holdLabel(id: string): string {
	return `rb-hold=${id}`;
}

function holdScript(container: string, id: string, copy: MountedCopy | null): string {
	const name = shQuote(container);
	const mark = copy === null ? "/dev/null" : shQuote(bootstrapMarkOf(copy.path));
	return [
		"trap '' HUP PIPE",
		`held() { docker ps -aq --filter ${shQuote(`label=${holdLabel(id)}`)}; }`,
		`docker rm -f ${name} >/dev/null 2>&1`,
		`echo "rb-held $(cat ${mark} 2>/dev/null)"`,
		"state=idle",
		`while read -r word; do case $word in bootstrapped) echo ${shQuote(copy?.bootstrapKey ?? "")} > ${mark} ;; *) state=$word ;; esac; done`,
		`if [ $state = deploying ]; then tries=0; until [ -n "$(held)" ] || [ $tries -ge 1200 ]; do tries=$((tries+1)); sleep 0.5; done; fi`,
		"ids=$(held)",
		'[ -z "$ids" ] || docker rm -f $ids >/dev/null 2>&1',
		...(copy === null ? [] : [`[ $state != deploying ] || rmdir ${shQuote(copy.path)} 2>/dev/null`]),
	].join("\n");
}

export async function openHold(host: HostConfig, container: string, id: string, copy: MountedCopy | null): Promise<Hold> {
	const client = Bun.spawn(
		[
			"ssh",
			...["-o", "BatchMode=yes"],
			...["-o", "ControlPath=none"],
			...["-o", "ServerAliveInterval=15"],
			host.ssh,
			`sh -c ${shQuote(holdScript(container, id, copy))}`,
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const stderr = new Response(client.stderr).text();
	const decoder = new TextDecoder();
	let greeting = "";
	const reader = client.stdout.getReader();
	while (!HELD.test(greeting)) {
		const { done, value } = await reader.read();
		if (done) {
			const code = await client.exited;
			throw new RemoteBuildError({ kind: "command-exit", command: `ssh ${host.ssh}`, code, output: (await stderr).trim() });
		}
		greeting += decoder.decode(value, { stream: true });
	}
	client.unref();
	return {
		bootstrapped: copy !== null && copy.bootstrapKey === HELD.exec(greeting)?.[1],
		closed: client.exited.then(() => {}),
		say: (word) => {
			client.stdin.write(`${word}\n`);
			void Promise.resolve(client.stdin.flush()).catch(() => {});
		},
		close: () => {
			void Promise.resolve(client.stdin.end()).catch(() => {});
		},
	};
}
