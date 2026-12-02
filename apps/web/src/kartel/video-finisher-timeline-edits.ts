import type { Command } from "@/commands/base-command";
import {
	DeleteElementsCommand,
	RemoveKeyframeCommand,
	SplitElementsCommand,
	TracksSnapshotCommand,
	UpdateElementsCommand,
	UpsertKeyframeCommand,
} from "@/commands/timeline";
import type { EditorCore } from "@/core";
import type { ScalarChannel } from "@/animation/types";
import { isScalarChannel } from "@/animation/interpolation";
import { isLeafChannelData } from "@/animation/channel-data";
import { VOLUME_DB_MAX, VOLUME_DB_MIN } from "@/timeline/audio-constants";
import type { SceneTracks, TimelineElement, TimelineTrack } from "@/timeline";
import { mediaTimeFromSeconds, mediaTimeToSeconds } from "@/wasm";
import { isKartelEffectsTrack } from "./video-finisher-soundtrack";

// RS-067 (Elliot, 2026-09-22): the free, reversible edits Studio's seat applies at once. Studio
// plans them from the operator's sentence (`videoFinisherTimelineEdits.js`); the editor
// re-validates the list, runs it on the current tracks, and records the whole change as one
// OpenCut snapshot command, so the reply's Undo and OpenCut's own undo reverse the same step.

export type KartelLaneRole = "dialogue" | "background";
// RS-324: levels and mute also reach the Effects track an effects-only Keep added.
export type KartelLevelRole = KartelLaneRole | "effects";
export type KartelTimelineEdit =
	| { kind: "ripple_delete"; startSeconds: number; endSeconds: number }
	| {
			kind: "duck";
			role: "background";
			db: number;
			rampSeconds: number;
			regions: { startSeconds: number; endSeconds: number }[];
	  }
	| { kind: "level"; role: KartelLevelRole; deltaDb: number }
	| { kind: "mute"; role: KartelLevelRole; muted: boolean }
	// RS-1060 (Elliot, 2026-12-02, "Build all three"): a lane fades in at its first clip's start or out
	// at its last clip's end; 0 seconds takes the fade away.
	| { kind: "fade"; role: KartelLevelRole; edge: "in" | "out"; seconds: number }
	| { kind: "remove_take"; mediaIdPrefix: string };

const MAX_EDITS = 12;
const MAX_REGIONS = 60;
const DB_LIMIT = 24;
export const KARTEL_FADE_MAX_SECONDS = 5;
const isRole = (value: unknown): value is KartelLevelRole => value === "dialogue" || value === "background" || value === "effects";
// The audio a level or mute reaches: a separated layer by its media, the Effects track by its id.
const inRole = (track: TimelineTrack, element: TimelineElement, role: KartelLevelRole) => role === "effects"
	? isKartelEffectsTrack(track)
	: "mediaId" in element && kartelStemRole(element.mediaId) === role;
const roleNoun = (role: KartelLevelRole) => (role === "background" ? "music" : role === "effects" ? "effects" : "voice");
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

const finite = (value: unknown): value is number =>
	typeof value === "number" && Number.isFinite(value);

export function normalizedTimelineEdits(value: unknown): KartelTimelineEdit[] | null {
	if (!Array.isArray(value) || value.length < 1 || value.length > MAX_EDITS) return null;
	const edits: KartelTimelineEdit[] = [];
	for (const raw of value) {
		if (!isRecord(raw)) return null;
		const edit = raw;
		if (edit.kind === "ripple_delete") {
			if (!finite(edit.startSeconds) || !finite(edit.endSeconds) || edit.startSeconds < 0 || edit.endSeconds - edit.startSeconds < 0.04) return null;
			edits.push({ kind: "ripple_delete", startSeconds: edit.startSeconds, endSeconds: edit.endSeconds });
		} else if (edit.kind === "duck") {
			const regions = Array.isArray(edit.regions) ? edit.regions : null;
			if (edit.role !== "background" || !finite(edit.db) || edit.db > 0 || edit.db < -40 || !regions || regions.length < 1 || regions.length > MAX_REGIONS) return null;
			const normalized = regions.map((region) => {
				if (!isRecord(region)) return null;
				const item = region;
				return finite(item.startSeconds) && finite(item.endSeconds) && item.endSeconds > item.startSeconds && item.startSeconds >= 0
					? { startSeconds: item.startSeconds, endSeconds: item.endSeconds }
					: null;
			});
			if (normalized.some((region) => region === null)) return null;
			const ramp = finite(edit.rampSeconds) ? Math.min(1, Math.max(0.05, edit.rampSeconds)) : 0.2;
			edits.push({ kind: "duck", role: "background", db: edit.db, rampSeconds: ramp, regions: normalized.filter((region) => region !== null) });
		} else if (edit.kind === "level") {
			if (!isRole(edit.role) || !finite(edit.deltaDb) || edit.deltaDb === 0 || Math.abs(edit.deltaDb) > DB_LIMIT) return null;
			edits.push({ kind: "level", role: edit.role, deltaDb: edit.deltaDb });
		} else if (edit.kind === "mute") {
			if (!isRole(edit.role) || typeof edit.muted !== "boolean") return null;
			edits.push({ kind: "mute", role: edit.role, muted: edit.muted });
		} else if (edit.kind === "fade") {
			if (!isRole(edit.role) || (edit.edge !== "in" && edit.edge !== "out") || !finite(edit.seconds) || edit.seconds < 0 || edit.seconds > KARTEL_FADE_MAX_SECONDS) return null;
			edits.push({ kind: "fade", role: edit.role, edge: edit.edge, seconds: Math.round(edit.seconds * 1000) / 1000 });
		} else if (edit.kind === "remove_take") {
			if (typeof edit.mediaIdPrefix !== "string" || !edit.mediaIdPrefix.startsWith("kartel-repair-") || edit.mediaIdPrefix.length > 240) return null;
			edits.push({ kind: "remove_take", mediaIdPrefix: edit.mediaIdPrefix });
		} else return null;
	}
	return edits;
}

export function kartelStemRole(mediaId: unknown): KartelLaneRole | null {
	const id = String(mediaId ?? "");
	if (id.startsWith("kartel-stem-dialogue")) return "dialogue";
	if (id.startsWith("kartel-stem-background")) return "background";
	return null;
}

const allTracks = (tracks: SceneTracks): TimelineTrack[] => [...tracks.overlay, tracks.main, ...tracks.audio];
const seconds = (time: Parameters<typeof mediaTimeToSeconds>[0]["time"]) => mediaTimeToSeconds({ time });
const clampDb = (value: number) => Math.min(VOLUME_DB_MAX, Math.max(VOLUME_DB_MIN, Math.round(value * 10) / 10));

function volumeKeys(element: TimelineElement): ScalarChannel["keys"] {
	const channel = element.animations?.volume;
	return channel && isLeafChannelData(channel) && isScalarChannel(channel) ? channel.keys : [];
}

function baseVolume(element: TimelineElement): number {
	const value = (element as { params?: { volume?: unknown } }).params?.volume;
	return typeof value === "number" ? value : 0;
}

// RS-1060: a fade is two volume keyframes on the lane's end clip, silence at the clip's edge and
// the clip's own level `seconds` inside it. The silent key is what marks a fade, so a later level
// change leaves it silent and a cut that removes the clip's edge removes the fade with it.
const SILENT_DB = VOLUME_DB_MIN;
const NEAR = 0.002;
const isSilent = (value: number) => value <= SILENT_DB + 0.05;
type FadeMember = { track: TimelineTrack; element: TimelineElement };
const memberStart = (member: FadeMember) => seconds(member.element.startTime);
const memberEnd = (member: FadeMember) => memberStart(member) + seconds(member.element.duration);

function fadeEnd({ members, edge }: { members: FadeMember[]; edge: "in" | "out" }): FadeMember | null {
	if (!members.length) return null;
	return members.reduce((best, member) => (edge === "in" ? memberStart(member) < memberStart(best) : memberEnd(member) > memberEnd(best)) ? member : best);
}

// The fade this clip carries now: the silent key at its edge and the full key the recorded length in.
export function kartelFadeOf({ track, element, edge }: FadeMember & { edge: "in" | "out" }): { seconds: number; keyIds: string[] } {
	const length = seconds(element.duration);
	const keys = volumeKeys(element);
	const at = (key: (typeof keys)[number]) => seconds(key.time);
	const silent = keys.find((key) => isSilent(key.value) && Math.abs(at(key) - (edge === "in" ? 0 : length)) < NEAR);
	const recorded = track.kartelFade?.[edge] ?? 0;
	// A silent key this edit did not record (a level taken to the floor) is not a fade to remove.
	if (!silent || !(recorded > 0)) return { seconds: 0, keyIds: [] };
	const full = keys.find((key) => Math.abs(at(key) - (edge === "in" ? recorded : length - recorded)) < NEAR);
	return { seconds: recorded, keyIds: [silent.id, ...(full ? [full.id] : [])] };
}

// The keys a fade of `wanted` seconds needs on this clip, after the old fade's keys are removed.
export function kartelFadeKeys({ element, edge, wanted }: { element: TimelineElement; edge: "in" | "out"; wanted: number }) {
	const length = seconds(element.duration);
	const fade = Math.min(wanted, length / 2);
	if (!(fade > 0)) return { seconds: 0, keys: [] as { local: number; value: number }[] };
	const base = clampDb(baseVolume(element));
	const round = (value: number) => Math.round(value * 1000) / 1000;
	return {
		seconds: round(fade),
		keys: edge === "in"
			? [{ local: 0, value: SILENT_DB }, { local: round(fade), value: base }]
			: [{ local: round(length - fade), value: base }, { local: round(length), value: SILENT_DB }],
	};
}

// RS-1060: each lane's mix as Studio's lane bar shows it, read from the tracks: the level of its
// first clip, muted when every track it is on is muted (Solo's saved mute counts, not Solo's own),
// and the fade at each end.
export type KartelLaneMix = { role: KartelLevelRole; db: number; muted: boolean; fadeInSeconds: number; fadeOutSeconds: number };
export function kartelLaneMix(tracks: readonly TimelineTrack[]): KartelLaneMix[] {
	const lanes: KartelLaneMix[] = [];
	for (const role of ["dialogue", "background", "effects"] as const) {
		const members = tracks.filter((track) => track.type === "audio")
			.flatMap((track) => track.elements.filter((element) => inRole(track, element, role)).map((element) => ({ track, element })));
		const first = fadeEnd({ members, edge: "in" });
		const last = fadeEnd({ members, edge: "out" });
		if (!first || !last) continue;
		const owners = [...new Set(members.map((member) => member.track))];
		lanes.push({
			role,
			db: clampDb(baseVolume(first.element)),
			muted: owners.every((track) => (track.kartelSolo ? track.kartelSolo.originalMuted : track.muted)),
			fadeInSeconds: kartelFadeOf({ ...first, edge: "in" }).seconds,
			fadeOutSeconds: kartelFadeOf({ ...last, edge: "out" }).seconds,
		});
	}
	return lanes;
}

// Runs the list on the live tracks without history, then records before and after as one
// snapshot command. Returns that command (Studio's Undo checks it is still the latest step) and
// a bounded summary of what each edit touched.
type TimelineEditor = {
	scenes: { getActiveScene: () => { tracks: SceneTracks } };
	timeline: Pick<EditorCore["timeline"], "updateTracks">;
	command: Pick<EditorCore["command"], "execute" | "isRippleEnabled">;
};

export function applyKartelTimelineEdits({ editor, edits }: { editor: TimelineEditor; edits: KartelTimelineEdit[] }) {
	const tracksNow = () => editor.scenes.getActiveScene().tracks;
	const before = tracksNow();
	if (allTracks(before).some((track) => track.kartelSolo?.selected)) {
		throw new Error("Turn Solo off before applying a timeline edit so the original mix is preserved.");
	}
	const run = (command: Command) => {
		command.execute();
	};
	const applied: Record<string, unknown>[] = [];
	try {
		for (const edit of edits) {
			if (edit.kind === "ripple_delete") {
				const { startSeconds: start, endSeconds: end } = edit;
				for (const edge of [start, end]) {
					const targets = allTracks(tracksNow()).flatMap((track) => track.elements
						.filter((element) => seconds(element.startTime) < edge - 0.001 && seconds(element.startTime) + seconds(element.duration) > edge + 0.001)
						.map((element) => ({ trackId: track.id, elementId: element.id })));
					if (targets.length) run(new SplitElementsCommand({ elements: targets, splitTime: mediaTimeFromSeconds({ seconds: edge }) }));
				}
				const inside = allTracks(tracksNow()).flatMap((track) => track.elements
					.filter((element) => seconds(element.startTime) >= start - 0.001 && seconds(element.startTime) + seconds(element.duration) <= end + 0.001)
					.map((element) => ({ trackId: track.id, elementId: element.id })));
				if (inside.length) run(new DeleteElementsCommand({ elements: inside }));
				const shift = end - start;
				const updates = allTracks(tracksNow()).flatMap((track) => track.elements
					.filter((element) => seconds(element.startTime) >= end - 0.001)
					.map((element) => ({ trackId: track.id, elementId: element.id, patch: { startTime: mediaTimeFromSeconds({ seconds: seconds(element.startTime) - shift }) } as Partial<TimelineElement> })));
				if (updates.length) run(new UpdateElementsCommand({ updates }));
				applied.push({ kind: "ripple_delete", startSeconds: start, endSeconds: end, removed: inside.length });
			} else if (edit.kind === "duck") {
				let keyframes = 0;
				for (const track of tracksNow().audio) {
					for (const element of track.elements) {
						if (!("mediaId" in element) || kartelStemRole(element.mediaId) !== "background") continue;
						const elementStart = seconds(element.startTime);
						const elementEnd = elementStart + seconds(element.duration);
						const base = baseVolume(element);
						const points = new Map<number, number>();
						const add = ({ at, value }: { at: number; value: number }) => {
							const local = Math.round(Math.min(Math.max(at - elementStart, 0), elementEnd - elementStart) * 1000) / 1000;
							if (!points.has(local) || value < (points.get(local) ?? 0)) points.set(local, value);
						};
						for (const region of edit.regions) {
							if (!(region.endSeconds > elementStart) || !(region.startSeconds < elementEnd)) continue;
							add({ at: region.startSeconds - edit.rampSeconds, value: base });
							add({ at: region.startSeconds, value: clampDb(base + edit.db) });
							add({ at: region.endSeconds, value: clampDb(base + edit.db) });
							add({ at: region.endSeconds + edit.rampSeconds, value: base });
						}
						for (const [local, value] of points) {
							run(new UpsertKeyframeCommand({ trackId: track.id, elementId: element.id, propertyPath: "volume", time: mediaTimeFromSeconds({ seconds: local }), value }));
							keyframes += 1;
						}
					}
				}
				if (!keyframes) throw new Error("There is no separated music under the voice to lower.");
				applied.push({ kind: "duck", db: edit.db, regions: edit.regions.length, keyframes });
			} else if (edit.kind === "level") {
				const updates: { trackId: string; elementId: string; patch: Partial<TimelineElement> }[] = [];
				let shifted = 0;
				for (const track of tracksNow().audio) {
					for (const element of track.elements) {
						if (!inRole(track, element, edit.role)) continue;
						updates.push({ trackId: track.id, elementId: element.id, patch: { params: { ...(element as { params: Record<string, unknown> }).params, volume: clampDb(baseVolume(element) + edit.deltaDb) } } as Partial<TimelineElement> });
						// A ducked clip follows its keyframes, so they move by the same amount; a fade's silent
						// key stays silent (RS-1060).
						for (const key of volumeKeys(element)) {
							if (isSilent(key.value)) continue;
							run(new UpsertKeyframeCommand({ trackId: track.id, elementId: element.id, propertyPath: "volume", time: key.time, value: clampDb(key.value + edit.deltaDb), keyframeId: key.id }));
							shifted += 1;
						}
					}
				}
				if (!updates.length) throw new Error(`There is no separated ${roleNoun(edit.role)} track to change.`);
				run(new UpdateElementsCommand({ updates }));
				applied.push({ kind: "level", role: edit.role, deltaDb: edit.deltaDb, clips: updates.length, keyframes: shifted });
			} else if (edit.kind === "mute") {
				const scene = tracksNow();
				const audio = scene.audio.map((track) => track.elements.some((element) => inRole(track, element, edit.role))
					? { ...track, muted: edit.muted }
					: track);
				if (audio.every((track, index) => track === scene.audio[index])) throw new Error(`There is no separated ${roleNoun(edit.role)} track to ${edit.muted ? "mute" : "unmute"}.`);
				editor.timeline.updateTracks({ ...scene, audio });
				applied.push({ kind: "mute", role: edit.role, muted: edit.muted });
			} else if (edit.kind === "fade") {
				const members = tracksNow().audio.flatMap((track) => track.elements
					.filter((element) => inRole(track, element, edit.role)).map((element) => ({ track, element })));
				const target = fadeEnd({ members, edge: edit.edge });
				if (!target) throw new Error(`There is no separated ${roleNoun(edit.role)} track to fade.`);
				const { track, element } = target;
				for (const keyframeId of kartelFadeOf({ ...target, edge: edit.edge }).keyIds) {
					run(new RemoveKeyframeCommand({ trackId: track.id, elementId: element.id, propertyPath: "volume", keyframeId, valueAtPlayhead: null }));
				}
				const fresh = tracksNow().audio.find((item) => item.id === track.id)?.elements.find((item) => item.id === element.id) ?? element;
				const planned = kartelFadeKeys({ element: fresh, edge: edit.edge, wanted: edit.seconds });
				for (const key of planned.keys) {
					run(new UpsertKeyframeCommand({ trackId: track.id, elementId: element.id, propertyPath: "volume", time: mediaTimeFromSeconds({ seconds: key.local }), value: key.value }));
				}
				const scene = tracksNow();
				const kept = { in: 0, out: 0, ...track.kartelFade, [edit.edge]: planned.seconds };
				editor.timeline.updateTracks({ ...scene, audio: scene.audio.map((item) => (item.id === track.id ? { ...item, kartelFade: kept } : item)) });
				applied.push({ kind: "fade", role: edit.role, edge: edit.edge, seconds: planned.seconds });
			} else if (edit.kind === "remove_take") {
				const targets = allTracks(tracksNow()).flatMap((track) => track.elements
					.filter((element) => "mediaId" in element && String(element.mediaId).startsWith(edit.mediaIdPrefix))
					.map((element) => ({ trackId: track.id, elementId: element.id })));
				if (!targets.length) throw new Error("That take is no longer on the timeline.");
				run(new DeleteElementsCommand({ elements: targets }));
				applied.push({ kind: "remove_take", removed: targets.length });
			}
		}
	} catch (error) {
		editor.timeline.updateTracks(before);
		throw error;
	}
	const after = tracksNow();
	editor.timeline.updateTracks(before);
	const command = new TracksSnapshotCommand({ before, after });
	const ripple = editor.command.isRippleEnabled;
	editor.command.isRippleEnabled = false;
	try {
		editor.command.execute({ command });
	} finally {
		editor.command.isRippleEnabled = ripple;
	}
	return { command, applied };
}
