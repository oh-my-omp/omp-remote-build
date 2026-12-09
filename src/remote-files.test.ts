import { afterAll, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flush } from "./mutagen.ts";
import { shQuote } from "./remote-files.ts";
import { run } from "./run.ts";
import type { HostConfig } from "./types.ts";

type DescriptorRecord = {
	readonly label: string;
	readonly kind: "file" | "device" | "stream";
	readonly dev: string;
	readonly ino: string;
};

const dir = mkdtempSync(join(tmpdir(), "rb-remote-files-"));
const bin = join(dir, "bin");
const remote = join(dir, "remote");
const descriptorLog = join(dir, "descriptors.log");
const probe = join(bin, "probe.mjs");
const LOAD = 256 * 1024;

const CLASSIFY = (fd: number, label: string) =>
	`${shQuote(process.execPath)} ${shQuote(probe)} ${fd} ${shQuote(label)} ${shQuote(descriptorLog)}`;

function script(name: string, body: string): string {
	const path = join(bin, name);
	writeFileSync(path, `#!/bin/sh\n${body}\n`);
	chmodSync(path, 0o755);
	return path;
}

mkdirSync(bin, { recursive: true });
writeFileSync(
	probe,
	[
		`import { appendFileSync, fstatSync } from "node:fs";`,
		`const [, , fd, label, log] = process.argv;`,
		`const st = fstatSync(Number(fd), { bigint: true });`,
		`const kind = st.isFile() ? "file" : st.isCharacterDevice() ? "device" : "stream";`,
		`appendFileSync(log, JSON.stringify({ label, kind, dev: st.dev.toString(), ino: st.ino.toString() }) + "\\n");`,
	].join("\n"),
);
script("ssh", `${CLASSIFY(0, "ssh stdin")}\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec sh -c "$*"`);
const mutagen = script("mutagen", `${CLASSIFY(1, "mutagen stdout")}\nhead -c ${LOAD} /dev/zero`);

const host: HostConfig = {
	ssh: "stub-host",
	remoteRoot: remote,
	komodo: { endpoint: "stub", server: "stub-server", endpointsDir: dir },
	bin: { km: "km", mutagen, baoExec: "bao-exec" },
};

const SSH_CHILD = `
const files = await import(process.env.RB_REMOTE_FILES);
const host = JSON.parse(process.env.RB_HOST);
const [op, path, arg] = JSON.parse(process.env.RB_OP);
try {
	let value;
	if (op === "write-file") value = await files.writeRemoteFile(host, path, { kind: "file", path: arg });
	else if (op === "write-bytes") value = await files.writeRemoteFile(host, path, { kind: "bytes", bytes: await Bun.file(arg).bytes() });
	else if (op === "write-text") value = await files.writeRemoteFile(host, path, arg);
	else if (op === "read") value = await files.readRemoteFile(host, path);
	else value = await files.removeRemoteDir(host, path);
	console.log(JSON.stringify({ kind: "ok", value: value ?? null }));
} catch (error) {
	console.log(JSON.stringify({ kind: "error", code: error.code ?? null, diagnostic: error.diagnostic?.kind ?? null }));
}`;

type SshOp = readonly ["write-file" | "write-bytes" | "write-text", string, string] | readonly ["read" | "remove", string];

async function overSsh(op: SshOp): Promise<unknown> {
	const child = Bun.spawn([process.execPath, "-e", SSH_CHILD], {
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			RB_REMOTE_FILES: join(import.meta.dir, "remote-files.ts"),
			RB_HOST: JSON.stringify(host),
			RB_OP: JSON.stringify(op),
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
	if (code !== 0) throw new Error(`ssh harness exited ${code}: ${stderr}`);
	return JSON.parse(stdout);
}

function descriptors(): DescriptorRecord[] {
	if (!existsSync(descriptorLog)) return [];
	return readFileSync(descriptorLog, "utf8")
		.split("\n")
		.filter((line) => line !== "")
		.map((line) => JSON.parse(line) as DescriptorRecord);
}

beforeEach(() => {
	rmSync(descriptorLog, { force: true });
});

afterAll(() => {
	rmSync(dir, { recursive: true, force: true });
});

test("a container file reaches the host byte for byte through ssh's stdin backed by the source file descriptor, while buffered bytes do not", async () => {
	const source = join(dir, "source.bin");
	const bytes = new Uint8Array(LOAD).map((_, index) => (index * 2654435761) >>> 24);
	writeFileSync(source, bytes);
	const sourceStat = statSync(source, { bigint: true });
	const sourceIdentity = { dev: sourceStat.dev.toString(), ino: sourceStat.ino.toString() };
	const target = join(remote, "env", "secrets", "big.bin");

	expect(await overSsh(["write-file", target, source])).toEqual({ kind: "ok", value: null });
	expect(new Uint8Array(readFileSync(target))).toEqual(bytes);
	expect(descriptors()).toEqual([{ label: "ssh stdin", kind: "file", ...sourceIdentity }]);

	rmSync(descriptorLog);
	const bufferedTarget = join(remote, "env", "buffered.bin");
	expect(await overSsh(["write-bytes", bufferedTarget, source])).toEqual({ kind: "ok", value: null });
	expect(new Uint8Array(readFileSync(bufferedTarget))).toEqual(bytes);
	const buffered = descriptors();
	expect(buffered).toHaveLength(1);
	expect(buffered[0]?.label).toBe("ssh stdin");
	expect({ dev: buffered[0]?.dev, ino: buffered[0]?.ino }).not.toEqual(sourceIdentity);
});

test("mutagen flush sends its stdout to a device the plugin never drains, while captured output is streamed", async () => {
	await flush(host, "sync_stub");
	expect(descriptors().map(({ label, kind }) => `${label} ${kind}`)).toEqual(["mutagen stdout device"]);

	rmSync(descriptorLog);
	expect(await run([mutagen, "sync", "flush", "sync_stub"])).toHaveLength(LOAD);
	expect(descriptors().map(({ label, kind }) => `${label} ${kind}`)).toEqual(["mutagen stdout stream"]);
});

test("a missing container file source rejects before ssh runs and creates no target", async () => {
	const target = join(remote, "env", "secrets", "missing.bin");
	expect(await overSsh(["write-file", target, join(dir, "missing.bin")])).toEqual({ kind: "error", code: "ENOENT", diagnostic: null });
	expect(descriptors()).toEqual([]);
	expect(existsSync(target)).toBe(false);
});

test("remote text round-trips through ssh, a removed directory reads as absent, and a failing remote command reports its exit", async () => {
	const envDir = join(remote, "text-env");
	const target = join(envDir, "conf", "a.txt");
	expect(await overSsh(["write-text", target, "héllo\n"])).toEqual({ kind: "ok", value: null });
	expect(await overSsh(["read", target])).toEqual({ kind: "ok", value: "héllo\n" });
	expect(await overSsh(["remove", envDir])).toEqual({ kind: "ok", value: null });
	expect(await overSsh(["read", target])).toEqual({ kind: "ok", value: null });
	expect(await overSsh(["write-text", "/dev/null/x/y", "z"])).toEqual({ kind: "error", code: null, diagnostic: "command-exit" });
});
