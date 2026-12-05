import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent";

export const STATUS_KEY = "remote-build";

export type StatusUi = Pick<ExtensionUIContext, "setStatus">;

export type StatusLease = {
	update(text: string): void;
	end(): void;
};

export type RemoteBuildStatus = {
	begin(ui: StatusUi, text: string): StatusLease;
};

type Entry = { text: string };

export function createRemoteBuildStatus(): RemoteBuildStatus {
	const active = new Map<StatusUi, Entry[]>();
	const show = (ui: StatusUi): void => {
		ui.setStatus(STATUS_KEY, active.get(ui)?.at(-1)?.text);
	};
	return {
		begin(ui, text) {
			const entry: Entry = { text };
			const entries = active.get(ui) ?? [];
			entries.push(entry);
			active.set(ui, entries);
			show(ui);
			return {
				update(next) {
					if (!entries.includes(entry)) return;
					entry.text = next;
					show(ui);
				},
				end() {
					const at = entries.indexOf(entry);
					if (at === -1) return;
					entries.splice(at, 1);
					if (entries.length === 0) active.delete(ui);
					show(ui);
				},
			};
		},
	};
}
