#!/usr/bin/env node
/**
 * Repair out-of-turn `developer/message` deletion markers written by
 * `dsh-last-turn-delete` 0.1.4.
 *
 * ## Why this exists
 *
 * Format v4 requires every `developer/message` to match the currently open
 * turn and step. Version 0.1.4 copied positive coordinates from the deleted
 * turn, which passed the payload check but fails the lifecycle relationship
 * once DSH 0.3 reads the log:
 *
 *     SessionFormatError: developer/message does not match an open turn and step
 *
 * The repair keeps the original invalid row as an ignorable plugin record,
 * preserving its sequence number, then appends one closed maintenance turn and
 * step containing the empty developer marker with the same surface replacement.
 *
 * The plugin must also be upgraded so it does not recreate the invalid shape.
 *
 * ## Usage
 *
 *     node scripts/repair-out-of-turn-deletion-markers.mjs <path...>         # dry run
 *     node scripts/repair-out-of-turn-deletion-markers.mjs --apply <path...> # repair
 *
 * A path may be a session directory, a `session.v4.jsonl.zstd` file, or a
 * sessions root (scanned recursively). The original is copied to
 * `<log>.repair-backup-<timestamp>` before replacement.
 */
import { createHash } from "node:crypto";
import { copyFileSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { constants, zstdCompressSync, zstdDecompressSync } from "node:zlib";

const LOG_FILENAME = "session.v4.jsonl.zstd";
const PLUGIN_NAME = "dsh-last-turn-delete";
const PLUGIN_SOURCE_KIND = `plugin:${PLUGIN_NAME}`;
const RECOVERY_EVENT_TYPE = `plugin:${PLUGIN_NAME}/recovery`;
const ZSTD_MAGIC = 4247762216;
const CHECKSUM_OPTIONS = { params: { [constants.ZSTD_c_checksumFlag]: 1 } };

function locateInstalledCatalog() {
	const dsh = process.env.DSH_BIN ?? "dsh";
	const paths = dsh.includes("/")
		? [dsh]
		: (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, dsh));
	for (const candidate of paths) {
		try {
			const resolved = createRequire(realpathSync(candidate)).resolve("@deepseek-ai/dsh-session-format-catalog");
			return pathToFileURL(resolved).href;
		} catch {
			/* keep looking for another installed dsh */
		}
	}
	return null;
}

async function loadCatalog() {
	const override = process.env.DSH_SESSION_FORMAT_CATALOG;
	const candidates = override === undefined
		? [
			"@deepseek-ai/dsh-session-format-catalog",
			locateInstalledCatalog()
		].filter(Boolean)
		: [override];
	const failures = [];
	for (const candidate of candidates) {
		try {
			return await import(candidate);
		} catch (error) {
			failures.push(`${candidate}: ${error.message}`);
		}
	}
	throw new Error(`cannot load @deepseek-ai/dsh-session-format-catalog\n  ${failures.join("\n  ")}`);
}

function scanZstdFrames(buffer) {
	const frames = [];
	let offset = 0;
	while (offset < buffer.length) {
		const start = offset;
		if (buffer.length - offset < 4) throw new Error(`torn Zstandard frame header at byte ${offset}`);
		if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid Zstandard frame magic at byte ${offset}`);
		offset += 4;
		const descriptor = buffer.readUInt8(offset);
		offset += 1;
		if ((descriptor & 24) !== 0) throw new Error(`reserved Zstandard frame-header bit at byte ${offset - 1}`);
		const contentSizeFlag = descriptor >>> 6;
		const singleSegment = (descriptor & 32) !== 0;
		const checksum = (descriptor & 4) !== 0;
		const dictionaryFlag = descriptor & 3;
		const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag;
		const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag;
		offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes;
		for (;;) {
			if (buffer.length - offset < 3) throw new Error(`torn Zstandard block header at byte ${offset}`);
			const blockHeader = buffer.readUIntLE(offset, 3);
			offset += 3;
			const lastBlock = (blockHeader & 1) !== 0;
			const blockType = (blockHeader >>> 1) & 3;
			const blockSize = blockHeader >>> 3;
			if (blockType === 3) throw new Error(`reserved Zstandard block type at byte ${offset - 3}`);
			offset += blockType === 1 ? 1 : blockSize;
			if (lastBlock) break;
		}
		if (checksum) offset += 4;
		frames.push({ start, end: offset });
	}
	return frames;
}

function decodeContainer(buffer) {
	const frames = scanZstdFrames(buffer);
	const parts = frames.map(({ start, end }, index) => {
		try {
			return zstdDecompressSync(buffer.subarray(start, end));
		} catch (error) {
			throw new Error(`Zstandard frame ${index} at byte ${start} failed validation`, { cause: error });
		}
	});
	return Buffer.concat(parts).toString("utf8");
}

function encodeContainer(text) {
	const boundary = text.indexOf("\n");
	if (boundary < 0) throw new Error("repaired log has no header line");
	const headerLine = Buffer.from(text.slice(0, boundary + 1), "utf8");
	const eventBytes = Buffer.from(text.slice(boundary + 1), "utf8");
	const frames = [zstdCompressSync(headerLine, CHECKSUM_OPTIONS)];
	if (eventBytes.length > 0) frames.push(zstdCompressSync(eventBytes, CHECKSUM_OPTIONS));
	return Buffer.concat(frames);
}

function isNonNegativeSafeInteger(value) {
	return Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

function expandSourceEventSeqs(value, eventSeq) {
	if (!Array.isArray(value)) throw new Error(`event ${eventSeq} sourceEventSeqs must be an array`);
	const decoded = [];
	let hasRange = false;
	for (const entry of value) {
		if (isNonNegativeSafeInteger(entry)) {
			decoded.push(entry);
			continue;
		}
		if (!Array.isArray(entry) || entry.length !== 2
			|| !isNonNegativeSafeInteger(entry[0]) || !isNonNegativeSafeInteger(entry[1])
			|| entry[1] < entry[0]) {
			throw new Error(`event ${eventSeq} has an invalid sourceEventSeqs range entry`);
		}
		for (let seq = entry[0]; seq <= entry[1]; seq += 1) decoded.push(seq);
		hasRange = true;
	}
	if (hasRange && decoded.some((seq, index) => index > 0 && seq <= decoded[index - 1])) {
		throw new Error(`event ${eventSeq} sourceEventSeqs ranges must be strictly increasing`);
	}
	return decoded;
}

/**
 * Rewrite one decoded JSONL text, neutralizing one invalid out-of-turn
 * deletion marker and appending its valid replacement.
 * @param text - decoded JSONL text.
 * @returns `{ text, repaired, seqs }`; `text` is newline-terminated.
 */
function repairText(text) {
	const hadTrailingNewline = text.endsWith("\n");
	const lines = text.split("\n");
	if (hadTrailingNewline) lines.pop();
	if (lines.length === 0) throw new Error("empty session log");

	const header = JSON.parse(lines[0]);
	if (header.version !== 4) throw new Error(`expected session format v4, got v${String(header.version)}`);
	const events = [];
	for (let index = 1; index < lines.length; index += 1) {
		if (lines[index].trim() === "") continue;
		const row = JSON.parse(lines[index]);
		if (row.seq !== events.length) {
			throw new Error(`event at line ${index + 1} has seq ${String(row.seq)}, expected ${events.length}`);
		}
		events.push(row);
	}

	let openTurn = null;
	let openStep = null;
	let maxTurn = 0;
	const invalid = [];
	for (const row of events) {
		const data = row.data ?? {};
		if (row.type === "turn/start" && Number.isSafeInteger(data.turn) && data.turn >= 1) {
			openTurn = data.turn;
			openStep = null;
			maxTurn = Math.max(maxTurn, data.turn);
		} else if (row.type === "step/start" && Number.isSafeInteger(data.step) && data.step >= 1) {
			openStep = data.step;
		} else if (row.type === "step/end") {
			openStep = null;
		} else if (row.type === "turn/end") {
			openTurn = null;
			openStep = null;
		} else if (row.type === "developer/message"
			&& data.message?.source?.kind === PLUGIN_SOURCE_KIND
			&& (openTurn === null || openStep === null || data.turn !== openTurn || data.step !== openStep)) {
			invalid.push({
				row,
				lineIndex: row.seq + 1,
				shadowedSeqs: expandSourceEventSeqs(row.sourceEventSeqs, row.seq)
			});
		}
	}
	if (invalid.length === 0) {
		return { text: `${lines.join("\n")}\n`, repaired: 0, seqs: [] };
	}
	if (invalid.length > 1) {
		throw new Error(`found ${invalid.length} invalid markers; this tool repairs one marker per log at a time`);
	}
	if (openTurn !== null || openStep !== null) {
		throw new Error("session ends with an open turn/step; refusing to append a maintenance turn");
	}

	const bad = invalid[0];
	const firstNewSeq = events.length;
	const markerSeq = firstNewSeq + 2;
	const nextTurn = maxTurn + 1;
	const lastTime = events.reduce((latest, row) => Number.isSafeInteger(row.time) ? Math.max(latest, row.time) : latest, 0);
	const baseTime = Math.max(Date.now(), lastTime + 1);
	const neutral = {
		type: RECOVERY_EVENT_TYPE,
		seq: bad.row.seq,
		time: bad.row.time,
		ignorable: true,
		data: {
			originalType: bad.row.type,
			originalMessageId: bad.row.data?.message?.id,
			replacementSeq: markerSeq
		}
	};
	const marker = {
		type: "developer/message",
		seq: markerSeq,
		time: baseTime + 2,
		data: {
			turn: nextTurn,
			step: 1,
			message: {
				role: "developer",
				id: `recovered-delete-marker-${bad.row.seq}`,
				content: [],
				source: { kind: PLUGIN_SOURCE_KIND }
			}
		},
		surfaceOp: bad.row.surfaceOp,
		sourceEventSeqs: bad.shadowedSeqs
	};
	lines[bad.lineIndex] = JSON.stringify(neutral);
	lines.push(
		JSON.stringify({ type: "turn/start", seq: firstNewSeq, time: baseTime, data: { turn: nextTurn } }),
		JSON.stringify({ type: "step/start", seq: firstNewSeq + 1, time: baseTime + 1, data: { turn: nextTurn, step: 1 } }),
		JSON.stringify(marker),
		JSON.stringify({ type: "step/end", seq: firstNewSeq + 3, time: baseTime + 3, data: { turn: nextTurn, step: 1 } }),
		JSON.stringify({
			type: "turn/end",
			seq: firstNewSeq + 4,
			time: baseTime + 4,
			data: { turn: nextTurn, reason: { kind: "completed" } }
		})
	);
	return {
		text: `${lines.join("\n")}\n`,
		repaired: 1,
		seqs: [bad.row.seq]
	};
}

function restoreWithCatalog(sessionFormatCatalog, text) {
	const lines = text.split("\n");
	if (lines.at(-1) === "") lines.pop();
	if (lines.length === 0) throw new Error("empty session log");
	const header = JSON.parse(lines[0]);
	const restore = sessionFormatCatalog.createRestore(header, {
		recovery: "strict",
		validation: "transformed"
	});
	for (let index = 1; index < lines.length; index += 1) {
		if (lines[index].trim() === "") continue;
		restore.decodeRow(JSON.parse(lines[index]));
	}
	return restore.finish().events.length;
}

function collectLogs(paths) {
	const found = new Set();
	const visit = (path) => {
		const info = statSync(path, { throwIfNoEntry: false });
		if (info === undefined) throw new Error(`path does not exist: ${path}`);
		if (info.isFile()) {
			if (basename(path) !== LOG_FILENAME) throw new Error(`not a v4 session log: ${path}`);
			found.add(resolve(path));
			return;
		}
		const direct = join(path, LOG_FILENAME);
		if (statSync(direct, { throwIfNoEntry: false })?.isFile() === true) found.add(resolve(direct));
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (entry.isDirectory()) visit(join(path, entry.name));
		}
	};
	for (const path of paths) visit(resolve(path));
	return [...found].sort();
}

function digest(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

function repairLog(catalog, logPath, apply) {
	const original = readFileSync(logPath);
	const originalDigest = digest(original);
	const decoded = decodeContainer(original);
	const { text, repaired, seqs } = repairText(decoded);
	if (repaired === 0) return { logPath, status: "clean", repaired: 0, seqs };

	const restoredEvents = restoreWithCatalog(catalog, text);
	const repairedBytes = encodeContainer(text);
	const roundTrip = decodeContainer(repairedBytes);
	if (roundTrip !== text) throw new Error("repaired container does not round-trip to the verified text");
	if (!apply) return { logPath, status: "would-repair", repaired, seqs, restoredEvents };

	const timestamp = Date.now();
	const backupPath = `${logPath}.repair-backup-${timestamp}`;
	copyFileSync(logPath, backupPath);
	if (digest(readFileSync(backupPath)) !== originalDigest) {
		throw new Error("backup digest does not match the original log");
	}
	const current = readFileSync(logPath);
	if (digest(current) !== originalDigest) throw new Error("session log changed while repair was prepared");

	const stagedPath = `${logPath}.repair-staged-${process.pid}-${timestamp}`;
	try {
		writeFileSync(stagedPath, repairedBytes, { mode: 0o600 });
		renameSync(stagedPath, logPath);
	} catch (error) {
		if (statSync(stagedPath, { throwIfNoEntry: false }) !== undefined) unlinkSync(stagedPath);
		throw error;
	}
	return {
		logPath,
		status: "repaired",
		repaired,
		seqs,
		restoredEvents,
		backupPath,
		originalBytes: original.length,
		repairedBytes: repairedBytes.length,
		originalDigest: originalDigest.slice(0, 12),
		repairedDigest: digest(repairedBytes).slice(0, 12)
	};
}

const argv = process.argv.slice(2);
const apply = argv.includes("--apply");
const targets = argv.filter((argument) => argument !== "--apply");
if (targets.length === 0) {
	console.error("usage: repair-out-of-turn-deletion-markers.mjs [--apply] <path...>");
	console.error("  <path> is a session directory, a session.v4.jsonl.zstd file, or a sessions root");
	process.exit(2);
}

const { sessionFormatCatalog } = await loadCatalog();
const logs = collectLogs(targets);
console.log(`${apply ? "Repairing" : "Dry run over"} ${logs.length} v4 session log(s)`);

let cleaned = 0;
let repaired = 0;
const failures = [];
for (const logPath of logs) {
	try {
		const result = repairLog(sessionFormatCatalog, logPath, apply);
		if (result.status === "clean") {
			cleaned += 1;
			continue;
		}
		repaired += 1;
		const label = result.status === "repaired" ? "repaired" : "would repair";
		console.log(`  ${label}: ${logPath}`);
		console.log(`    markers rewritten: ${result.repaired} (seq ${result.seqs.join(", ")})`);
		console.log(`    restored events: ${result.restoredEvents}`);
		if (result.backupPath !== undefined) {
			console.log(`    backup: ${basename(result.backupPath)} (${result.originalBytes} -> ${result.repairedBytes} bytes)`);
			console.log(`    sha256: ${result.originalDigest} -> ${result.repairedDigest}`);
		}
	} catch (error) {
		failures.push({ logPath, message: error.message });
		console.error(`  FAILED: ${logPath}`);
		console.error(`    ${error.message}`);
	}
}

console.log(`${apply ? "Repaired" : "Repairable"}: ${repaired}  clean: ${cleaned}  failed: ${failures.length}`);
if (failures.length > 0) process.exit(1);
if (!apply && repaired > 0) console.log("Re-run with --apply to write the repairs.");
