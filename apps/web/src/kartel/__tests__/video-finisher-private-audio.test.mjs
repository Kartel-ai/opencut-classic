import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const bridge = readFileSync(new URL("../video-finisher-bridge.tsx", import.meta.url), "utf8").replaceAll("\r\n", "\n");
function declaration(name) {
	const start = bridge.indexOf(`function ${name}(`);
	assert.ok(start >= 0, `Missing ${name}`);
	const end = /\n\}(?=\n)/.exec(bridge.slice(start));
	assert.ok(end, `Unterminated ${name}`);
	return bridge.slice(start, start + end.index + 2);
}
const synchronous = ["isRecord", "normalizedCandidate", "normalizedRepairInsertion", "normalizedBreakdown", "safeCandidateName"].map(declaration).join("\n");
const asynchronous = ["sha256Hex", "fetchRepairCandidate", "repairCandidateFile"].map((name) => `async ${declaration(name)}`).join("\n");
const breakdownConstants = bridge.match(/^.*const (?:MAX_BREAKDOWN_SHOTS|STEM_MIME_TYPES) = .*;$/gm).join("\n").replace("export ", "");
const load = new Function("fetch", "MAX_SOURCE_BYTES",
	stripTypeScriptTypes([synchronous, asynchronous, breakdownConstants].join("\n")) +
	"\nreturn { normalizedCandidate, normalizedRepairInsertion, normalizedBreakdown, repairCandidateFile, sha256Hex };");
const fixture = async (fromUrl = async () => assert.fail("Private audio import must not contact media storage.")) => {
	const functions = load(fromUrl, 100 * 1024 * 1024);
	const file = new Blob(["stored voice bytes"], { type: "audio/wav" });
	const exact = { assetId: "asset", versionId: "version", name: "saved.wav", mimeType: file.type,
		byteSize: file.size, sha256: await functions.sha256Hex(file), durationSeconds: 2 };
	const parse = (value, expectedMIME = ["audio/mpeg", "audio/wav"]) => functions.normalizedCandidate({ value, expectedMIME });
	return { ...functions, file, exact, parse };
};

test("the repair and stem payloads import private audio without an iframe fetch", async () => {
	const { file, exact, normalizedRepairInsertion, normalizedBreakdown, repairCandidateFile } = await fixture();
	const transferred = structuredClone({ ...exact, file });
	const mix = normalizedRepairInsertion({ semanticRole: "mix_preview", candidate: transferred, clipId: "picture", startSeconds: 0, endSeconds: 2 });
	const stems = normalizedBreakdown({ cuts: [], shots: [], stems: [
		{ role: "dialogue", label: "Dialogue", candidate: transferred },
		{ role: "background", label: "Background", candidate: { ...transferred, versionId: "background-version" } },
	] });
	assert.equal(mix.candidate.assetId, exact.assetId);
	assert.equal(mix.candidate.versionId, exact.versionId);
	assert.deepEqual(stems.stems.map(({ candidate }) => candidate.versionId), [exact.versionId, "background-version"]);
	for (const { candidate } of [mix, ...stems.stems]) {
		const result = await repairCandidateFile({ candidate });
		assert.equal(result.name, exact.name);
		assert.equal(result.type, exact.mimeType);
		assert.equal(await result.text(), await file.text());
	}
});

test("tampering and ambiguous or non-audio Blob messages are rejected", async () => {
	const { file, exact, parse, repairCandidateFile } = await fixture();
	assert.equal(parse({ ...exact, file, src: "https://media.invalid/grant" }), null);
	assert.equal(parse({ ...exact, file, byteSize: file.size + 1 }), null);
	assert.equal(parse({ ...exact, file: new Blob([file], { type: "audio/mpeg" }) }), null);
	const video = new Blob([file], { type: "video/mp4" });
	assert.equal(parse({ ...exact, file: video, mimeType: video.type }, video.type), null);
	const otherBytes = new Blob(["altered audio text"], { type: exact.mimeType });
	assert.equal(otherBytes.size, file.size);
	await assert.rejects(repairCandidateFile({ candidate: parse({ ...exact, file: otherBytes }) }), /exact media identity/);
});

test("existing signed URL candidates retain their constrained fetch and exact check", async () => {
	let calls = 0;
	const { file, exact, parse, repairCandidateFile } = await fixture(async (url, options) => {
		assert.equal(url.href, "https://media.invalid/grant");
		assert.deepEqual(options, { credentials: "omit", redirect: "error" });
		calls += 1;
		return new Response(file);
	});
	const result = await repairCandidateFile({ candidate: parse({ ...exact, src: "https://media.invalid/grant" }) });
	assert.equal(await result.text(), await file.text());
	await assert.rejects(repairCandidateFile({ candidate: parse({ ...exact, src: "https://user:password@media.invalid/grant" }) }), /unsafe/);
	assert.equal(calls, 1);
});
