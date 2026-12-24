import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import path from "node:path";
import {
  SESSIONS_PAGE_SIZE,
  SUMMARY_CACHE_COUNT_LIMIT,
  SUMMARY_CACHE_TEXT_LIMIT,
  TRANSCRIPT_BLOCK_LIMIT,
  TRANSCRIPT_CACHE_SESSION_LIMIT,
  TRANSCRIPT_CACHE_TEXT_LIMIT,
  TRANSCRIPT_TEXT_LIMIT,
  type ExternalSessionSummary,
  type ListExternalSessionsRequest,
  type ListExternalSessionsResult,
  type ReadTranscriptRequest,
  type ResolveExternalSessionResult,
  type SessionsDiagnostics,
  type SessionsProjectInput,
  type SessionProjectRef,
  type TranscriptBlock,
  type TranscriptPage,
  type TranscriptReadMode,
} from "../shared/sessions-ipc.js";
import { sessionPresentationText as presentationText } from "../shared/session-presentation.js";
import { canonicalWorkspacePath } from "./workspace-path.js";
import { claudeFormat } from "./claude-transcripts.js";
import { findJsonlFiles, isRecord, parseJsonRecord, readTranscriptPrefixLines, stringValue, type SessionFile } from "./transcript-files.js";

const MAX_TITLE_LENGTH = 92;
const LATEST_CONVERSATION_MESSAGE_LIMIT = 6;
const REVERSE_READ_CHUNK_BYTES = 64 * 1024;
const MAX_TRANSCRIPT_PREFIX_LINES = 140;
const MAX_DISPLAY_TEXT_LENGTH = 512;
const MAX_SESSION_ID_LENGTH = 512;
const MAX_SESSION_CWD_BYTES = 4 * 1024;
const MAX_PROJECT_ID_BYTES = 256;
const MAX_LIST_RESPONSE_BYTES = 512 * 1024;
const MALFORMED_NOTICE = "Some malformed transcript records were omitted.";
const TRUNCATED_NOTICE = "Some transcript content was truncated to fit this page.";

type SessionMetaPayload = { cwd?: unknown; id?: unknown; model?: unknown; originator?: unknown; parent_thread_id?: unknown; timestamp?: unknown };
/** Read-only sources (a subagent's transcript) are listed but cannot be resumed. */
type TranscriptSource = { path: string; id: string; cwd: string; revision: string; projectId: string | null; readOnly?: true };
type ListedTranscript = { summary: ExternalSessionSummary; source: TranscriptSource; fallbackTitle: string };
type SummaryCacheEntry = { summary: ListedTranscript; bytes: number };
type TranscriptCursor = { offset: number; revision: string; mode: TranscriptReadMode };
type ListCursor = { offset: number; snapshot: number };
type ListSnapshot = { id: number; requestSignature: string; summaries: ListedTranscript[] };
type CanonicalSessionsProject = SessionsProjectInput & { canonicalRoots: string[] };
type CanonicalCwdCache = Map<string, Promise<string>>;
/** What one agent's transcript says about itself. */
export type TranscriptDetails = {
  id: string;
  cwd: string;
  firstPrompt: string;
  title?: string;
  branch?: string;
  model?: string;
  originator?: string;
  parentId?: string;
  readOnly?: true;
};
export type ParsedRecord = { block?: TranscriptBlock; kind: "known" | "unknown" | "malformed" };
/** How one agent keeps its transcripts: where they are, what each says about itself, and how a line reads. */
export type SessionFormat = {
  source: ExternalSessionSummary["source"];
  kind: ExternalSessionSummary["kind"];
  findFiles(): Promise<SessionFile[]>;
  /** Titles kept outside the transcripts, read once per listing. */
  readTitles(): Promise<Map<string, string>>;
  readDetails(file: SessionFile): Promise<TranscriptDetails | null>;
  /** The title when neither a title nor a prompt is known. */
  untitled(cwd: string, id: string): string;
  parseRecord(line: string, id: string, mode: TranscriptReadMode): ParsedRecord;
};

export function createExternalSessionsReader(options: {
  codexHome: string;
  summaryLimit?: number;
  /** Claude Code's config folder; its transcripts join the list when given. */
  claudeHome?: string;
  onSummaryDiscovery?: () => void;
}) {
  const formats: SessionFormat[] = [
    codexFormat(options.codexHome),
    ...(options.claudeHome === undefined ? [] : [claudeFormat(options.claudeHome)]),
  ];
  // Every session key starts with its format's source, so a key alone says how its transcript reads.
  const formatFor = (sessionKey: string): SessionFormat | undefined =>
    formats.find((format) => sessionKey.startsWith(`${format.source}:`));
  const sourceBySessionKey = new Map<string, TranscriptSource>();
  const sourceByContentSessionKey = new Map<string, TranscriptSource>();
  const sourceSessionAliasOrder: string[] = [];
  const sourceContentAliasOrder: string[] = [];
  const summaryCache = new Map<string, SummaryCacheEntry>();
  const summaryOrder: string[] = [];
  const pageCache = new Map<string, TranscriptPage>();
  const pageKeysBySession = new Map<string, Set<string>>();
  const sessionOrder: string[] = [];
  let summaryBytes = 0;
  let decodedTranscriptBytes = 0;
  let listSnapshotGeneration = 0;
  let listSnapshot: ListSnapshot | null = null;
  const sourceAliasLimit = SUMMARY_CACHE_COUNT_LIMIT;

  const touchSummary = (key: string): void => {
    const index = summaryOrder.indexOf(key);
    if (index >= 0) summaryOrder.splice(index, 1);
    summaryOrder.push(key);
  };
  const cacheSummary = (key: string, summary: ListedTranscript): void => {
    const bytes = summaryEntryBytes(key, summary);
    const existing = summaryCache.get(key);
    if (existing) summaryBytes -= existing.bytes;
    summaryCache.set(key, { summary, bytes });
    summaryBytes += bytes;
    touchSummary(key);
    while (summaryOrder.length > SUMMARY_CACHE_COUNT_LIMIT || summaryBytes > SUMMARY_CACHE_TEXT_LIMIT) {
      const oldest = summaryOrder.shift();
      if (!oldest) break;
      const evicted = summaryCache.get(oldest);
      if (evicted) summaryBytes -= evicted.bytes;
      summaryCache.delete(oldest);
    }
  };
  const touchSession = (sessionKey: string): void => {
    const index = sessionOrder.indexOf(sessionKey);
    if (index >= 0) sessionOrder.splice(index, 1);
    sessionOrder.push(sessionKey);
  };
  const evictSession = (sessionKey: string): void => {
    const keys = pageKeysBySession.get(sessionKey);
    if (keys) for (const key of keys) {
      const page = pageCache.get(key);
      if (page) decodedTranscriptBytes -= decodedBytes(page);
      pageCache.delete(key);
    }
    pageKeysBySession.delete(sessionKey);
    const index = sessionOrder.indexOf(sessionKey);
    if (index >= 0) sessionOrder.splice(index, 1);
  };
  const cachePage = (sessionKey: string, requestCursor: string | undefined, mode: TranscriptReadMode, page: TranscriptPage): void => {
    const key = `${sessionKey}:${mode}:${page.revision}:${requestCursor ?? "start"}`;
    const previous = pageCache.get(key);
    if (previous) decodedTranscriptBytes -= decodedBytes(previous);
    pageCache.set(key, page);
    decodedTranscriptBytes += decodedBytes(page);
    let keys = pageKeysBySession.get(sessionKey);
    if (!keys) { keys = new Set(); pageKeysBySession.set(sessionKey, keys); }
    keys.add(key);
    touchSession(sessionKey);
    while (sessionOrder.length > TRANSCRIPT_CACHE_SESSION_LIMIT || decodedTranscriptBytes > TRANSCRIPT_CACHE_TEXT_LIMIT) {
      const oldest = sessionOrder[0];
      if (!oldest) break;
      evictSession(oldest);
    }
  };
  const touchAlias = <T>(map: Map<string, T>, order: string[], key: string, value: T): void => {
    map.set(key, value);
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
    order.push(key);
    while (order.length > sourceAliasLimit) {
      const oldest = order.shift();
      if (!oldest) break;
      map.delete(oldest);
    }
  };
  const cacheSourceAliases = (item: ListedTranscript): void => {
    touchAlias(sourceBySessionKey, sourceSessionAliasOrder, item.summary.sessionKey, item.source);
    touchAlias(sourceByContentSessionKey, sourceContentAliasOrder, item.summary.contentSessionKey, item.source);
  };

  return {
    async listExternalSessions(request: ListExternalSessionsRequest): Promise<ListExternalSessionsResult> {
      validateProjects(request.projects);
      const limit = Math.min(Math.max(request.limit ?? options.summaryLimit ?? SESSIONS_PAGE_SIZE, 1), 100);
      const requestSignature = listRequestSignature(request);
      let snapshot: ListSnapshot;
      let offset: number;
      if (request.cursor) {
        const cursor = decodeListCursor(request.cursor);
        if (
          !listSnapshot
          || cursor.snapshot !== listSnapshot.id
          || requestSignature !== listSnapshot.requestSignature
          || cursor.offset > listSnapshot.summaries.length
        ) throw invalidListCursor();
        snapshot = listSnapshot;
        offset = cursor.offset;
      } else {
        options.onSummaryDiscovery?.();
        const summaries = await discoverSummaries(
          formats,
          request.projects,
          summaryCache,
          touchSummary,
          cacheSummary,
        );
        snapshot = {
          id: listSnapshotGeneration + 1,
          requestSignature,
          summaries: boundSummarySnapshot(filterSummaryMetadata(summaries, request.query ?? "")),
        };
        listSnapshotGeneration = snapshot.id;
        listSnapshot = snapshot;
        offset = 0;
      }
      const page = pageWithinResponseCeiling(snapshot.summaries, offset, limit, snapshot.id);
      for (const item of page) cacheSourceAliases(item);
      const nextCursor = offset + page.length < snapshot.summaries.length
        ? encodeListCursor({ offset: offset + page.length, snapshot: snapshot.id })
        : null;
      if (!nextCursor) listSnapshot = null;
      return {
        sessions: page.map((item) => item.summary),
        nextCursor,
        total: snapshot.summaries.length,
      };
    },
    releaseListSnapshot(request: { cursor: string }): void {
      if (!listSnapshot) return;
      const cursor = decodeListCursor(request.cursor);
      if (cursor.snapshot === listSnapshot.id) listSnapshot = null;
    },
    async resolveExternalSession(request: { sessionKey: string } | string): Promise<ResolveExternalSessionResult> {
      const sessionKey = typeof request === "string" ? request : request.sessionKey;
      const source = sourceBySessionKey.get(sessionKey);
      if (!source) return { kind: "none" };
      const format = formatFor(sessionKey);
      if (!format || source.readOnly) return { kind: "none" };
      if (!source.projectId) return { kind: "add-project" };
      return { kind: "resume", projectId: source.projectId, cwd: source.cwd, sessionId: source.id, agentKind: format.kind };
    },
    async readTranscriptPage(request: { sessionKey: string; cursor?: string; mode?: TranscriptReadMode }): Promise<TranscriptPage> {
      const source = sourceBySessionKey.get(request.sessionKey) ?? sourceByContentSessionKey.get(request.sessionKey);
      const format = formatFor(request.sessionKey);
      if (!source || !format) throw new Error("Unknown external session.");
      const mode = request.mode ?? "conversation";
      let current: { revision: string; size: number };
      try { current = await currentRevision(source.path); } catch { throw transcriptReadError(); }
      const cursor = mode === "conversation"
        ? latestTranscriptCursor(request.cursor, current.revision, current.size)
        : decodeTranscriptCursor(request.cursor, current.revision, current.size, mode);
      const cacheKey = `${request.sessionKey}:${mode}:${current.revision}:${request.cursor ?? "start"}`;
      const cached = pageCache.get(cacheKey);
      if (cached) { touchSession(request.sessionKey); return cached; }
      let page: TranscriptPage;
      try { page = await streamTranscriptPage(format, source, request.sessionKey, cursor, mode); } catch { throw transcriptReadError(); }
      cachePage(request.sessionKey, request.cursor, mode, page);
      return page;
    },
    async readTranscript(request: ReadTranscriptRequest): Promise<TranscriptBlock[]> {
      const source = sourceBySessionKey.get(request.sessionKey) ?? sourceByContentSessionKey.get(request.sessionKey);
      const format = formatFor(request.sessionKey);
      if (!source || !format) throw new Error("Unknown external session.");
      const blocks: TranscriptBlock[] = [];
      let malformed = false;
      try {
        for await (const line of rawTranscriptLines(source.path, 0)) {
          const parsed = format.parseRecord(line.text, `${request.sessionKey}:${line.start}`, request.mode ?? "conversation");
          if (parsed.kind === "malformed") malformed = true;
          else if (parsed.block) blocks.push(parsed.block);
        }
      } catch {
        throw transcriptReadError();
      }
      return malformed ? [...blocks, { id: `notice:${blocks.length}`, kind: "notice", text: MALFORMED_NOTICE }] : blocks;
    },
    getDiagnostics(): SessionsDiagnostics {
      return {
        cachedSessionCount: sessionOrder.length,
        decodedTranscriptBytes,
        summaryCount: summaryCache.size,
        summaryBytes,
        resumeAliasCount: sourceBySessionKey.size,
        contentAliasCount: sourceByContentSessionKey.size,
      };
    },
  };
}

async function discoverSummaries(
  formats: SessionFormat[],
  projects: SessionsProjectInput[],
  cache: Map<string, SummaryCacheEntry>,
  touch: (key: string) => void,
  cacheSummary: (key: string, summary: ListedTranscript) => void,
): Promise<ListedTranscript[]> {
  const listed: Array<{ format: SessionFormat; file: SessionFile; titles: Map<string, string> }> = [];
  for (const format of formats) {
    const titles = await format.readTitles();
    for (const file of await format.findFiles()) listed.push({ format, file, titles });
  }
  const canonicalProjects = await canonicalizeProjects(projects);
  const canonicalCwds: CanonicalCwdCache = new Map();
  listed.sort((left, right) => right.file.updatedAt - left.file.updatedAt);
  const summaries: ListedTranscript[] = [];
  const ids = new Set<string>();
  for (const { format, file, titles } of listed) {
    const cacheKey = `${file.path}:${file.updatedAt}:${file.size}`;
    const cached = cache.get(cacheKey);
    const parsed = cached
      ? (touch(cacheKey), await remapProject(cached.summary, canonicalProjects, canonicalCwds, titles))
      : await summarizeTranscript(format, file, titles, canonicalProjects, canonicalCwds);
    if (!cached && parsed) cacheSummary(cacheKey, parsed);
    const identity = parsed ? `${format.source}:${parsed.source.id}` : "";
    if (!parsed || ids.has(identity)) continue;
    ids.add(identity);
    summaries.push(parsed);
  }
  return summaries.sort((left, right) => right.summary.updatedAt - left.summary.updatedAt);
}

async function remapProject(
  value: ListedTranscript,
  projects: CanonicalSessionsProject[],
  canonicalCwds: CanonicalCwdCache,
  titles: Map<string, string>,
): Promise<ListedTranscript> {
  const project = await projectForCwd(value.source.cwd, projects, canonicalCwds);
  return {
    summary: {
      ...value.summary,
      title: titles.get(value.source.id) || value.fallbackTitle,
      project,
      locationLabel: boundedDisplayText(project.id ? project.label : (value.source.cwd ? path.basename(value.source.cwd) : "Unknown project")),
      lifecycle: project.id && !value.source.readOnly ? "resumable" : "read-only",
    },
    source: { ...value.source, projectId: project.id },
    fallbackTitle: value.fallbackTitle,
  };
}

async function summarizeTranscript(
  format: SessionFormat,
  file: SessionFile,
  titles: Map<string, string>,
  projects: CanonicalSessionsProject[],
  canonicalCwds: CanonicalCwdCache,
): Promise<ListedTranscript | null> {
  const details = await format.readDetails(file);
  if (!details || details.id.length > MAX_SESSION_ID_LENGTH) return null;
  const { id, cwd, firstPrompt, branch, model, originator, parentId, readOnly } = details;
  if (Buffer.byteLength(cwd, "utf8") > MAX_SESSION_CWD_BYTES) return null;
  const project = await projectForCwd(cwd, projects, canonicalCwds);
  const fallback = titleFromText(details.title ?? "") || titleFromText(firstPrompt) || titleFromText(format.untitled(cwd, id));
  const title = titles.get(id) || fallback;
  const sessionKey = `${format.source}:${opaqueSessionToken(id, file.updatedAt)}`;
  const contentId = boundedSessionIdentity(id);
  const summary: ExternalSessionSummary = {
    sessionKey,
    lineageKey: `${format.source}:${boundedSessionIdentity(parentId ?? id)}`,
    contentSessionKey: `${format.source}:${contentId}`,
    parentContentSessionKey: parentId
      ? `${format.source}:${boundedSessionIdentity(parentId)}`
      : null,
    delegatedRunCount: 0,
    source: format.source,
    kind: format.kind,
    title,
    ...(firstPrompt ? { snippet: boundedDisplayText(firstPrompt) } : {}),
    project,
    locationLabel: boundedDisplayText(project.id ? project.label : (cwd ? path.basename(cwd) : "Unknown project")),
    updatedAt: file.updatedAt,
    lifecycle: project.id && !readOnly ? "resumable" : "read-only",
    ...(branch ? { branch: boundedDisplayText(branch) } : {}),
    ...(model ? { model: boundedDisplayText(model) } : {}),
    ...(originator ? { originator: boundedDisplayText(originator) } : {}),
  };
  const source: TranscriptSource = {
    path: file.path,
    id,
    cwd,
    revision: revisionFrom(file.updatedAt, file.size),
    projectId: project.id,
    ...(readOnly ? { readOnly } : {}),
  };
  return { summary, source, fallbackTitle: fallback };
}

async function streamTranscriptPage(
  format: SessionFormat,
  source: TranscriptSource,
  sessionKey: string,
  cursor: TranscriptCursor,
  mode: TranscriptReadMode,
): Promise<TranscriptPage> {
  if (mode === "conversation") {
    return streamLatestConversationPage(format, source, sessionKey, cursor);
  }

  const blocks: TranscriptBlock[] = [];
  let textBytes = 0;
  let partialNotice: string | null = null;
  const pageLimit = (): number => TRANSCRIPT_BLOCK_LIMIT - (partialNotice ? 1 : 0);
  const makePage = (nextOffset: number | null): TranscriptPage => ({
    sessionKey,
    blocks: partialNotice ? appendPartialNotice(blocks, textBytes, partialNotice) : blocks,
    nextCursor: nextOffset === null ? null : encodeTranscriptCursor({ offset: nextOffset, revision: cursor.revision, mode }),
    revision: cursor.revision,
    partial: Boolean(partialNotice),
  });
  for await (const line of rawTranscriptLines(source.path, cursor.offset)) {
    const parsed = format.parseRecord(line.text, `${sessionKey}:${line.start}`, mode);
    if (parsed.kind === "malformed") {
      if (!partialNotice && !canAppendNotice(blocks, textBytes, MALFORMED_NOTICE)) return makePage(line.start);
      partialNotice = MALFORMED_NOTICE;
      continue;
    }
    if (!parsed.block) continue;
    const block = parsed.block;
    const blockBytes = Buffer.byteLength(block.text, "utf8");
    if (blocks.length >= pageLimit()) return makePage(line.start);
    const pendingNoticeBytes = partialNotice ? Buffer.byteLength(partialNotice, "utf8") + 1 : 0;
    if (textBytes + blockBytes + (blocks.length ? 1 : 0) + pendingNoticeBytes > TRANSCRIPT_TEXT_LIMIT) {
      if (partialNotice) return makePage(line.start);
      if (!blocks.length) {
        partialNotice = TRUNCATED_NOTICE;
        const text = truncateUtf8(block.text, TRANSCRIPT_TEXT_LIMIT - Buffer.byteLength(TRUNCATED_NOTICE, "utf8") - 1);
        blocks.push({ ...block, text });
        textBytes = Buffer.byteLength(text, "utf8");
        return makePage(line.nextOffset);
      }
      return makePage(line.start);
    }
    blocks.push(block);
    textBytes += blockBytes + (blocks.length > 1 ? 1 : 0);
    if (blocks.length >= pageLimit()) return makePage(line.nextOffset);
  }
  return makePage(null);
}

async function streamLatestConversationPage(
  format: SessionFormat,
  source: TranscriptSource,
  sessionKey: string,
  cursor: TranscriptCursor,
): Promise<TranscriptPage> {
  const newestFirst: TranscriptBlock[] = [];
  let malformed = false;
  let earlier = false;
  for await (const line of rawTranscriptLinesReverse(source.path, cursor.offset)) {
    const parsed = format.parseRecord(line.text, `${sessionKey}:${line.start}`, "conversation");
    if (parsed.kind === "malformed") {
      malformed = true;
      continue;
    }
    if (!parsed.block) continue;
    if (newestFirst.length >= LATEST_CONVERSATION_MESSAGE_LIMIT) {
      earlier = true;
      break;
    }
    newestFirst.push(parsed.block);
  }

  const noticeReserve = Buffer.byteLength(TRUNCATED_NOTICE, "utf8") + 1;
  let remainingBytes = Math.max(0, TRANSCRIPT_TEXT_LIMIT - noticeReserve);
  let truncated = false;
  const fittedNewestFirst: TranscriptBlock[] = [];
  for (const block of newestFirst) {
    const separatorBytes = fittedNewestFirst.length ? 1 : 0;
    if (remainingBytes <= separatorBytes) {
      truncated = true;
      break;
    }
    const available = remainingBytes - separatorBytes;
    const text = truncateUtf8(block.text, available);
    if (!text) {
      truncated = true;
      break;
    }
    if (text !== block.text) truncated = true;
    fittedNewestFirst.push({ ...block, text });
    remainingBytes -= Buffer.byteLength(text, "utf8") + separatorBytes;
  }

  const blocks = fittedNewestFirst.reverse();
  const notice = truncated ? TRUNCATED_NOTICE : malformed ? MALFORMED_NOTICE : null;
  return {
    sessionKey,
    blocks: notice ? [...blocks, { id: `notice:${blocks.length}`, kind: "notice", text: notice }] : blocks,
    nextCursor: null,
    revision: cursor.revision,
    partial: Boolean(notice),
    ...(earlier ? { earlier } : {}),
  };
}

async function* rawTranscriptLines(filePath: string, start: number): AsyncGenerator<{ start: number; nextOffset: number; text: string }> {
  const stream = createReadStream(filePath, { start });
  // Pieces of the unfinished line; joined once at its newline, so a long line is not rescanned per chunk.
  let pending: Buffer[] = [];
  let pendingBytes = 0;
  let offset = start;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      let lineStart = 0;
      for (let newline = bytes.indexOf(0x0a); newline >= 0; newline = bytes.indexOf(0x0a, lineStart)) {
        const piece = bytes.subarray(lineStart, newline);
        const rawLine = pendingBytes ? Buffer.concat([...pending, piece]) : piece;
        const content = rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine;
        const nextOffset = offset + rawLine.length + 1;
        yield { start: offset, nextOffset, text: content.toString("utf8") };
        offset = nextOffset;
        pending = [];
        pendingBytes = 0;
        lineStart = newline + 1;
      }
      if (lineStart < bytes.length) {
        pending.push(bytes.subarray(lineStart));
        pendingBytes += bytes.length - lineStart;
      }
    }
    if (pendingBytes) yield { start: offset, nextOffset: offset + pendingBytes, text: Buffer.concat(pending).toString("utf8") };
  } finally {
    stream.destroy();
  }
}

async function* rawTranscriptLinesReverse(
  filePath: string,
  endExclusive: number,
): AsyncGenerator<{ start: number; text: string }> {
  const handle = await open(filePath, "r");
  let position = endExclusive;
  // Pieces of the line after `position`, latest-read first.
  let pending: Buffer[] = [];
  const takeLine = (head: Buffer): Buffer => {
    const line = pending.length ? Buffer.concat([head, ...pending.reverse()]) : head;
    pending = [];
    return line;
  };
  try {
    while (position > 0) {
      const length = Math.min(REVERSE_READ_CHUNK_BYTES, position);
      position -= length;
      const chunk = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(chunk, 0, length, position);
      const bytes = chunk.subarray(0, bytesRead);
      let segmentEnd = bytes.length;
      for (let index = bytes.length - 1; index >= 0; index -= 1) {
        if (bytes[index] !== 0x0a) continue;
        const rawLine = takeLine(bytes.subarray(index + 1, segmentEnd));
        const content = rawLine.at(-1) === 0x0d ? rawLine.subarray(0, -1) : rawLine;
        if (content.length) yield { start: position + index + 1, text: content.toString("utf8") };
        segmentEnd = index;
      }
      if (segmentEnd) pending.push(bytes.subarray(0, segmentEnd));
    }
    if (pending.length) {
      const rest = takeLine(Buffer.alloc(0));
      const content = rest.at(-1) === 0x0d ? rest.subarray(0, -1) : rest;
      if (content.length) yield { start: 0, text: content.toString("utf8") };
    }
  } finally {
    await handle.close();
  }
}

function canAppendNotice(blocks: TranscriptBlock[], textBytes: number, notice: string): boolean {
  return blocks.length < TRANSCRIPT_BLOCK_LIMIT
    && textBytes + Buffer.byteLength(notice, "utf8") + (blocks.length ? 1 : 0) <= TRANSCRIPT_TEXT_LIMIT;
}

function appendPartialNotice(blocks: TranscriptBlock[], textBytes: number, notice: string): TranscriptBlock[] {
  return canAppendNotice(blocks, textBytes, notice)
    ? [...blocks, { id: `notice:${blocks.length}`, kind: "notice", text: notice }]
    : blocks;
}

function codexFormat(codexHome: string): SessionFormat {
  return {
    source: "external-codex",
    kind: "codex",
    findFiles: () => findJsonlFiles(path.join(codexHome, "sessions")),
    readTitles: () => readCodexSessionTitleIndex(codexHome),
    readDetails: readCodexDetails,
    untitled: (cwd, id) => (cwd ? `${path.basename(cwd)} Codex session` : id),
    parseRecord: parseCodexRecord,
  };
}

async function readCodexDetails(file: SessionFile): Promise<TranscriptDetails | null> {
  let lines: string[];
  try { lines = await readTranscriptPrefixLines(file.path, MAX_TRANSCRIPT_PREFIX_LINES); } catch { return null; }
  let meta: SessionMetaPayload | null = null;
  let firstPrompt = "";
  for (const line of lines) {
    const record = parseJsonRecord(line);
    if (!record) continue;
    if (record.type === "session_meta" && isRecord(record.payload)) { meta = record.payload as SessionMetaPayload; continue; }
    if (!firstPrompt) {
      const candidate = presentationText(extractUserText(record));
      if (candidate) firstPrompt = candidate;
    }
    if (meta && firstPrompt) break;
  }
  const model = stringValue(meta?.model);
  const originator = stringValue(meta?.originator);
  const parentId = stringValue(meta?.parent_thread_id);
  return {
    id: stringValue(meta?.id) ?? idFromFilename(file.path),
    cwd: stringValue(meta?.cwd) ?? "",
    firstPrompt,
    ...(model ? { model } : {}),
    ...(originator ? { originator } : {}),
    ...(parentId ? { parentId } : {}),
  };
}

function parseCodexRecord(
  line: string,
  id: string,
  mode: TranscriptReadMode,
): ParsedRecord {
  const record = parseJsonRecord(line);
  if (!record) return { kind: "malformed" };
  if (record.type !== "response_item" || !isRecord(record.payload)) return { kind: "unknown" };
  const payload = record.payload;
  if (payload.type !== "message" || !isTranscriptRole(payload.role) || !Array.isArray(payload.content)) return { kind: "unknown" };
  const sourceText = payload.content.flatMap((item) => isRecord(item) ? [stringValue(item.text) ?? stringValue(item.input_text) ?? stringValue(item.output_text) ?? ""] : []).join("\n").trim();
  if (mode === "conversation" && payload.role === "system") return { kind: "known" };
  const text = mode === "conversation" && payload.role === "user"
    ? presentationText(sourceText)
    : sourceText;
  return text ? { kind: "known", block: { id, kind: "message", role: payload.role, text } } : { kind: "unknown" };
}

function isTranscriptRole(value: unknown): value is "user" | "assistant" | "system" { return value === "user" || value === "assistant" || value === "system"; }
function decodedBytes(page: TranscriptPage): number { return page.blocks.reduce((total, block) => total + Buffer.byteLength(block.text, "utf8"), 0); }
function encodeTranscriptCursor(value: TranscriptCursor): string { return Buffer.from(JSON.stringify(value), "utf8").toString("base64url"); }
function decodeTranscriptCursor(value: string | undefined, revision: string, size: number, mode: TranscriptReadMode): TranscriptCursor {
  if (!value) return { offset: 0, revision, mode };
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
    if (!isTranscriptCursor(parsed) || parsed.revision !== revision || parsed.mode !== mode || parsed.offset > size) throw new Error("invalid");
    return parsed;
  } catch { throw new Error("Transcript cursor is invalid or stale."); }
}
function latestTranscriptCursor(value: string | undefined, revision: string, size: number): TranscriptCursor {
  if (value) throw new Error("Transcript cursor is invalid or stale.");
  return { offset: size, revision, mode: "conversation" };
}
function isTranscriptCursor(value: unknown): value is TranscriptCursor {
  return isRecord(value)
    && typeof value.offset === "number"
    && Number.isInteger(value.offset)
    && value.offset >= 0
    && typeof value.revision === "string"
    && (value.mode === "conversation" || value.mode === "raw");
}
function truncateUtf8(value: string, limit: number): string {
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= limit) return value;
  let end = limit;
  while (end > 0 && ((bytes[end] ?? 0) & 0b1100_0000) === 0b1000_0000) end -= 1;
  return bytes.subarray(0, end).toString("utf8");
}
async function currentRevision(filePath: string): Promise<{ revision: string; size: number }> { const details = await stat(filePath); return { revision: revisionFrom(details.mtimeMs, details.size), size: details.size }; }
function revisionFrom(updatedAt: number, size: number): string { return `${updatedAt}:${size}`; }
function transcriptReadError(): Error { return new Error("Unable to read external session transcript."); }

function filterSummaryMetadata(summaries: ListedTranscript[], query: string): ListedTranscript[] {
  const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return summaries;
  return summaries.filter(({ summary }) => terms.every((term) => [summary.title, summary.project.label, summary.locationLabel, summary.model, summary.originator].filter(Boolean).join(" ").toLowerCase().includes(term)));
}
function boundSummarySnapshot(summaries: ListedTranscript[]): ListedTranscript[] {
  const bounded: ListedTranscript[] = [];
  let bytes = 0;
  for (const summary of summaries) {
    const entryBytes = summaryEntryBytes(summaryCacheKey(summary), summary);
    if (bounded.length >= SUMMARY_CACHE_COUNT_LIMIT || bytes + entryBytes > SUMMARY_CACHE_TEXT_LIMIT) break;
    bounded.push(summary);
    bytes += entryBytes;
  }
  return bounded;
}
function summaryCacheKey(summary: ListedTranscript): string {
  return `${summary.source.path}:${summary.source.revision}`;
}
function summaryEntryBytes(key: string, summary: ListedTranscript): number {
  return Buffer.byteLength(key, "utf8") + Buffer.byteLength(JSON.stringify(summary), "utf8");
}
function validateProjects(projects: SessionsProjectInput[]): void { for (const project of projects) if (!project.id.trim() || Buffer.byteLength(project.id, "utf8") > MAX_PROJECT_ID_BYTES) throw new Error("Invalid external sessions project id."); }
function pageWithinResponseCeiling(summaries: ListedTranscript[], offset: number, limit: number, snapshot: number): ListedTranscript[] {
  const page: ListedTranscript[] = [];
  for (const item of summaries.slice(offset, offset + limit)) {
    const candidate = [...page, item];
    const candidateOffset = offset + candidate.length;
    const result = { sessions: candidate.map((entry) => entry.summary), nextCursor: candidateOffset < summaries.length ? encodeListCursor({ offset: candidateOffset, snapshot }) : null, total: summaries.length };
    if (Buffer.byteLength(JSON.stringify(result)) > MAX_LIST_RESPONSE_BYTES) break;
    page.push(item);
  }
  return page;
}
function encodeListCursor(cursor: ListCursor): string { return Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url"); }
function decodeListCursor(cursor: string): ListCursor {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (!isListCursor(value)) throw new Error("invalid");
    return value;
  } catch { throw invalidListCursor(); }
}
function isListCursor(value: unknown): value is ListCursor {
  return isRecord(value)
    && typeof value.offset === "number"
    && Number.isInteger(value.offset)
    && value.offset >= 0
    && typeof value.snapshot === "number"
    && Number.isInteger(value.snapshot)
    && value.snapshot > 0;
}
function invalidListCursor(): Error { return new Error("Invalid external sessions cursor."); }
function listRequestSignature(request: ListExternalSessionsRequest): string {
  return JSON.stringify({ projects: request.projects, query: request.query ?? "" });
}
async function canonicalizeProjects(projects: SessionsProjectInput[]): Promise<CanonicalSessionsProject[]> {
  return Promise.all(projects.map(async (project) => {
    if (!project.rootPath) return { ...project, canonicalRoots: [] };
    return { ...project, canonicalRoots: [await canonicalWorkspacePath(path.resolve(project.rootPath))] };
  }));
}
async function projectForCwd(
  cwd: string,
  projects: CanonicalSessionsProject[],
  canonicalCwds: CanonicalCwdCache,
): Promise<SessionProjectRef> {
  let canonicalCwd = "";
  if (cwd) {
    let canonical = canonicalCwds.get(cwd);
    if (!canonical) {
      canonical = canonicalWorkspacePath(cwd);
      canonicalCwds.set(cwd, canonical);
    }
    canonicalCwd = await canonical;
  }
  const project = projects
    .filter((candidate) => candidate.canonicalRoots.some((root) => pathMatchesWorkspace(canonicalCwd, root)))
    .sort((left, right) => longestMatchingRoot(right, canonicalCwd) - longestMatchingRoot(left, canonicalCwd))[0];
  return project ? { id: project.id, label: boundedDisplayText(project.label) } : { id: null, label: "External Codex" };
}
function longestMatchingRoot(project: CanonicalSessionsProject, cwd: string): number {
  return project.canonicalRoots.reduce(
    (longest, root) => pathMatchesWorkspace(cwd, root) ? Math.max(longest, root.length) : longest,
    0,
  );
}
function pathMatchesWorkspace(cwd: string, root: string): boolean {
  return Boolean(cwd && root && (cwd === root || cwd.startsWith(`${root}${path.sep}`)));
}
export async function readCodexSessionTitleIndex(codexHome: string): Promise<Map<string, string>> {
  let content: string;
  try { content = await readFile(path.join(codexHome, "session_index.jsonl"), "utf8"); } catch { return new Map(); }
  const titles = new Map<string, string>();
  for (const line of content.split(/\r?\n/)) {
    const record = parseJsonRecord(line);
    const id = stringValue(record?.id);
    const threadName = stringValue(record?.thread_name);
    if (id && threadName?.trim()) titles.set(id, threadName);
  }
  return titles;
}
function extractUserText(record: Record<string, unknown>): string { if (record.type === "event_msg" && isRecord(record.payload)) return stringValue(record.payload.message) ?? ""; if (record.type !== "response_item" || !isRecord(record.payload) || record.payload.type !== "message" || record.payload.role !== "user" || !Array.isArray(record.payload.content)) return ""; return record.payload.content.flatMap((item) => isRecord(item) ? [stringValue(item.text) ?? stringValue(item.input_text) ?? ""] : []).join(" ").trim(); }
function titleFromText(value: string): string { const text = value.replace(/\s+/g, " ").trim(); return !text ? "" : text.length > MAX_TITLE_LENGTH ? `${text.slice(0, MAX_TITLE_LENGTH - 1)}...` : text; }
function boundedDisplayText(value: string): string { const text = value.replace(/\s+/g, " ").trim(); return text.length > MAX_DISPLAY_TEXT_LENGTH ? `${text.slice(0, MAX_DISPLAY_TEXT_LENGTH - 1)}...` : text; }
function idFromFilename(filePath: string): string { const basename = path.basename(filePath, ".jsonl"); return basename.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)?.[0] ?? basename; }
function opaqueSessionToken(id: string, revision: number): string { return createHash("sha256").update(`${id}:${revision}`).digest("base64url"); }
function boundedSessionIdentity(id: string): string { return id.length <= MAX_SESSION_ID_LENGTH ? id : opaqueSessionToken(id, 0); }
