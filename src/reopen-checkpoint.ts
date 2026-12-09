import { createHash, randomUUID, type Hash } from "node:crypto";
import { readFileSync, renameSync } from "node:fs";
import { mkdir, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import * as zlib from "node:zlib";
import type { Agent } from "@deepseek-ai/dsh-agent";
import { lastAssistantStreamChunk, type AssistantStreamRecord, type ContentBlock, type Message } from "@deepseek-ai/dsh-llm";
import type { SessionEvent, SessionSeq } from "@deepseek-ai/dsh-session";
import { isSpineToolName } from "@spinejit/spine-sdk/host";
import { z } from "zod";

import { USER_ANCHORS } from "./anchors.js";
import type { PlanItem } from "./projection.js";
import { WITHOUT_REASONING } from "./reasoning.js";
import type { SpineProjection } from "@spinejit/spine-sdk";

export interface HostCheckpoint {
  sourceSeqs: [string, SessionSeq][];
  boundarySeqs?: [number, SessionSeq][];
  boundaryOffset?: number;
  userNumbers: [SessionSeq, number][];
  anchored: SessionSeq[];
  anchorInText: SessionSeq[];
  entered: string[];
  compactDroppedReasoning?: SessionSeq[];
  plan: PlanItem[] | null;
  projection: SpineProjection | null;
}

const manifest = createRequire(import.meta.url)("../package.json") as { name: string; version: string };
const safeSegment = /^[a-z0-9][a-z0-9._~-]*$/i;
const version = /^\d+\.\d+\.\d+(?:-[\da-z-]+(?:\.[\da-z-]+)*)?(?:\+[\da-z-]+(?:\.[\da-z-]+)*)?$/i;
const packageParts = manifest.name.split("/");
const validPackage = (packageParts.length === 1 && safeSegment.test(packageParts[0]!))
  || (packageParts.length === 2 && packageParts[0]!.startsWith("@")
    && safeSegment.test(packageParts[0]!.slice(1)) && safeSegment.test(packageParts[1]!));

const schema = "spine-dsh-reopen/v2";
const prefixYieldBatch = 256;
let hostBuild: string | undefined;
function hostBuildId(): string {
  if (hostBuild !== undefined) return hostBuild;
  const hash = createHash("sha256");
  for (const name of ["index", "agent", "anchors", "compact-range", "events", "projection", "reasoning", "spawn", "reopen-checkpoint"]) {
    hash.update(name).update(readFileSync(new URL(`./${name}.js`, import.meta.url)));
  }
  for (const specifier of ["@deepseek-ai/dsh-session", "@deepseek-ai/dsh-llm", "@spinejit/spine-sdk/host"]) {
    hash.update(specifier).update(readFileSync(new URL(import.meta.resolve(specifier))));
  }
  return hostBuild = hash.digest("hex");
}
const nonnegative = z.number().int().nonnegative();
const seqs = z.array(nonnegative);
const textSeq = z.array(z.tuple([z.string(), nonnegative]));
const planItem = z.discriminatedUnion("type", [
  z.object({ type: z.literal("source"), seq: nonnegative, anchor: nonnegative.nullable(), withoutReasoning: z.boolean() }),
  z.object({ type: z.literal("spine"), text: z.string() }),
]);
const envelope = z.object({
  schema: z.literal(schema), identity: z.string(), through: nonnegative,
  prefix: z.string(), checksum: z.string(), contents: z.string(),
});
const payloadSchema = z.object({
  sdk: z.string(), host: z.object({
    sourceSeqs: textSeq,
    boundarySeqs: z.array(z.tuple([nonnegative, nonnegative])).optional(),
    boundaryOffset: nonnegative.optional(),
    userNumbers: z.array(z.tuple([nonnegative, nonnegative])),
    anchored: seqs, anchorInText: seqs, entered: z.array(z.string()),
    compactDroppedReasoning: seqs.optional(),
    plan: z.array(planItem).nullable(), projection: z.record(z.string(), z.unknown()).nullable(),
  }),
});

// The SDK bounds the size of an individual decoded state. This is a parser
// safety limit on a single file, independent of retention or disk quotas.
const maxDecodedBytes = 256 * 1024 * 1024;
const codec = zlib as typeof zlib & {
  zstdCompress?: (input: Buffer, callback: (error: Error | null, buffer: Buffer) => void) => void;
  zstdDecompress?: (input: Buffer, opts: { maxOutputLength: number }, callback: (error: Error | null, buffer: Buffer) => void) => void;
};
function compress(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => codec.zstdCompress!(input, (error, buffer) => error ? reject(error) : resolve(buffer)));
}
function decompress(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => codec.zstdDecompress!(input, { maxOutputLength: maxDecodedBytes },
    (error, buffer) => error ? reject(error) : resolve(buffer)));
}

interface Storage { log: string; directory: string; file: string }
interface Capture { sdk: string; host: HostCheckpoint }

function missingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}

async function hasLog(storage: Storage): Promise<boolean> {
  try {
    return (await stat(storage.log)).isFile();
  } catch (error) {
    if (missingPath(error)) return false;
    throw error;
  }
}

export class LatestCheckpoint {
  readonly #identity?: string;
  #saved = -1;
  #prefix = new SessionPrefixHash();
  #location: Storage | undefined;

  constructor(readonly agent: Agent, private readonly host: Pick<Agent["ctx"], "sessionPersistence" | "sessions">, build: string, configToml: string) {
    try {
      this.#identity = digest(JSON.stringify([schema, manifest.name, manifest.version,
        build, hostBuildId(), agent.id, agent.session.header.parentSession ?? null, configToml]));
    } catch {
      // Without a trustworthy build identity, use ordinary log recovery.
    }
  }

  flush(): Promise<boolean> {
    return this.host.sessions.flush(this.agent.session);
  }

  async #storage(signal: AbortSignal): Promise<Storage | undefined> {
    if (this.#identity === undefined || !validPackage || !version.test(manifest.version)
      || !codec.zstdCompress || !codec.zstdDecompress) return;
    signal.throwIfAborted();
    const cached = this.#location;
    if (cached !== undefined) {
      const exists = await hasLog(cached);
      signal.throwIfAborted();
      if (exists) return cached;
      this.#forget(cached);
    }
    const snapshot = await this.host.sessionPersistence.stat(this.agent.id, { signal });
    signal.throwIfAborted();
    const location = (snapshot as { location?: { kind: string; path?: string } } | undefined)?.location;
    if (location?.kind !== "jsonl" || !location.path || !isAbsolute(location.path)) return;
    const directory = dirname(location.path);
    const storage = { log: location.path, directory,
      file: join(directory, "plugins", ...packageParts, `v${manifest.version}`, "checkpoints", "latest.json.zst") };
    const exists = await hasLog(storage);
    signal.throwIfAborted();
    if (exists) return this.#location = storage;
  }

  #forget(storage: Storage): void {
    if (this.#location === storage) this.#location = undefined;
  }

  async read(events: readonly SessionEvent[], signal: AbortSignal): Promise<(Capture & { through: number }) | undefined> {
    try {
      signal.throwIfAborted();
      const storage = await this.#storage(signal);
      signal.throwIfAborted();
      if (!storage) return;
      const { size } = await stat(storage.file);
      signal.throwIfAborted();
      if (size > maxDecodedBytes) return;
      const bytes = await readFile(storage.file, { signal });
      const decoded = await decompress(bytes);
      signal.throwIfAborted();
      const header = envelope.parse(JSON.parse(decoded.toString("utf8")));
      if (header.identity !== this.#identity || digest(header.contents) !== header.checksum) return;
      const prefix = new SessionPrefixHash();
      const length = header.through + 1;
      if (events[header.through]?.seq !== header.through
        || await prefix.readDigest(events, length, signal) !== header.prefix) return;
      const payload = payloadSchema.parse(JSON.parse(header.contents));
      signal.throwIfAborted();
      this.#prefix = prefix;
      return { through: header.through, sdk: payload.sdk, host: payload.host as HostCheckpoint };
    } catch {
      signal.throwIfAborted();
      return;
    }
  }

  markRestored(through: number): void {
    this.#saved = through;
  }

  needsUpdate(through: number): boolean {
    return through > this.#saved;
  }

  async write(events: readonly SessionEvent[], payload: Capture, signal: AbortSignal): Promise<void> {
    const through = events.at(-1)?.seq;
    if (through === undefined || !this.needsUpdate(through)) return;
    let storage = await this.#storage(signal);
    if (!storage) return;
    signal.throwIfAborted();
    const contents = JSON.stringify(payload);
    const raw = Buffer.from(JSON.stringify({
      schema, identity: this.#identity, through, prefix: this.#prefix.digest(events), checksum: digest(contents), contents,
    }));
    if (raw.length > maxDecodedBytes) return;
    const bytes = await compress(raw);
    signal.throwIfAborted();
    if (!this.needsUpdate(through)) return;
    if (!await hasLog(storage)) {
      this.#forget(storage);
      storage = await this.#storage(signal);
      if (!storage) return;
    }
    signal.throwIfAborted();
    const temporary = `${storage.file}.${randomUUID()}.tmp`;
    try {
      // Do not recursively recreate an absent session directory.
      let directory = storage.directory;
      for (const part of relative(directory, dirname(storage.file)).split(sep)) {
        signal.throwIfAborted();
        directory = join(directory, part);
        await mkdir(directory, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "EEXIST") throw error;
        });
      }
      await writeFile(temporary, bytes, { flag: "wx", mode: 0o600, signal });
      if (!await hasLog(storage)) {
        this.#forget(storage);
        return;
      }
      signal.throwIfAborted();
      if (!this.needsUpdate(through)) return;
      renameSync(temporary, storage.file);
      this.#saved = through;
    } catch (error) {
      signal.throwIfAborted();
      if (!missingPath(error)) throw error;
      this.#forget(storage);
    } finally {
      await unlink(temporary).catch(() => {});
    }
  }
}

function digest(text: string): string { return createHash("sha256").update(text).digest("hex"); }

class SessionPrefixHash {
  #hash: Hash = createHash("sha256");
  #length = 0;
  #last?: SessionEvent;

  digest(events: readonly SessionEvent[]): string {
    // A checkpoint store belongs to one live session. Its snapshots share
    // the same frozen events across appends, so the hashed prefix is stable.
    if (events.length < this.#length || (this.#length > 0 && events[this.#length - 1] !== this.#last)) {
      this.#hash = createHash("sha256");
      this.#length = 0;
    }
    this.#append(events, events.length);
    return this.#hash.copy().digest("hex");
  }

  async readDigest(events: readonly SessionEvent[], length: number, signal: AbortSignal): Promise<string> {
    // A restore validates the saved prefix's Spine-relevant structure and
    // metadata without re-stringifying large non-Spine payloads (tool output
    // bodies, replay states, stream deltas, tree snapshots). Yield between
    // batches so an unload can interrupt validation promptly.
    while (this.#length < length) {
      signal.throwIfAborted();
      this.#append(events, Math.min(this.#length + prefixYieldBatch, length));
      if (this.#length < length) await yieldToLoop();
    }
    signal.throwIfAborted();
    return this.#hash.copy().digest("hex");
  }

  #append(events: readonly SessionEvent[], length: number): void {
    if (this.#length >= length) return;
    const parts: string[] = [];
    for (; this.#length < length; this.#length += 1) {
      const event = events[this.#length]!;
      appendEventDigest(parts, event);
      this.#last = event;
    }
    this.#hash.update(parts.join(""));
  }
}

function pushField(out: string[], value: string | number | undefined | null): void {
  if (value === undefined || value === null) {
    out.push("\x00-");
    return;
  }
  const text = String(value);
  out.push(`\x00${text.length}:`, text);
}

function pushMessageContent(out: string[], content: readonly ContentBlock[] | undefined): void {
  if (!Array.isArray(content)) {
    out.push("\x00!");
    return;
  }
  out.push(`\x00c${content.length}`);
  for (let index = 0; index < content.length; index += 1) {
    const block = content[index];
    if (block === undefined || block === null) {
      out.push("\x01n");
      continue;
    }
    if (block.type === "text") {
      out.push("\x01t");
      pushField(out, block.text);
    } else if (block.type === "image") {
      out.push(block.offloaded === true ? "\x01i1" : "\x01i0");
      pushField(out, JSON.stringify(block.attachment ?? null));
    } else if (block.type === "file") {
      out.push("\x01f");
      pushField(out, JSON.stringify(block.attachment ?? null));
    } else if (block.type === "tool-call") {
      out.push("\x01k");
      pushField(out, block.id);
      pushField(out, block.name);
    } else if (block.type === "reasoning") {
      out.push("\x01r");
    } else {
      out.push("\x01o");
      pushField(out, (block as { type?: string }).type);
    }
  }
}

function lastFinishKind(stream: unknown): string {
  if (!Array.isArray(stream)) return "stop";
  const finish = lastAssistantStreamChunk(stream as readonly AssistantStreamRecord[], "finish");
  return typeof finish?.reason?.kind === "string" ? finish.reason.kind : "stop";
}

function replayApiTag(source: unknown): string {
  const replay = (source as { replayState?: { response?: { kind?: unknown; api?: unknown } } } | undefined)?.replayState;
  if (replay === undefined) return "";
  const response = replay.response;
  if (response?.kind === "pi-ai" && typeof response.api === "string") return `pi-ai:${response.api}`;
  return "1";
}

/**
 * Append a collision-free, allocation-light digest of one committed session
 * event covering its envelope metadata and every field Spine recovery reads,
 * while skipping large opaque payloads (tool result bodies, non-Spine tool
 * call arguments, stream chunk arrays, reasoning text, replayState blobs,
 * request headers, job logs, and Spine tree snapshots).
 */
function appendEventDigest(out: string[], event: SessionEvent): void {
  const type: string = event.type;
  const raw = event as unknown as {
    seq: number;
    time?: number;
    ignorable?: boolean;
    surfaceOp?: "append" | { op: "replace"; startSeq: number; endSeq: number };
    sourceEventSeqs?: readonly number[];
    data?: Record<string, unknown>;
  };
  const isOrdinaryEndSeed = type === "session/end-seed" && raw.data?.inherited !== true;
  const surfaceOp = raw.surfaceOp;
  const surfaceTag = surfaceOp === "append"
    ? "a"
    : surfaceOp !== undefined && typeof surfaceOp === "object"
      ? `r:${surfaceOp.startSeq}:${surfaceOp.endSeq}`
      : "";
  // DSH may timestamp the same ordinary end-seed marker differently on reopen.
  out.push(`\n${raw.seq}\x1f${type}\x1f${isOrdinaryEndSeed ? "" : (raw.time ?? "")}\x1f${raw.ignorable === true ? "1" : "0"}\x1f${surfaceTag}`);

  switch (type) {
    case "session/end-seed":
      out.push(raw.data?.inherited === true ? "\x1f1" : "\x1f0");
      break;
    case "developer/message": {
      const data = raw.data as { turn?: number; step?: number; message?: Message } | undefined;
      const message = data?.message;
      const source = message?.source as { kind?: string; sampling?: boolean } | undefined;
      out.push(`\x1f${data?.turn ?? ""}\x1f${data?.step ?? ""}\x1f${source?.sampling === true ? "1" : "0"}`);
      pushField(out, message?.role);
      pushField(out, source?.kind);
      break;
    }
    case "user/message": {
      const message = raw.data as (Message & { id?: string }) | undefined;
      const source = message?.source as {
        kind?: string;
        arrival?: unknown;
        barrier?: unknown;
        retainedSeqs?: unknown;
        droppedReasoningSeqs?: unknown;
      } | undefined;
      pushField(out, message?.id);
      pushField(out, message?.role);
      pushField(out, source?.kind);
      if (source?.kind === "spine-arrival") {
        pushField(out, JSON.stringify(source.arrival));
      } else if (source?.kind === "spine-compact") {
        pushField(out, JSON.stringify([source.barrier, source.retainedSeqs ?? null, source.droppedReasoningSeqs ?? null]));
      }
      pushMessageContent(out, message?.content);
      break;
    }
    case "assistant/message": {
      const data = raw.data as {
        interrupted?: boolean;
        stream?: unknown;
        usage?: { inputTokens?: number; cacheReadTokens?: number; cacheWriteTokens?: number };
        message?: Message;
      } | undefined;
      const message = data?.message;
      const usage = data?.usage;
      out.push(
        `\x1f${data?.interrupted === true ? "1" : "0"}\x1f${lastFinishKind(data?.stream)}`
        + `\x1f${usage?.inputTokens ?? ""}\x1f${usage?.cacheReadTokens ?? ""}\x1f${usage?.cacheWriteTokens ?? ""}`
        + `\x1f${replayApiTag(message?.source)}`,
      );
      pushField(out, message?.role);
      pushField(out, (message?.source as { kind?: string } | undefined)?.kind);
      pushMessageContent(out, message?.content);
      break;
    }
    case "tool/call": {
      const data = raw.data as { turn?: number; step?: number; callId?: string; name?: string; arguments?: string } | undefined;
      out.push(`\x1f${data?.turn ?? ""}\x1f${data?.step ?? ""}`);
      pushField(out, data?.callId);
      pushField(out, data?.name);
      if (typeof data?.name === "string" && isSpineToolName(data.name)) {
        pushField(out, data.arguments);
      }
      break;
    }
    case "tool/result": {
      const data = raw.data as { message?: Message & { toolCallId?: string; isError?: boolean } } | undefined;
      const message = data?.message;
      out.push(message?.isError === true ? "\x1f1" : "\x1f0");
      pushField(out, message?.role);
      pushField(out, (message?.source as { kind?: string } | undefined)?.kind);
      pushField(out, message?.toolCallId);
      if (Array.isArray(raw.sourceEventSeqs)) {
        out.push(`\x1fs:${raw.sourceEventSeqs.join(",")}`);
      }
      break;
    }
    case "turn/start":
      out.push(`\x1f${(raw.data as { turn?: number } | undefined)?.turn ?? ""}`);
      break;
    case "turn/end": {
      const data = raw.data as { turn?: number; reason?: { kind?: string; reason?: { kind?: string } } } | undefined;
      out.push(`\x1f${data?.turn ?? ""}\x1f${data?.reason?.kind ?? ""}\x1f${data?.reason?.reason?.kind ?? ""}`);
      break;
    }
    case "step/end": {
      const data = raw.data as { turn?: number; step?: number } | undefined;
      out.push(`\x1f${data?.turn ?? ""}\x1f${data?.step ?? ""}`);
      break;
    }
    case "agent/inbox/spliced": {
      const inserted = (raw.data as { inserted?: readonly (Message & { id?: string })[] } | undefined)?.inserted;
      if (Array.isArray(inserted)) {
        for (let index = 0; index < inserted.length; index += 1) {
          const item = inserted[index];
          if ((item?.source as { kind?: string } | undefined)?.kind === "user") {
            pushField(out, item?.id);
            pushMessageContent(out, item?.content);
          }
        }
      }
      break;
    }
    case USER_ANCHORS:
      pushField(out, JSON.stringify((raw.data as { anchors?: unknown } | undefined)?.anchors ?? null));
      break;
    case WITHOUT_REASONING:
      pushField(out, JSON.stringify((raw.data as { seqs?: unknown } | undefined)?.seqs ?? null));
      break;
    default:
      break;
  }
}
