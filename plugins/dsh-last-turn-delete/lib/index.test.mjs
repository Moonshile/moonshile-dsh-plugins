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

test("delete RPC keeps its marker out of the next live Session model request", async () => {
	const session = Session.create("delete-rpc-context-test");
	appendUser(session, "old", "old request");
	const service = serviceFor(session);
	const result = await service.delete({ sessionId: session.id, messageId: "old" });
	assert.equal(result.ok, true);
	assert.equal(session.snapshotEvents()[1].type, "developer/message");
	assert.deepEqual(session.snapshotEvents()[1].data.message.content, []);
	// Format v4 rejects a developer/message without positive turn/step.
	assert.equal(Number.isSafeInteger(session.snapshotEvents()[1].data.turn), true);
	assert.equal(Number.isSafeInteger(session.snapshotEvents()[1].data.step), true);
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
	assert.equal(inspection.events.length, 4);
	assert.equal(inspection.events[3].type, "developer/message");
	assert.equal(service.appendLegacyMarkerUpgrades(session), 0);
	assert.deepEqual(session.deriveMessages().map((message) => message.id), ["new"]);
	assert.deepEqual(collectDeletedMessages(session.snapshotEvents()), [{ messageId: "old", seq: 0 }]);
});
