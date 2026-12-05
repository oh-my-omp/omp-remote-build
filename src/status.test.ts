import { describe, expect, test } from "bun:test";
import { createRemoteBuildStatus, STATUS_KEY, type StatusUi } from "./status.ts";

type Write = readonly [string, string | undefined];

function recordingUi(): { readonly ui: StatusUi; readonly writes: Write[]; shown(): string | undefined } {
	const writes: Write[] = [];
	const ui: StatusUi = {
		setStatus(key, text) {
			writes.push([key, text]);
		},
	};
	return { ui, writes, shown: () => writes.at(-1)?.[1] };
}

describe("remote-build status", () => {
	test("init finishing while preparation still runs leaves the preparation status shown", () => {
		const status = createRemoteBuildStatus();
		const { ui, writes, shown } = recordingUi();
		const preparing = status.begin(ui, "preparing /w");
		const initializing = status.begin(ui, "init sync");
		initializing.update("init build");
		expect(shown()).toBe("init build");
		initializing.end();
		expect(shown()).toBe("preparing /w");
		preparing.end();
		expect(shown()).toBeUndefined();
		expect(writes.every(([key]) => key === STATUS_KEY)).toBe(true);
	});

	test("preparation finishing while init runs leaves the init status shown and its later phases visible", () => {
		const status = createRemoteBuildStatus();
		const { ui, shown } = recordingUi();
		const preparing = status.begin(ui, "preparing /w");
		const initializing = status.begin(ui, "init sync");
		preparing.end();
		expect(shown()).toBe("init sync");
		initializing.update("init deploy");
		expect(shown()).toBe("init deploy");
		initializing.end();
		expect(shown()).toBeUndefined();
	});

	test("a phase that already ended neither clears nor rewrites the status of a later phase", () => {
		const status = createRemoteBuildStatus();
		const { ui, shown } = recordingUi();
		const first = status.begin(ui, "init sync");
		first.end();
		const second = status.begin(ui, "preparing /w");
		first.update("init build");
		first.end();
		expect(shown()).toBe("preparing /w");
		second.end();
		expect(shown()).toBeUndefined();
	});

	test("an earlier phase's update does not replace the status of the phase that began after it", () => {
		const status = createRemoteBuildStatus();
		const { ui, shown } = recordingUi();
		const initializing = status.begin(ui, "init sync");
		const preparing = status.begin(ui, "preparing /w");
		initializing.update("init build");
		expect(shown()).toBe("preparing /w");
		preparing.end();
		expect(shown()).toBe("init build");
		initializing.end();
		expect(shown()).toBeUndefined();
	});
});
