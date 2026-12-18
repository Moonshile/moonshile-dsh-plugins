import { test } from "node:test";
import assert from "node:assert/strict";
import { collectDeletedMessages, deletionMarkerSource } from "./core.js";
import { LastTurnDeleteService } from "./index.js";

/** `Session` moved to @deepseek-ai/dsh-session-store in dsh 0.3.0 (same as foldSurface). */
const { Session } = await (async () => {
	try {
		const store = await import("@deepseek-ai/dsh-session-store");
		if (typeof store.Session === "function") return store;
	} catch { /* 0.2.x: not installed */ }
	return import("@deepseek-ai/dsh-session");
})();

function appendUser(session, id, text = `message ${id}`) {
	session.append("user/message", {
		role: "user",
		id,
		content: [{ type: "text", text }],
		source: { kind: "user" }
	}, { surfaceOp: "append" });
}

function serviceFor(session) {
	const service = Object.create(LastTurnDeleteService.prototype);
	const agent = {
		session,
		status: "idle",
		runMaintenance: (task) => task()
	};
	service.ctx = {
		agents: { get: (id) => id === session.id ? agent : void 0 },
		sessions: { flush: async () => {} }
	};
	return service;
}

function assertPluginMarkerLifecycle(events) {
	let turn = null;
	let step = null;
	for (const event of events) {
		const data = event.data ?? {};
		if (event.type === "turn/start") {
			turn = data.turn;
			step = null;
		} else if (event.type === "step/start") {
			step = data.step;
		} else if (event.type === "step/end") {
			step = null;
		} else if (event.type === "turn/end") {
			turn = null;
			step = null;
		} else if (event.type === "developer/message"
			&& data.message?.source?.kind === deletionMarkerSource().kind) {
			assert.equal(turn !== null && step !== null, true);
			assert.equal(data.turn, turn);
			assert.equal(data.step, step);
		}
	}
	return { turn, step };
}

test("delete RPC keeps its marker out of the next live Session model request", async () => {
	const session = Session.create("delete-rpc-context-test");
	appendUser(session, "old", "old request");
	const service = serviceFor(session);
	const result = await service.delete({ sessionId: session.id, messageId: "old" });
	assert.equal(result.ok, true);
	const events = session.snapshotEvents();
	assert.deepEqual(events.map((event) => event.type), [
		"user/message",
		"turn/start",
		"step/start",
		"developer/message",
		"step/end",
		"turn/end"
	]);
	assert.deepEqual(events[3].data.message.content, []);
	assert.equal(events[3].data.turn, 1);
	assert.equal(events[3].data.step, 1);
	assert.deepEqual(assertPluginMarkerLifecycle(events), { turn: null, step: null });
	appendUser(session, "new", "帮我生成一个打工小强头像");
	assert.deepEqual(session.deriveMessages().map((message) => message.id), ["new"]);
});

test("live inspection upgrades a legacy textual marker without losing deletion history", async () => {
	const session = Session.create("legacy-marker-upgrade-test");
	appendUser(session, "old");
	session.append("user/message", {
		role: "user",
		id: "legacy-marker",
		content: [{ type: "text", text: "（本条消息及其全部回复已被用户删除，请忽略）" }],
		source: deletionMarkerSource()
	}, {
		surfaceOp: { op: "replace", startSeq: 0, endSeq: 0 },
		sourceEventSeqs: [0]
	});
	appendUser(session, "new");
	const service = serviceFor(session);
	const inspection = await service.resolveInspection(session.id);
	assert.equal(inspection.events.length, 8);
	assert.equal(inspection.events[5].type, "developer/message");
	assert.deepEqual(assertPluginMarkerLifecycle(inspection.events), { turn: null, step: null });
	assert.equal(service.appendLegacyMarkerUpgrades(session), 0);
	assert.deepEqual(session.deriveMessages().map((message) => message.id), ["new"]);
	assert.deepEqual(collectDeletedMessages(session.snapshotEvents()), [{ messageId: "old", seq: 0 }]);
});

test("legacy marker upgrade after a closed turn opens a maintenance turn", async () => {
	const session = Session.create("legacy-marker-closed-turn-test");
	session.append("turn/start", { turn: 1 });
	session.append("step/start", { turn: 1, step: 1 });
	appendUser(session, "old");
	session.append("step/end", { turn: 1, step: 1 });
	session.append("turn/end", { turn: 1, reason: { kind: "completed" } });
	session.append("user/message", {
		role: "user",
		id: "legacy-marker",
		content: [{ type: "text", text: "（本条消息及其全部回复已被用户删除，请忽略）" }],
		source: deletionMarkerSource()
	}, {
		surfaceOp: { op: "replace", startSeq: 2, endSeq: 2 },
		sourceEventSeqs: [2]
	});

	const service = serviceFor(session);
	const inspection = await service.resolveInspection(session.id);
	const marker = inspection.events.find((event) => event.type === "developer/message"
		&& event.data.message.source.kind === deletionMarkerSource().kind);
	assert.ok(marker);
	assert.equal(marker.data.turn, 2);
	assert.equal(marker.data.step, 1);
	assert.deepEqual(assertPluginMarkerLifecycle(inspection.events), { turn: null, step: null });
});
