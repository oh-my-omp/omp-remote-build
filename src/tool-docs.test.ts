import { afterEach, beforeEach, expect, test } from "bun:test";
import { InternalUrlRouter, parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { stubExtensionApi } from "../omomp-shared/host-stub.ts";
import { registerContainerTools } from "./container-tools.ts";
import type { PreparedEnv } from "./types.ts";

beforeEach(() => {
	InternalUrlRouter.resetForTests();
});

afterEach(() => {
	InternalUrlRouter.resetForTests();
});

test("cterm:// registers conditionally without promptDoc and lists empty sessions", async () => {
	const registered: Array<{ name: string; loadMode?: string }> = [];
	const pi = stubExtensionApi({
		registerTool: (tool) => {
			registered.push(tool);
		},
		on: () => {},
	});

	registerContainerTools(pi, async (cwd) => ({
		root: cwd,
		id: "test-env" as PreparedEnv["id"],
		container: "rb-test",
		remotePath: "/srv/remote-build/test",
		mutagenSession: "rb-test",
		host: {
			ssh: "stub-host",
			remoteRoot: "/srv/remote-build",
			komodo: { endpoint: "stub", server: "stub-server", endpointsDir: "/tmp/komodo-endpoints" },
			bin: { km: "km", mutagen: "mutagen", baoExec: "bao-exec" },
		},
		config: {
			workdir: "/workspace",
			shell: "bash",
			ignore: [],
			include: [],
			env: {},
			volumes: [],
			imageSource: { kind: "configured", image: "img:test" },
			bootstrap: null,
			containerFiles: {},
		},
	}));

	expect(registered.map((tool) => tool.name).sort()).toEqual(["container_exec", "container_write_stdin"]);
	for (const tool of registered) {
		expect(tool.loadMode).toBe("essential");
	}

	const router = InternalUrlRouter.instance();
	const handler = router.getHandler("cterm");
	expect(handler).toBeDefined();
	expect(handler?.promptDoc).toBeUndefined();
	expect(handler?.spec.write?.via).toBe("handler");
	expect(handler?.spec.write?.cancels?.(parseInternalUrl("cterm://1/kill"))).toBe(true);
	expect(handler?.spec.write?.cancels?.(parseInternalUrl("cterm://1"))).toBe(false);

	const listing = await router.resolve("cterm://", { cwd: "/tmp/worktree" });
	expect(listing.content).toContain("[]");
	expect(listing.content).toContain("km always exits 0");
	await expect(router.resolve("cterm://1/kill", { cwd: "/tmp/worktree" })).rejects.toThrow(/write-only/);
	await expect(router.write("cterm://999", "echo hi", { cwd: "/tmp/worktree" })).rejects.toThrow(/Unknown container session 999/);
});
