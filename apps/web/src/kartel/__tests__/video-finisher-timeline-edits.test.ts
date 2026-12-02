import { describe, expect, test } from "bun:test";
import { VIDEO_FINISHER_HOST_MESSAGE_TYPES } from "../video-finisher-protocol";
import { applyKartelTimelineEdits, kartelFadeKeys, kartelFadeOf, kartelLaneMix, kartelStemRole, normalizedTimelineEdits } from "../video-finisher-timeline-edits";
import { mediaTimeFromSeconds } from "@/wasm";
import type { SceneTracks } from "@/timeline/types";

describe("RS-067 timeline edits from Studio", () => {
	test("an active Solo mix refuses edits before touching the timeline", () => {
		const tracks: SceneTracks = { overlay: [], main: { id: "main", name: "Video", type: "video", elements: [], muted: true, hidden: false, kartelSolo: { selected: true, originalMuted: true } }, audio: [] };
		const unexpectedWrite = () => { throw new Error("Solo guard allowed a timeline write"); };
		const editor = { scenes: { getActiveScene: () => ({ tracks }) }, timeline: { updateTracks: unexpectedWrite }, command: { execute: unexpectedWrite, isRippleEnabled: false } };
		expect(() => applyKartelTimelineEdits({ editor, edits: [{ kind: "mute", role: "background", muted: false }] })).toThrow("Turn Solo off");
	});
	test("the host may switch layout and apply or undo edits", () => {
		for (const type of ["SET_LAYOUT", "APPLY_EDITS", "UNDO_EDITS"] as const) {
			expect(VIDEO_FINISHER_HOST_MESSAGE_TYPES).toContain(type);
		}
	});

	test("a valid list passes through with bounded values", () => {
		const edits = normalizedTimelineEdits([
			{ kind: "ripple_delete", startSeconds: 2.65, endSeconds: 3.88 },
			{ kind: "duck", role: "background", db: -9, rampSeconds: 5, regions: [{ startSeconds: 0.3, endSeconds: 2.3 }] },
			{ kind: "level", role: "dialogue", deltaDb: 3 },
			{ kind: "mute", role: "background", muted: true },
			{ kind: "remove_take", mediaIdPrefix: "kartel-repair-repair-1" },
		]);
		expect(edits).not.toBeNull();
		expect(edits?.[1]).toEqual({ kind: "duck", role: "background", db: -9, rampSeconds: 1, regions: [{ startSeconds: 0.3, endSeconds: 2.3 }] });
	});

	test("anything the editor would not run is refused whole", () => {
		expect(normalizedTimelineEdits([])).toBeNull();
		for (const region of [null, undefined, [], 7, "invalid"]) {
			expect(normalizedTimelineEdits([{ kind: "duck", role: "background", db: -9, regions: [region] }])).toBeNull();
		}
		expect(normalizedTimelineEdits([{ kind: "ripple_delete", startSeconds: 2, endSeconds: 2.01 }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "duck", role: "dialogue", db: -9, regions: [{ startSeconds: 0, endSeconds: 1 }] }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "duck", role: "background", db: 3, regions: [{ startSeconds: 0, endSeconds: 1 }] }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "level", role: "original", deltaDb: 3 }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "remove_take", mediaIdPrefix: "kartel-stem-dialogue-x" }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "mute", role: "background", muted: true }, { kind: "delete_everything" }])).toBeNull();
	});

	test("separated tracks are known by their stem media id", () => {
		expect(kartelStemRole("kartel-stem-dialogue-a-b")).toBe("dialogue");
		expect(kartelStemRole("kartel-stem-background-a-b")).toBe("background");
		expect(kartelStemRole("kartel-repair-x")).toBeNull();
	});
});

describe("RS-1060 lane fades and the lane mix Studio reads", () => {
	const time = (seconds: number) => mediaTimeFromSeconds({ seconds });
	const key = (id: string, at: number, value: number) => ({ id, time: time(at), value, segmentToNext: "linear", tangentMode: "auto" });
	const clip = (id: string, start: number, length: number, volume: number, keys: ReturnType<typeof key>[] = []) => ({
		id, type: "audio", mediaId: `kartel-stem-background-${id}`, startTime: time(start), duration: time(length), params: { volume },
		...(keys.length ? { animations: { volume: { keys, extrapolation: { before: "hold", after: "hold" } } } } : {}),
	});
	const track = (id: string, elements: unknown[], extra: Record<string, unknown> = {}) => ({ id, name: id, type: "audio", muted: false, elements, ...extra });

	test("a fade is one edge of one role, 0 to 5 seconds", () => {
		expect(normalizedTimelineEdits([{ kind: "fade", role: "background", edge: "in", seconds: 0.5 }])).toEqual([{ kind: "fade", role: "background", edge: "in", seconds: 0.5 }]);
		expect(normalizedTimelineEdits([{ kind: "fade", role: "effects", edge: "out", seconds: 0 }])).toEqual([{ kind: "fade", role: "effects", edge: "out", seconds: 0 }]);
		expect(normalizedTimelineEdits([{ kind: "fade", role: "original", edge: "in", seconds: 0.5 }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "fade", role: "dialogue", edge: "middle", seconds: 0.5 }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "fade", role: "dialogue", edge: "in", seconds: 6 }])).toBeNull();
		expect(normalizedTimelineEdits([{ kind: "fade", role: "dialogue", edge: "in", seconds: -1 }])).toBeNull();
	});

	test("a fade's keys go silent at the clip's edge and reach the clip's level inside it", () => {
		const element = clip("m", 0, 15, -6) as never;
		expect(kartelFadeKeys({ element, edge: "in", wanted: 0.5 })).toEqual({ seconds: 0.5, keys: [{ local: 0, value: -60 }, { local: 0.5, value: -6 }] });
		expect(kartelFadeKeys({ element, edge: "out", wanted: 0.5 })).toEqual({ seconds: 0.5, keys: [{ local: 14.5, value: -6 }, { local: 15, value: -60 }] });
		expect(kartelFadeKeys({ element: clip("s", 0, 0.6, 0) as never, edge: "in", wanted: 0.5 }).seconds).toBe(0.3);
		expect(kartelFadeKeys({ element, edge: "in", wanted: 0 })).toEqual({ seconds: 0, keys: [] });
	});

	test("the fade a clip carries is read from its silent key, so a cut that took the edge takes the fade", () => {
		const faded = clip("m", 0, 15, -6, [key("a", 0, -60), key("b", 0.5, -6), key("c", 14.5, -6), key("d", 15, -60)]);
		const owner = track("music", [faded], { kartelFade: { in: 0.5, out: 0.5 } }) as never;
		expect(kartelFadeOf({ track: owner, element: faded as never, edge: "in" })).toEqual({ seconds: 0.5, keyIds: ["a", "b"] });
		expect(kartelFadeOf({ track: owner, element: faded as never, edge: "out" })).toEqual({ seconds: 0.5, keyIds: ["d", "c"] });
		const trimmed = clip("m", 0, 15, -6, [key("b", 0.5, -6)]);
		expect(kartelFadeOf({ track: owner, element: trimmed as never, edge: "in" })).toEqual({ seconds: 0, keyIds: [] });
	});

	test("each separated lane reports its level, mute and fades; the picture's own sound is not a lane", () => {
		const first = clip("a", 0, 6, -6, [key("a0", 0, -60), key("a1", 0.5, -6)]);
		const second = clip("b", 6, 9, -6);
		const lanes = kartelLaneMix([
			{ id: "main", name: "Video", type: "video", muted: true, elements: [] },
			track("music", [second, first], { kartelFade: { in: 0.5, out: 0 }, muted: true }),
			track("voice", [{ ...clip("v", 0, 15, 2), mediaId: "kartel-stem-dialogue-v" }], { muted: true, kartelSolo: { selected: false, originalMuted: false } }),
		] as never);
		expect(lanes).toEqual([
			{ role: "dialogue", db: 2, muted: false, fadeInSeconds: 0, fadeOutSeconds: 0 },
			{ role: "background", db: -6, muted: true, fadeInSeconds: 0.5, fadeOutSeconds: 0 },
		]);
	});
});
