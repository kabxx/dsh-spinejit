import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { loadSpineConfigToml } from "@spinejit/spine-sdk/host";
import { SpineAgent } from "../dist/agent.js";
import { checkpointBuild } from "../dist/checkpoint-runtime.js";
import { LatestCheckpoint } from "../dist/reopen-checkpoint.js";

const zstdCompress = promisify(zlib.zstdCompress);
const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));

test("the latest checkpoint is version-scoped and validates its committed prefix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-cache-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  const cache = join(directory, "plugins", ...manifest.name.split("/"), `v${manifest.version}`, "checkpoints", "latest.json.zst");
  const signal = new AbortController();
  const agent = { id: "session-checkpoint-test", session: { header: {} } };
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const cacheFor = (build = "original-build", config = "") => new LatestCheckpoint(agent, host, build, config);
  const store = cacheFor();
  await writeFile(log, "fixture log");
  const first = { seq: 0, type: "session/end-seed", ts: 100, data: { inherited: false } };
  const second = { seq: 1, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } };
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  await store.write([first], payload, signal.signal);
  assert.deepEqual(await store.read([{ ...first, ts: 200 }, second], signal.signal), { ...payload, through: 0 });
  await store.write([first, second], payload, signal.signal);
  assert.deepEqual(await readdir(dirname(cache)), ["latest.json.zst"]);
  assert.deepEqual(await cacheFor().read([first, second], signal.signal), { ...payload, through: 1 });
  assert.equal(await cacheFor("updated-build").read([first, second], signal.signal), undefined);
  assert.equal(await cacheFor("original-build", "changed-config").read([first, second], signal.signal), undefined);
  assert.equal(await cacheFor().read([first, { ...second, data: { ...second.data, turn: 5 } }], signal.signal), undefined);
  await writeFile(cache, "interrupted write");
  assert.equal(await cacheFor().read([first, second], signal.signal), undefined);
  signal.abort();
  await assert.rejects(cacheFor().read([first, second], signal.signal), { name: "AbortError" });
  await assert.rejects(cacheFor().write([first, second], payload, signal.signal), { name: "AbortError" });
  assert.equal(await readFile(cache, "utf8"), "interrupted write");
});

test("successive saves only hash the new suffix, including after a validated restore", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-incremental-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  await writeFile(log, "fixture log");
  const agent = { id: "session-checkpoint-incremental", session: { header: {} } };
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const makeStore = () => new LatestCheckpoint(agent, host, "build", "");
  const visits = [0, 0, 0];
  const events = visits.map((_, seq) => {
    const data = Object.freeze({ turn: seq + 1, reason: { kind: "completed" } });
    return Object.freeze({
      seq,
      time: 1000 + seq,
      type: "turn/end",
      get data() {
        visits[seq]++;
        return data;
      },
    });
  });
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  const signal = new AbortController().signal;
  const store = makeStore();
  await store.write(events.slice(0, 1), payload, signal);
  await store.write(events.slice(0, 2), payload, signal);
  assert.deepEqual(visits, [1, 1, 0]);

  const reopened = makeStore();
  assert.deepEqual(await reopened.read(events, signal), { ...payload, through: 1 });
  assert.deepEqual(visits, [2, 2, 0]);
  reopened.markRestored(1);
  await reopened.write(events, payload, signal);
  assert.deepEqual(visits, [2, 2, 1]);
  assert.deepEqual(await makeStore().read(events, signal), { ...payload, through: 2 });
  const edited = [{ seq: 0, time: 1000, type: "turn/end", data: { turn: 99, reason: { kind: "completed" } } }, ...events.slice(1)];
  assert.equal(await makeStore().read(edited, signal), undefined);
});

test("a live store reuses its log location until the log is moved or removed", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-location-"));
  const original = join(directory, "original");
  const moved = join(directory, "moved");
  const removed = join(directory, "removed");
  const log = (parent) => join(parent, "session.v4.jsonl.zstd");
  const checkpoint = (parent) => join(parent, "plugins", ...manifest.name.split("/"), `v${manifest.version}`, "checkpoints", "latest.json.zst");
  await mkdir(original);
  await writeFile(log(original), "fixture log");
  let location = original;
  let lookups = 0;
  const host = {
    sessionPersistence: { async stat() {
      lookups++;
      return location && { location: { kind: "jsonl", path: log(location) } };
    } },
    sessions: { async flush() { return true; } },
  };
  const agent = { id: "session-checkpoint-location", session: { header: {} } };
  const store = new LatestCheckpoint(agent, host, "build", "");
  const signal = new AbortController().signal;
  const events = Array.from({ length: 5 }, (_, seq) => ({ seq, type: "turn/end", data: { turn: seq } }));
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  await store.write(events.slice(0, 1), payload, signal);
  await store.write(events.slice(0, 2), payload, signal);
  assert.deepEqual(await store.read(events, signal), { ...payload, through: 1 });
  assert.equal(lookups, 1);

  await rename(original, moved);
  location = moved;
  await store.write(events.slice(0, 3), payload, signal);
  assert.deepEqual(await store.read(events, signal), { ...payload, through: 2 });
  assert.equal(lookups, 2);
  await assert.rejects(readdir(original), { code: "ENOENT" });

  // A remaining session directory without its log is not a write target.
  const saved = await readFile(checkpoint(moved));
  await rename(log(moved), join(moved, "detached-log"));
  await store.write(events.slice(0, 4), payload, signal);
  assert.deepEqual(await readFile(checkpoint(moved)), saved);
  assert.equal(lookups, 3);

  await rename(moved, removed);
  location = undefined;
  await store.write(events, payload, signal);
  assert.equal(lookups, 4);
  await assert.rejects(readdir(moved), { code: "ENOENT" });
});

test("a cache hit can be cancelled during prefix validation before importing or replaying history", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-validate-cancel-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  await writeFile(log, "fixture log");
  const owner = new AbortController();
  const reason = new Error("plugin unloaded during checkpoint validation");
  const config = loadSpineConfigToml();
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const prefix = Array.from({ length: 512 }, (_, seq) => ({ seq, time: 1000 + seq, type: "turn/end", data: { turn: seq } }));
  let eventReads = 0;
  let validated = 0;
  const events = prefix.map((event) => ({
    ...event,
    get type() { eventReads++; return event.type; },
    get data() {
      if (++validated === 1) setImmediate(() => owner.abort(reason));
      return event.data;
    },
  }));
  const agent = { id: "session-checkpoint-validate-cancel", session: { header: {}, snapshotEvents: () => events } };
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  const store = new LatestCheckpoint(agent, host, checkpointBuild(), config);
  await store.write(prefix, payload, owner.signal);
  await assert.rejects(SpineAgent.create(agent, config, () => {}, () => {}, host, owner.signal), (error) => error === reason);
  assert.ok(validated > 0 && validated < events.length, `unexpected validation count ${validated}`);
  assert.equal(eventReads, events.length + validated, "only the Fork boundary scan and validation should read events");
});

test("cancellation during storage lookup rejects without reading history for a fallback", async () => {
  const owner = new AbortController();
  const reason = new Error("plugin unloaded during cache lookup");
  let typeReads = 0;
  const event = { seq: 0, get type() { typeReads++; return "turn/end"; } };
  const agent = { id: "session-checkpoint-cancel", session: { header: {}, snapshotEvents: () => [event] } };
  const host = {
    sessionPersistence: { async stat() { owner.abort(reason); throw reason; } },
    sessions: { async flush() { return true; } },
  };
  await assert.rejects(SpineAgent.create(agent, loadSpineConfigToml(), () => {}, () => {}, host, owner.signal), (error) => error === reason);
  assert.equal(typeReads, 1, "only the initial Fork boundary scan should read the event");
});

test("an in-progress replay yields to a reload and stops reading the log", async () => {
  const owner = new AbortController();
  const reason = new Error("plugin unloaded during replay");
  let replayed = 0;
  const events = Array.from({ length: 512 }, (_, seq) => {
    let reads = 0;
    return { seq, get type() {
      // Each event is read once by the initial Fork boundary scan.
      if (++reads === 2) {
        replayed++;
        if (seq === 0) setImmediate(() => owner.abort(reason));
      }
      return "turn/end";
    } };
  });
  const agent = { id: "session-replay-cancel", session: { header: {}, snapshotEvents: () => events } };
  const host = {
    sessionPersistence: { async stat() { return undefined; } },
    sessions: { async flush() { return true; } },
  };
  await assert.rejects(SpineAgent.create(agent, loadSpineConfigToml(), () => {}, () => {}, host, owner.signal), (error) => error === reason);
  assert.ok(replayed > 0 && replayed < events.length, `unexpected replay count ${replayed}`);
});

test("prefix validation skips large non-Spine payloads without touching or serializing them", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-skip-heavy-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  await writeFile(log, "fixture log");
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const agent = { id: "session-checkpoint-skip-heavy", session: { header: {} } };
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  const signal = new AbortController().signal;
  const touched = [];
  const trap = (label) => ({
    get() {
      touched.push(label);
      return "should-not-read";
    },
    enumerable: true,
  });

  const nonSpineToolCall = {
    seq: 0,
    time: 1000,
    type: "tool/call",
    data: { turn: 1, step: 0, callId: "call-read", name: "read" },
  };
  Object.defineProperty(nonSpineToolCall.data, "arguments", trap("tool/call.arguments"));

  const toolResultMessage = {
    role: "tool",
    source: { kind: "tool" },
    toolCallId: "call-read",
    isError: false,
  };
  Object.defineProperty(toolResultMessage, "content", trap("tool/result.content"));
  const toolResult = {
    seq: 1,
    time: 1001,
    type: "tool/result",
    surfaceOp: "append",
    data: { turn: 1, step: 0, message: toolResultMessage },
  };

  const reasoningBlock = { type: "reasoning" };
  Object.defineProperty(reasoningBlock, "text", trap("assistant.reasoning.text"));
  const toolCallBlock = { type: "tool-call", id: "call-edit", name: "edit" };
  Object.defineProperty(toolCallBlock, "arguments", trap("assistant.tool-call.arguments"));
  const replayResponse = { kind: "pi-ai", api: "anthropic-messages" };
  Object.defineProperty(replayResponse, "raw", trap("assistant.replayState.raw"));
  const textRun = { type: "text-chunks", time0: 1002, index: 0, dt: [0] };
  Object.defineProperty(textRun, "texts", trap("assistant.stream.texts"));
  const assistantEvent = {
    seq: 2,
    time: 1002,
    type: "assistant/message",
    surfaceOp: "append",
    data: {
      interrupted: false,
      usage: { inputTokens: 120, cacheReadTokens: 80, cacheWriteTokens: 0 },
      stream: [textRun, { type: "chunk", time: 1002, chunk: { type: "finish", reason: { kind: "stop" } } }],
      message: {
        role: "assistant",
        source: { kind: "assistant", replayState: { response: replayResponse } },
        content: [reasoningBlock, { type: "text", text: "Done." }, toolCallBlock],
      },
    },
  };

  const requestHeader = { seq: 3, time: 1003, type: "request/header" };
  Object.defineProperty(requestHeader, "data", trap("request/header.data"));

  const treeSnapshot = { seq: 4, time: 1004, type: "plugin:spinejit/tree", ignorable: true };
  Object.defineProperty(treeSnapshot, "data", trap("plugin:spinejit/tree.data"));

  const jobEvent = { seq: 5, time: 1005, type: "job/registered" };
  Object.defineProperty(jobEvent, "data", trap("job/registered.data"));

  const events = [nonSpineToolCall, toolResult, assistantEvent, requestHeader, treeSnapshot, jobEvent];
  const writer = new LatestCheckpoint(agent, host, "build", "");
  await writer.write(events, payload, signal);
  const reader = new LatestCheckpoint(agent, host, "build", "");
  assert.deepEqual(await reader.read(events, signal), { ...payload, through: 5 });
  assert.deepEqual(touched, []);
});

test("prefix validation detects mutations in every Spine-relevant event field", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-mutations-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  await writeFile(log, "fixture log");
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const agent = { id: "session-checkpoint-mutations", session: { header: {} } };
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };
  const signal = new AbortController().signal;

  const baseEvents = () => [
    { seq: 0, time: 1000, type: "session/end-seed", data: { inherited: false } },
    { seq: 1, time: 1001, type: "turn/start", data: { turn: 1 } },
    {
      seq: 2,
      time: 1002,
      type: "agent/inbox/spliced",
      data: {
        inserted: [{
          id: "u1",
          role: "user",
          source: { kind: "user" },
          content: [
            { type: "text", text: "hi" },
            { type: "image", attachment: { attachmentId: "img-1", mediaType: "image/png", bytes: 128, width: 10, height: 10 } },
            { type: "file", attachment: { attachmentId: "file-1", name: "notes.txt", bytes: 64 } },
          ],
        }],
      },
    },
    {
      seq: 3,
      time: 1003,
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "u1",
        role: "user",
        source: { kind: "user" },
        content: [
          { type: "text", text: "hi" },
          { type: "image", attachment: { attachmentId: "img-1", mediaType: "image/png", bytes: 128, width: 10, height: 10 } },
          { type: "file", attachment: { attachmentId: "file-1", name: "notes.txt", bytes: 64 } },
        ],
      },
    },
    { seq: 4, time: 1004, type: "plugin:spinejit/user-anchors", ignorable: true, data: { anchors: [{ seq: 3, anchor: 1 }] } },
    {
      seq: 5,
      time: 1005,
      type: "developer/message",
      surfaceOp: "append",
      data: { turn: 1, step: 0, message: { role: "developer", source: { kind: "spine", sampling: true }, content: [] } },
    },
    {
      seq: 6,
      time: 1006,
      type: "assistant/message",
      surfaceOp: "append",
      data: {
        interrupted: false,
        usage: { inputTokens: 100, cacheReadTokens: 20, cacheWriteTokens: 0 },
        stream: [{ type: "chunk", time: 1006, chunk: { type: "finish", reason: { kind: "stop" } } }],
        message: {
          role: "assistant",
          source: { kind: "assistant", replayState: { response: { kind: "pi-ai", api: "anthropic-messages" } } },
          content: [{ type: "text", text: "opening" }, { type: "tool-call", id: "sc1", name: "spine_open", arguments: "{\"goal\":\"a\"}" }],
        },
      },
    },
    {
      seq: 7,
      time: 1007,
      type: "tool/call",
      data: { turn: 1, step: 0, callId: "sc1", name: "spine_open", arguments: "{\"goal\":\"a\"}" },
    },
    {
      seq: 8,
      time: 1008,
      type: "tool/result",
      surfaceOp: "append",
      sourceEventSeqs: [7],
      data: { turn: 1, step: 0, message: { role: "tool", source: { kind: "tool" }, toolCallId: "sc1", isError: false, content: [] } },
    },
    {
      seq: 9,
      time: 1009,
      type: "user/message",
      surfaceOp: "append",
      data: {
        id: "arr1",
        role: "user",
        source: { kind: "spine-arrival", arrival: { producer: [1, 1], outcome: "completed", text: "ok" } },
        content: [{ type: "text", text: "arrival" }],
      },
    },
    {
      seq: 10,
      time: 1010,
      type: "user/message",
      surfaceOp: { op: "replace", startSeq: 3, endSeq: 9 },
      data: {
        id: "cmp1",
        role: "user",
        source: {
          kind: "spine-compact",
          barrier: { schema: "spine.compact.barrier.v1", thread: "t", previous_epoch: 0, next_epoch: 1, boundary: 9, replacement_boundaries: [10] },
          retainedSeqs: [],
          droppedReasoningSeqs: [],
        },
        content: [{ type: "text", text: "summary" }],
      },
    },
    { seq: 11, time: 1011, type: "plugin:spinejit/without-reasoning", ignorable: true, data: { seqs: [6] } },
    { seq: 12, time: 1012, type: "step/end", data: { turn: 1, step: 0 } },
    { seq: 13, time: 1013, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
  ];

  const store = new LatestCheckpoint(agent, host, "build", "");
  await store.write(baseEvents(), payload, signal);

  // Ordinary session/end-seed time drift on reopen still hits cache.
  const reseeded = baseEvents();
  reseeded[0].time = 9999;
  assert.deepEqual(await new LatestCheckpoint(agent, host, "build", "").read(reseeded, signal), { ...payload, through: 13 });

  const mutations = [
    ["session/end-seed inherited", (e) => { e[0].data.inherited = true; }],
    ["turn/start turn", (e) => { e[1].data.turn = 2; }],
    ["inbox spliced user text", (e) => { e[2].data.inserted[0].content[0].text = "bye"; }],
    ["inbox spliced user image attachment", (e) => { e[2].data.inserted[0].content[1].attachment.attachmentId = "img-2"; }],
    ["inbox spliced user file attachment", (e) => { e[2].data.inserted[0].content[2].attachment.attachmentId = "file-2"; }],
    ["user/message text", (e) => { e[3].data.content[0].text = "edited"; }],
    ["user/message image attachment", (e) => { e[3].data.content[1].attachment.attachmentId = "img-2"; }],
    ["user/message image offloaded", (e) => { e[3].data.content[1].offloaded = true; }],
    ["user/message file attachment", (e) => { e[3].data.content[2].attachment.attachmentId = "file-2"; }],
    ["user/message source.kind", (e) => { e[3].data.source.kind = "runtime-context"; }],
    ["user-anchors payload", (e) => { e[4].data.anchors[0].anchor = 2; }],
    ["developer/message sampling flag", (e) => { e[5].data.message.source.sampling = false; }],
    ["assistant/message text", (e) => { e[6].data.message.content[0].text = "changed"; }],
    ["assistant/message interrupted", (e) => { e[6].data.interrupted = true; }],
    ["assistant/message usage", (e) => { e[6].data.usage.inputTokens = 101; }],
    ["assistant/message finish reason stop->max-tokens", (e) => { e[6].data.stream[0].chunk.reason.kind = "max-tokens"; }],
    ["assistant/message replay api", (e) => { e[6].data.message.source.replayState.response.api = "google-generative-ai"; }],
    ["spine tool/call arguments", (e) => { e[7].data.arguments = "{\"goal\":\"b\"}"; }],
    ["tool/result isError", (e) => { e[8].data.message.isError = true; }],
    ["tool/result toolCallId", (e) => { e[8].data.message.toolCallId = "sc2"; }],
    ["spine-arrival payload", (e) => { e[9].data.source.arrival.text = "tampered"; }],
    ["spine-compact barrier", (e) => { e[10].data.source.barrier.next_epoch = 2; }],
    ["surfaceOp replace range", (e) => { e[10].surfaceOp.startSeq = 4; }],
    ["without-reasoning seqs", (e) => { e[11].data.seqs = [7]; }],
    ["step/end step", (e) => { e[12].data.step = 1; }],
    ["turn/end reason", (e) => { e[13].data.reason = { kind: "aborted", reason: { kind: "user" } }; }],
    ["non-seed event time", (e) => { e[13].time = 9999; }],
  ];

  for (const [label, mutate] of mutations) {
    const mutated = baseEvents();
    mutate(mutated);
    assert.equal(
      await new LatestCheckpoint(agent, host, "build", "").read(mutated, signal),
      undefined,
      `expected mutation "${label}" to invalidate the cached checkpoint`,
    );
  }
});

test("legacy v1 checkpoint files are ignored cleanly and replaced with v2 on save", async () => {
  const directory = await mkdtemp(join(tmpdir(), "spine-reopen-v1-upgrade-"));
  const log = join(directory, "session.v4.jsonl.zstd");
  const cache = join(directory, "plugins", ...manifest.name.split("/"), `v${manifest.version}`, "checkpoints", "latest.json.zst");
  await writeFile(log, "fixture log");
  await mkdir(dirname(cache), { recursive: true });
  const legacyBytes = await zstdCompress(Buffer.from(JSON.stringify({
    schema: "spine-dsh-reopen/v1",
    identity: "legacy-id",
    through: 0,
    prefix: "legacy-prefix",
    checksum: "legacy-checksum",
    contents: "{}",
  })));
  await writeFile(cache, legacyBytes);

  const agent = { id: "session-checkpoint-v1", session: { header: {} } };
  const host = {
    sessionPersistence: { async stat() { return { location: { kind: "jsonl", path: log } }; } },
    sessions: { async flush() { return true; } },
  };
  const signal = new AbortController().signal;
  const events = [{ seq: 0, time: 1000, type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } }];
  const payload = {
    sdk: "opaque SDK state",
    host: { sourceSeqs: [], userNumbers: [], anchored: [], anchorInText: [], entered: [], plan: [], projection: null },
  };

  assert.equal(await new LatestCheckpoint(agent, host, "build", "").read(events, signal), undefined);
  const store = new LatestCheckpoint(agent, host, "build", "");
  await store.write(events, payload, signal);
  assert.deepEqual(await new LatestCheckpoint(agent, host, "build", "").read(events, signal), { ...payload, through: 0 });
});
