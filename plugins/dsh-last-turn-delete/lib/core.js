/**
 * dsh-last-turn-delete — host-side pure logic (no DSH runtime imports).
 *
 * Everything here is a plain function over the durable Session event log so
 * it can be unit-tested without a DSH host:
 *
 * - {@link isDeleteMarker}  recognizes the empty developer/message marker this
 *   plugin appends as a surface replacement when a turn is deleted, plus the
 *   textual user/message markers written by earlier releases.
 * - {@link findTailDeletionTarget} computes the *current* deletable tail:
 *   the last on-surface `user/message` whose `source.kind === 'user'`.
 * - {@link collectDeletedMessages} re-derives every deleted user message id
 *   from the log (original markers identify the deleted turn; one-for-one
 *   legacy-upgrade markers add no extra deletion).
 * - {@link collectFailedCompactionGroups} / {@link newestDeletable} decide the
 *   host-authoritative deletable tail: the last on-surface user message, or a
 *   failed `/compact` card that sits after it (failed compactions are not
 *   boundaries and may be deleted themselves).
 *
 * Deleting works on the *model-visible surface* (compaction's mechanism), so
 * durable history is never rewritten: the user message and all its model
 * responses stop being folded into future model context, while the original
 * events stay in the log untouched (soft delete; nothing is lost).
 */

/**
 * Package name — also the plugin identity stored on every deletion marker
 * (`source.plugin`).
 */
export const PKG_NAME = "dsh-last-turn-delete";

/**
 * The deletion marker's source identity. The chat transcript folds only
 * append-surface user messages, so this replacement never renders a row; it
 * only occupies the surface slot where the deleted turn used to be.
 *
 * The shape is the format-mandated **producer-owned** source kind. Session
 * format v4 (DSH 0.2) refuses the retired plugin wrapper
 * (`{ kind: "plugin", plugin: <package name> }`) outright —
 * "format v4 message requires a producer-owned source kind" — and refuses it at
 * *encode* time, so a marker written in the old shape cannot even be persisted.
 * Format v3 accepts the old wrapper, and the v3→v4 migration rewrites it to
 * `plugin:<package name>` (dropping the `plugin` member), so this plugin writes
 * the already-migrated spelling: one shape that both format versions accept and
 * that survives the migration byte-identically.
 *
 * Invented members such as `name`/`operation` are not free-form: a replacement
 * message carries no producer field in v4, so the kind itself is the identity.
 */
export function deletionMarkerSource() {
	return {
		kind: `plugin:${PKG_NAME}`
	};
}

/**
 * Return the producer source of a supported deletion-marker event.
 * Current markers are empty developer messages, which occupy a surface slot
 * but derive to no LLM message. Legacy user messages are read for migration.
 */
function deletionMarkerEventSource(event) {
	if (event.type === "developer/message") {
		const message = event.data?.message;
		if (message?.role !== "developer" || !Array.isArray(message.content) || message.content.length !== 0) return null;
		return message.source;
	}
	if (event.type === "user/message") return event.data?.source;
	return null;
}

/** Whether a source object belongs to this plugin, including legacy wrappers. */
function isDeletionMarkerSource(source) {
	if (source === null || typeof source !== "object") return false;
	if (source.kind === `plugin:${PKG_NAME}`) return true;
	if (source.kind !== "plugin") return false;
	if (source.plugin === PKG_NAME) return true;
	return source.name === PKG_NAME && source.operation === "delete";
}

/**
 * Whether an event is one of this plugin's deletion markers: a surface
 * replacement carrying the plugin's source identity. Current markers are
 * empty `developer/message` events; earlier releases wrote textual
 * `user/message` events, which remain recognizable so they can be upgraded.
 *
 * Three source shapes exist across the logs this plugin may read:
 *
 * 1. `{ kind: "plugin:<package name>" }` — what it writes today, and what the
 *    v3→v4 migration produces from shape 2;
 * 2. `{ kind: "plugin", plugin: <package name> }` — what it wrote before the
 *    v4 fix (still the on-disk shape of existing v3 logs);
 * 3. `{ kind: "plugin", name: <package name>, operation: "delete" }` — the
 *    first release's invented shape, which every released format validator
 *    refuses and `scripts/repair-deletion-marker-source.mjs` repairs.
 *
 * All three are recognized: reading old markers must never depend on a
 * migration having been run. A marker whose source is already v4-shaped cannot
 * be rewritten by the migration, so shape 1 is what keeps deletions deleted
 * after the upgrade instead of making the turns reappear.
 * @param event - one durable Session event.
 * @returns true for marker replacements appended by this plugin, any shape.
 */
export function isDeleteMarker(event) {
	if (event === null || typeof event !== "object") return false;
	const op = event.surfaceOp;
	if (op === null || typeof op !== "object" || op.op !== "replace") return false;
	return isDeletionMarkerSource(deletionMarkerEventSource(event));
}

/**
 * Locate legacy textual user-message markers that still occupy the current
 * surface. Each can be replaced one-for-one by an empty developer marker;
 * already upgraded markers and markers shadowed by later deletions are omitted.
 * @param events - durable events in seq order.
 * @param nodes - current surface node seqs.
 * @returns legacy marker seqs in surface order.
 */
export function visibleLegacyDeletionMarkers(events, nodes) {
	if (!Array.isArray(events) || !Array.isArray(nodes)) return [];
	return nodes.filter((seq) => events[seq]?.type === "user/message" && isDeleteMarker(events[seq]));
}

/**
 * Locate the current deletable tail turn inside a session surface.
 *
 * The surface node list is the model-visible conversation in order
 * (compaction already removed pre-boundary history from it, so "the last
 * user message on the surface" is by construction *after* the newest compact
 * boundary — deletion stops exactly at the boundary).
 *
 * @param nodes - current surface node seqs, in model-visible order
 *   (`session.surface.nodes`).
 * @param eventAt - maps a seq back to its durable event.
 * @param requestedMessageId - the message id the client believes is the
 *   deletable tail; used to reject a stale click.
 * @returns
 * - `{ status: "ok", messageId, startSeq, endSeq, shadowedSeqs }` when the
 *   requested message is the current tail user message;
 * - `{ status: "stale", currentMessageId }` when the tail user message moved
 *   (its id differs from the request);
 * - `{ status: "none" }` when there is no deletable tail user message (all
 *   content is before the compact boundary, or the log has none).
 */
export function findTailDeletionTarget(nodes, eventAt, requestedMessageId) {
	for (let index = nodes.length - 1; index >= 0; index -= 1) {
		const seq = nodes[index];
		const event = eventAt(seq);
		if (event === null || typeof event !== "object") continue;
		if (event.type !== "user/message") continue;
		const source = event.data?.source;
		if (source?.kind !== "user") continue; // injected context / marker nodes
		if (requestedMessageId !== event.data?.id) {
			return {
				status: "stale",
				currentMessageId: event.data?.id ?? null
			};
		}
		const shadowedSeqs = nodes.slice(index);
		return {
			status: "ok",
			messageId: event.data.id,
			startSeq: nodes[index],
			endSeq: shadowedSeqs[shadowedSeqs.length - 1],
			shadowedSeqs
		};
	}
	return { status: "none" };
}

/**
 * Re-derive every deleted user message from a full durable event log.
 *
 * An original deletion marker shadows a span containing one genuine
 * (`source.kind === "user"`) `user/message` — the deleted prompt. Later
 * deletions may include earlier markers in their spans. A legacy-upgrade
 * marker shadows only an earlier marker, so it contributes no extra deletion.
 * @param events - durable events in seq order.
 * @returns deleted user messages sorted by seq: `{ messageId, seq }`.
 */
export function collectDeletedMessages(events) {
	const found = [];
	if (!Array.isArray(events)) return found;
	for (const event of events) {
		if (!isDeleteMarker(event)) continue;
		const shadowed = event.sourceEventSeqs;
		if (!Array.isArray(shadowed)) continue;
		for (const seq of shadowed) {
			const inner = events[seq];
			if (inner === null || typeof inner !== "object") continue;
			if (inner.type !== "user/message") continue;
			const source = inner.data?.source;
			if (source?.kind !== "user") continue;
			found.push({
				messageId: inner.data.id,
				seq: inner.seq
			});
			break; // at most one genuine user message per marker span
		}
	}
	found.sort((left, right) => left.seq - right.seq);
	return found;
}

/**
 * Build the empty developer message that replaces a deleted turn on the
 * surface. DSH derives empty developer messages to `null`, so the marker
 * preserves replacement topology without becoming an instruction in the next
 * model request. Durable payloads are never removed.
 * @param messageId - new message id for the marker.
 * @returns the marker message payload.
 */
export function deletionMarkerMessage(messageId) {
	return {
		role: "developer",
		id: messageId,
		content: [],
		source: deletionMarkerSource()
	};
}

/**
 * Resolve a lifecycle-valid turn/step for appending deletion markers and the
 * boundary events needed to open and close it.
 *
 * Session format v4 validates every `developer/message` against the currently
 * open turn and step, not merely against positive coordinates. A deletion is
 * normally requested after the model has finished its turn, so reusing the
 * deleted turn's numbers produces an invalid log. Reuse an already-open step
 * when one exists; otherwise open a maintenance step (and, when no turn is
 * open, a new turn) that the caller closes after writing its markers.
 *
 * @param events - durable events in seq order.
 * @returns `{ turn, step, startTurn, startStep, endStep, endTurn }`.
 */
export function deletionMarkerScope(events = []) {
	let openTurn = null;
	let openStep = null;
	let maxTurn = 0;
	let nextStep = 1;
	if (Array.isArray(events)) {
		for (const event of events) {
			const data = event?.data;
			if (event?.type === "turn/start"
				&& Number.isSafeInteger(data?.turn) && data.turn >= 1) {
				openTurn = data.turn;
				openStep = null;
				maxTurn = Math.max(maxTurn, data.turn);
				nextStep = 1;
			} else if (event?.type === "step/start"
				&& Number.isSafeInteger(data?.step) && data.step >= 1) {
				openStep = data.step;
				nextStep = Math.max(nextStep, data.step + 1);
			} else if (event?.type === "step/end") {
				if (Number.isSafeInteger(data?.step) && data.step >= 1) {
					nextStep = Math.max(nextStep, data.step + 1);
				}
				openStep = null;
			} else if (event?.type === "turn/end"
				&& (openTurn === null || data?.turn === openTurn)) {
				openTurn = null;
				openStep = null;
			}
		}
	}
	if (openTurn === null) {
		return {
			turn: maxTurn + 1,
			step: 1,
			startTurn: true,
			startStep: true,
			endStep: true,
			endTurn: true
		};
	}
	if (openStep === null) {
		return {
			turn: openTurn,
			step: nextStep,
			startTurn: false,
			startStep: true,
			endStep: true,
			endTurn: false
		};
	}
	return {
		turn: openTurn,
		step: openStep,
		startTurn: false,
		startStep: false,
		endStep: false,
		endTurn: false
	};
}

/** Wrap a marker payload with its durable Session event type and data shape. */
export function deletionMarkerEvent(messageId, coordinates = { turn: 1, step: 1 }) {
	return {
		type: "developer/message",
		data: {
			turn: coordinates.turn,
			step: coordinates.step,
			message: deletionMarkerMessage(messageId)
		}
	};
}

/**
 * The current deletable tail: the last on-surface genuine user message, or
 * null when none exists (no user message, or everything is before the newest
 * compact boundary / already soft-deleted). Host-authoritative answer to
 * "where should the delete button sit".
 * @param nodes - current surface node seqs in model-visible order.
 * @param eventAt - maps a seq back to its durable event.
 * @returns `{ messageId, seq } | null`.
 */
export function currentTailUserMessage(nodes, eventAt) {
	if (!Array.isArray(nodes)) return null;
	for (let index = nodes.length - 1; index >= 0; index -= 1) {
		const event = eventAt(nodes[index]);
		if (event === null || typeof event !== "object") continue;
		if (event.type !== "user/message") continue;
		const source = event.data?.source;
		if (source?.kind !== "user") continue;
		return {
			messageId: event.data?.id ?? null,
			seq: nodes[index]
		};
	}
	return null;
}

/**
 * A manual compaction group failed when the user's `/compact` command did not
 * land a summary: its `command/done` outcome is an error (the engine may have
 * appended a `compaction/start`/`compaction/end` error pair and no
 * `compaction/summary`). Failed compactions never touched the surface, so they
 * are not a compact boundary — the history below them stays deletable.
 * @param events - durable events in seq order.
 * @returns failed groups as `{ commandId, runSeq }[]` in seq order.
 */
export function collectFailedCompactionGroups(events) {
	const groups = [];
	if (!Array.isArray(events)) return groups;
	const runsByCommand = new Map(); // commandId -> run seq
	const done = new Map(); // commandId -> { kind, doneSeq }
	for (let index = 0; index < events.length; index += 1) {
		const event = events[index];
		if (event === null || typeof event !== "object") continue;
		if (event.type === "command/run") {
			const commandId = event.data?.commandId;
			if (typeof commandId === "string" && event.data?.name === "compact") {
				runsByCommand.set(commandId, index);
			}
		} else if (event.type === "command/done") {
			const commandId = event.data?.commandId;
			if (typeof commandId === "string") {
				done.set(commandId, event.data?.kind ?? "success");
			}
		}
	}
	// A `/compact` whose command ended in error (possibly with an aborted
	// compaction/start…end pair and no compaction/summary) is a failed group;
	// a command that completed successfully never produces an error outcome.
	for (const [commandId, runSeq] of runsByCommand) {
		if (done.get(commandId) !== "error") continue;
		groups.push({ commandId, runSeq });
	}
	groups.sort((left, right) => left.runSeq - right.runSeq);
	return groups;
}

/**
 * The newest deletable item of a session: either the last on-surface genuine
 * user message (a normal turn), or — when a failed `/compact` group is the
 * newest content — that failed-compaction card itself. Successful compaction
 * boundaries are never returned here; the surface already dropped everything
 * before them.
 * @param events - durable events in seq order (for failed-group discovery).
 * @param nodes - current surface node seqs (model-visible user/assistant/tool).
 * @param eventAt - maps a seq to its durable event.
 * @param deletedCompactIds - previously soft-deleted failed `/compact` command ids.
 * @returns `{ kind: "message", messageId, seq } | { kind: "compact", commandId, seq } | null`.
 */
export function newestDeletable(events, nodes, eventAt, deletedCompactIds = new Set()) {
	const messageTail = currentTailUserMessage(nodes, eventAt);
	const userSeq = messageTail === null ? -1 : messageTail.seq;
	const groups = collectFailedCompactionGroups(events).filter((group) => !deletedCompactIds.has(group.commandId));
	const newestGroup = groups.length === 0 ? null : groups[groups.length - 1];
	if (newestGroup === null || newestGroup.runSeq < userSeq) {
		return messageTail === null ? null : {
			kind: "message",
			messageId: messageTail.messageId,
			seq: messageTail.seq
		};
	}
	return {
		kind: "compact",
		commandId: newestGroup.commandId,
		seq: newestGroup.runSeq
	};
}
