export type MemberKind = "function" | "object" | "string" | "number" | "boolean" | "present";

export type ProbeGap = { readonly member: string; readonly expected: MemberKind; readonly found: string };

export function probeMembers(target: object, expected: Readonly<Record<string, MemberKind>>): ProbeGap[] {
	const gaps: ProbeGap[] = [];
	for (const [member, kind] of Object.entries(expected)) {
		const value: unknown = Reflect.get(target, member);
		const found = value === null ? "null" : typeof value;
		const holds = kind === "present" ? value !== undefined : found === kind;
		if (!holds) gaps.push({ member, expected: kind, found });
	}
	return gaps;
}

export function describeProbeGaps(owner: string, gaps: readonly ProbeGap[]): string {
	return gaps.map((gap) => `${owner}.${gap.member}: expected ${gap.expected}, found ${gap.found}`).join("\n");
}
