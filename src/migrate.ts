import {
  MemoryIndexError,
  MemoryInputError,
  MemoryMigrationError,
  MemoryProfileRegistryError,
} from "./errors.ts";
import { confirmStoredProfile, type MemoryProfile } from "./memory.ts";
import type { AbortOptions, Memory, MemoryListEntry, MigratedMemory } from "./types.ts";

/** Records per listing page while walking a whole profile. */
const PAGE_SIZE = 100;
/** Reads in flight at once, so a big profile doesn't open thousands of requests. */
const READ_CONCURRENCY = 8;
/** The kinds a relates: line takes, as the tools write them; a test keeps the two lists equal. */
export const MIGRATED_RELATION_KINDS: ReadonlySet<string> = new Set([
  "confirms",
  "complements",
  "narrows",
  "corrects",
  "refutes",
  "depends-on",
]);
/** One relates: line: kind, id and the quoted point, the way the tools write it. */
const relationLinePattern = /^relates: ([a-z-]+) (\S+)((?: "(?:[^"\\]|\\.)*")?)$/gmu;

/** A relates: line as a replacer gets it: line, kind, id, point. */
type RelationLine = readonly [line: string, rel: string, id: string, point: string];

/** The two profiles a migration runs between. */
export interface MemoryMigrationRoute {
  readonly from: MemoryProfile;
  readonly to: MemoryProfile;
}

export interface MemoryMigrationOptions extends AbortOptions {
  /** List the source and stop: `memories` comes back empty and nothing is written. */
  readonly dryRun?: boolean;
  /** Leave the source records in place, so the migration copies instead of moving. */
  readonly keepSource?: boolean;
  /** Text each new record ends with, given the old id. Left out, content moves verbatim. */
  readonly stamp?: (memoryId: string) => string;
  /** Refuse before the first write when a new record would pass this many UTF-8 bytes. */
  readonly maxContentBytes?: number;
}

export interface MemoryMigrationResult {
  /** Records the source listing showed, which leaves superseded ones out. */
  readonly listed: number;
  /** Old id to new id for every listed record, oldest first. Empty after a dry run. */
  readonly memories: readonly MigratedMemory[];
  /** Source records deleted, zero under `keepSource` or `dryRun`. */
  readonly deleted: number;
}

/** One record on its way: what it was, what it becomes, and where it landed. */
interface Move {
  readonly source: Memory;
  readonly content: string;
  readonly to: string;
  readonly skipped: boolean;
}

/** What a source record becomes, and what a target record has to agree with to count as it. */
interface Match {
  readonly sessionId: string | null;
  /** Content as the source holds it. */
  readonly source: string;
  /** Content this run would write. */
  readonly written: string;
  /** Ids of the sources this run moves. */
  readonly moved: ReadonlySet<string>;
}

/** Which profile a step touches, and its abort signal. */
interface MigrationStep extends AbortOptions {
  readonly side: "source" | "target";
}

/** A read of chosen ids. */
interface MigrationRead extends MigrationStep {
  readonly ids: readonly string[];
}

/** Where a migration stopped and what it got done before. */
interface MigrationStop {
  readonly memoryId?: string;
  readonly memories: readonly MigratedMemory[];
  readonly deleted: number;
}

/**
 * Read one record by id, or nothing when the service says it isn't there.
 *
 * Cloudflare answers an unknown id with 500, so that counts as absent along
 * with 404. Any other failure stops the call: taking a dropped connection for a
 * missing record would write the record a second time.
 *
 * @param get - The profile's read.
 * @param call - Id and abort signal.
 * @returns {Promise<Memory | undefined>} The record, or nothing for an absent id.
 * @throws {Error} The read's failure when it isn't a not-found answer.
 */
async function readIfThere(
  get: NonNullable<MemoryProfile["get"]>,
  call: AbortOptions & Readonly<{ id: string }>,
): Promise<Memory | undefined> {
  try {
    return await get(call.id, { signal: call.signal });
  } catch (error) {
    const status = (error as { statusCode?: unknown } | null)?.statusCode;
    if (status === 404 || status === 500) return undefined;
    throw error;
  }
}

/**
 * One profile operation, or a refusal naming the side that lacks it.
 *
 * @param profile - Source or target profile.
 * @param name - The operation the migration needs.
 * @param side - Which profile it is, for the message.
 * @returns {NonNullable<MemoryProfile[K]>} The bound operation.
 * @throws {TypeError} When the provider has no such call.
 */
function operation<K extends keyof MemoryProfile>(
  profile: MemoryProfile,
  name: K,
  side: MigrationStep["side"],
): NonNullable<MemoryProfile[K]> {
  const call = profile[name];
  if (typeof call !== "function") {
    throw new TypeError(`The ${side} profile's provider does not support ${name}`);
  }
  return call.bind(profile) as NonNullable<MemoryProfile[K]>;
}

/**
 * Every listed record of a profile, page after page, oldest first.
 *
 * @param profile - Profile to walk.
 * @param step - Side and abort signal.
 * @returns {Promise<MemoryListEntry[]>} The listing in service order.
 */
async function listAll(profile: MemoryProfile, step: MigrationStep): Promise<MemoryListEntry[]> {
  const list = operation(profile, "list", step.side);
  const entries: MemoryListEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await list({
      limit: PAGE_SIZE,
      signal: step.signal,
      ...(cursor === undefined ? {} : { cursor }),
    });
    entries.push(...page.memories);
    cursor = page.cursor;
  } while (cursor !== undefined);
  return entries;
}

/**
 * Read records by id a few at a time, in order. One failed read fails them all.
 *
 * @param profile - Profile to read.
 * @param step - Ids to read, side and abort signal.
 * @returns {Promise<Memory[]>} The records, in the order of `ids`.
 */
async function readAll(profile: MemoryProfile, step: MigrationRead): Promise<Memory[]> {
  const get = operation(profile, "get", step.side);
  const memories: Memory[] = [];
  for (let start = 0; start < step.ids.length; start += READ_CONCURRENCY) {
    const batch = step.ids.slice(start, start + READ_CONCURRENCY);
    memories.push(...(await Promise.all(batch.map((id) => get(id, { signal: step.signal })))));
  }
  return memories;
}

/**
 * Point each relates: line at the new id of a memory that moved with it. Other lines stay.
 *
 * @param content - Stored memory content.
 * @param ids - Old id to new id.
 * @returns {string} The content with the moved ids swapped in.
 */
export function withRelationIds(content: string, ids: ReadonlyMap<string, string>): string {
  return content.replaceAll(relationLinePattern, (...[line, rel, id, point]: RelationLine) => {
    const moved = ids.get(id);
    return moved === undefined || !MIGRATED_RELATION_KINDS.has(rel)
      ? line
      : `relates: ${rel} ${moved}${point}`;
  });
}

/**
 * The ids on the relates: lines of a record, in content order.
 *
 * @param content - Stored memory content.
 * @returns {string[]} One id per line of a kind the tools write.
 */
function relationIds(content: string): string[] {
  return [...content.matchAll(relationLinePattern)].flatMap(([, rel, id]) =>
    rel !== undefined && id !== undefined && MIGRATED_RELATION_KINDS.has(rel) ? [id] : [],
  );
}

/**
 * The content with every relates: id blanked, so two records differing only in those ids compare equal.
 *
 * @param content - Stored memory content.
 * @returns {string} The content with `*` in place of each relation id.
 */
function withoutRelationIds(content: string): string {
  return content.replaceAll(relationLinePattern, (...[line, rel, , point]: RelationLine) =>
    MIGRATED_RELATION_KINDS.has(rel) ? `relates: ${rel} *${point}` : line,
  );
}

/**
 * The relation ids a target record holds where this run would write another one.
 *
 * An id this run maps must land on its new id, so a mismatch there rules the
 * record out. An id it can't map, because a failed run moved that memory and
 * deleted its source, is left for the caller to find in the target.
 *
 * @param candidate - A target record with the same session and content up to relation ids.
 * @param move - The source content, what this run would write and the moved sources.
 * @returns {string[] | undefined} Ids to look up in the target, or nothing when the record can't be the move.
 */
function unmappedRelations(
  candidate: Readonly<Pick<Memory, "content">>,
  move: Readonly<Match>,
): string[] | undefined {
  const before = relationIds(move.source);
  const wanted = relationIds(move.written);
  const lookups: string[] = [];
  /* The blanked key already matched, so both hold the same relates: lines in the same order. */
  for (const [index, id] of relationIds(candidate.content).entries()) {
    if (id === wanted[index]) continue;
    if (move.moved.has(before[index] ?? "")) return undefined;
    lookups.push(id);
  }
  return lookups;
}

/**
 * The key a moved record is found by: its session and its content.
 *
 * @param record - Session and content of a record.
 * @returns {string} One string per pair.
 */
function moveKey(record: Readonly<Pick<Memory, "sessionId" | "content">>): string {
  return JSON.stringify([record.sessionId, record.content]);
}

/**
 * What the target already holds, by session and content with relation ids blanked.
 *
 * A record whose related memory a failed run moved and deleted can't spell the
 * new id any more, so the blanked key finds it, and its other relation ids
 * have to name records the target holds. Superseded ones count: the listing
 * hides them, a read by id does not.
 */
class TargetRecords {
  readonly #records = new Map<string, Memory[]>();
  readonly #taken = new Set<string>();
  readonly #held = new Map<string, Promise<boolean>>();
  readonly #get: NonNullable<MemoryProfile["get"]>;
  readonly #signal: AbortSignal | undefined;

  /**
   * Index records read from the target.
   *
   * @param records - Target records, oldest first.
   * @param target - The target profile and abort signal, for relation ids the listing hides.
   */
  constructor(records: readonly Memory[], target: AbortOptions & Readonly<{ to: MemoryProfile }>) {
    this.#get = operation(target.to, "get", "target");
    this.#signal = target.signal;
    for (const record of records) {
      this.#held.set(record.id, Promise.resolve(true));
      const key = moveKey({ ...record, content: withoutRelationIds(record.content) });
      this.#records.set(key, [...(this.#records.get(key) ?? []), record]);
    }
  }

  /**
   * Whether the target holds a record with this id, superseded or not.
   *
   * @param id - A relation id from a target record.
   * @returns {Promise<boolean>} `true` when a read by id finds it.
   */
  async #holds(id: string): Promise<boolean> {
    let held = this.#held.get(id);
    if (held === undefined) {
      held = readIfThere(this.#get, { id, signal: this.#signal }).then(
        (memory) => memory !== undefined,
      );
      this.#held.set(id, held);
    }
    const found = await held;
    this.#signal?.throwIfAborted();
    return found;
  }

  /**
   * Take the oldest untaken record holding what a source record becomes, an exact match first.
   *
   * @param move - What the source record becomes.
   * @returns {Promise<Memory | undefined>} The record, which no later lookup returns again.
   */
  async take(move: Readonly<Match>): Promise<Memory | undefined> {
    const key = moveKey({ sessionId: move.sessionId, content: withoutRelationIds(move.written) });
    const open = (this.#records.get(key) ?? []).filter(({ id }) => !this.#taken.has(id));
    const exact = open.find(({ content }) => content === move.written);
    const found = exact ?? (await this.#firstHolding(open, move));
    if (found !== undefined) this.#taken.add(found.id);
    return found;
  }

  /**
   * The first candidate whose unmapped relation ids all name records in the target.
   *
   * @param open - Untaken candidates, oldest first.
   * @param move - What the source record becomes.
   * @returns {Promise<Memory | undefined>} The candidate, or nothing.
   */
  async #firstHolding(open: readonly Memory[], move: Readonly<Match>): Promise<Memory | undefined> {
    for (const candidate of open) {
      const lookups = unmappedRelations(candidate, move);
      if (lookups === undefined) continue;
      const held = await Promise.all(lookups.map((id) => this.#holds(id)));
      if (held.every(Boolean)) return candidate;
    }
    return undefined;
  }
}

/**
 * Read hidden records by id, keeping the ones the service still holds.
 *
 * @param to - Target profile.
 * @param step - Ids and abort signal.
 * @returns {Promise<Memory[]>} The records found, in the order of `ids`.
 */
async function readFound(to: MemoryProfile, step: MigrationRead): Promise<Memory[]> {
  const get = operation(to, "get", step.side);
  const found: Memory[] = [];
  for (let start = 0; start < step.ids.length; start += READ_CONCURRENCY) {
    const batch = step.ids.slice(start, start + READ_CONCURRENCY);
    const read = await Promise.all(
      batch.map((id) => readIfThere(get, { id, signal: step.signal })),
    );
    step.signal?.throwIfAborted();
    found.push(...read.filter((memory) => memory !== undefined));
  }
  return found;
}

/**
 * The target's listed records in the sessions the source uses, read in full.
 *
 * A record from another session can't be one this migration wrote, so only
 * the matching sessions cost a read each. A record that a later one of an
 * earlier run superseded is gone from the listing, but the later one still
 * names it on its relates: line, so those ids are read too.
 *
 * @param to - Target profile.
 * @param state - The target listing, the source records and abort signal.
 * @returns {Promise<TargetRecords>} The records, ready to be found.
 */
async function targetRecords(
  to: MemoryProfile,
  state: AbortOptions &
    Readonly<{ listed: readonly MemoryListEntry[]; sources: readonly Memory[] }>,
): Promise<TargetRecords> {
  const step = { side: "target", signal: state.signal } as const;
  const sessions = new Set(state.sources.map(({ sessionId }) => sessionId));
  const ids = state.listed.filter(({ sessionId }) => sessions.has(sessionId)).map(({ id }) => id);
  const records = await readAll(to, { ...step, ids });
  const listed = new Set(state.listed.map(({ id }) => id));
  const hidden = [...new Set(records.flatMap(({ content }) => relationIds(content)))].filter(
    (id) => !listed.has(id),
  );
  const found = (await readFound(to, { ...step, ids: hidden })).filter(({ sessionId }) =>
    sessions.has(sessionId),
  );
  const oldestFirst = [...records, ...found].toSorted((a, b) => (a.id < b.id ? -1 : 1));
  return new TargetRecords(oldestFirst, { to, signal: state.signal });
}

/**
 * Refuse one profile as both ends, which two wrappers over it would hide from `===`.
 *
 * @param sources - The source listing.
 * @param targets - The target listing.
 * @throws {MemoryInputError} When a record shows in both.
 */
function assertTwoProfiles(
  sources: readonly MemoryListEntry[],
  targets: readonly MemoryListEntry[],
): void {
  const ids = new Set(sources.map(({ id }) => id));
  if (targets.some(({ id }) => ids.has(id))) {
    throw new MemoryInputError("Source and target are the same profile, so nothing was written");
  }
}

/**
 * Whether the service moved a record's updatedAt, which only supersession does.
 *
 * @param memory - A record read by id.
 * @returns {boolean} `true` for a superseded record.
 */
function isSuperseded(memory: Memory): boolean {
  return memory.updatedAt.getTime() > memory.createdAt.getTime();
}

/**
 * The id map as far as a migration got.
 *
 * @param moves - Records written or found so far.
 * @param read - Records read back by new id, once the check got that far.
 * @returns {MigratedMemory[]} One entry per move.
 */
function migrated(moves: readonly Move[], read?: ReadonlyMap<string, Memory>): MigratedMemory[] {
  return moves.map(({ source, to, skipped }) => {
    const record = read?.get(to);
    return {
      from: source.id,
      to,
      skipped,
      superseded: record !== undefined && isSuperseded(record),
    };
  });
}

/**
 * Wrap a failure with the id map, so the caller knows what landed before it.
 *
 * @param error - What failed.
 * @param state - Failing record, map so far and deletions so far.
 * @returns {MemoryMigrationError} The failure with its map.
 */
function stopped(error: unknown, state: MigrationStop): MemoryMigrationError {
  const reason = error instanceof Error ? error.message : String(error);
  const at = state.memoryId === undefined ? "" : ` at memory ${JSON.stringify(state.memoryId)}`;
  return new MemoryMigrationError(`Migration stopped${at}: ${reason}`, { ...state, cause: error });
}

/**
 * Refuse the whole migration before any write when one record would grow past the cap.
 *
 * @param sources - Source records.
 * @param options - The cap and the stamp, if any.
 * @throws {MemoryInputError} Naming the first record that doesn't fit.
 */
function assertContentBytes(
  sources: readonly Memory[],
  options: Readonly<Pick<MemoryMigrationOptions, "maxContentBytes" | "stamp">>,
): void {
  const { maxContentBytes: cap, stamp } = options;
  if (cap === undefined) return;
  const encoder = new TextEncoder();
  for (const source of sources) {
    const bytes = encoder.encode(`${source.content}${stamp?.(source.id) ?? ""}`).length;
    if (bytes > cap) {
      throw new MemoryInputError(
        `Memory ${JSON.stringify(source.id)} would take ${bytes} of ${cap} UTF-8 bytes in the target, so nothing was written`,
      );
    }
  }
}

function committedId(error: unknown): string | undefined {
  if (error instanceof MemoryProfileRegistryError) return error.memoryId;
  if (error instanceof MemoryIndexError && error.operation === "remember") return error.memoryId;
  return undefined;
}

/**
 * Write each record to the target in order, taking a record that already holds it.
 *
 * A relates: line names an older memory, and the listing runs oldest first, so
 * every line inside the moved set points at a record mapped before it.
 *
 * @param sources - Source records, oldest first.
 * @param state - Target profile, its records, the stamp and abort signal.
 * @returns {Promise<Move[]>} One move per record.
 * @throws {MemoryMigrationError} When a write fails, with every move before it.
 */
async function writeAll(
  sources: readonly Memory[],
  state: AbortOptions &
    Readonly<{
      to: MemoryProfile;
      present: TargetRecords;
      stamp?: (memoryId: string) => string;
    }>,
): Promise<Move[]> {
  const remember = operation(state.to, "remember", "target");
  const ids = new Map<string, string>();
  const moved = new Set(sources.map(({ id }) => id));
  const moves: Move[] = [];
  for (const source of sources) {
    const written = `${withRelationIds(source.content, ids)}${state.stamp?.(source.id) ?? ""}`;
    const { sessionId, content: from } = source;
    let found: Memory | undefined;
    try {
      found = await state.present.take({ sessionId, source: from, written, moved });
      const record =
        found ??
        (await remember(
          { content: written, sessionId: source.sessionId },
          { signal: state.signal },
        ));
      ids.set(source.id, record.id);
      const content = found === undefined ? written : found.content;
      moves.push({ source, content, to: record.id, skipped: found !== undefined });
    } catch (error) {
      const id = committedId(error);
      if (id !== undefined) {
        moves.push({ source, content: written, to: id, skipped: false });
      }
      throw stopped(error, { memoryId: source.id, memories: migrated(moves), deleted: 0 });
    }
  }
  return moves;
}

/**
 * Read every target record back and compare it with what it should hold.
 *
 * @param moves - Records written or found.
 * @param state - Target profile and abort signal.
 * @returns {Promise<MigratedMemory[]>} The verified id map, safe to use for source deletion.
 * @throws {MemoryMigrationError} When a read, comparison or target registration fails.
 */
async function verifyAll(
  moves: readonly Move[],
  state: AbortOptions & Readonly<{ to: MemoryProfile }>,
): Promise<MigratedMemory[]> {
  const ids = moves.map(({ to }) => to);
  let records: Memory[];
  try {
    records = await readAll(state.to, { side: "target", ids, signal: state.signal });
  } catch (error) {
    throw stopped(error, { memories: migrated(moves), deleted: 0 });
  }
  const read = new Map(records.map((record) => [record.id, record]));
  const changed = moves.find(({ source, content, to }) => {
    const record = read.get(to);
    return record === undefined || moveKey(record) !== moveKey({ ...source, content });
  });
  if (changed !== undefined) {
    const error = new Error(
      `target memory ${JSON.stringify(changed.to)} reads back with other content or session`,
    );
    const memories = migrated(moves, read);
    throw stopped(error, { memoryId: changed.source.id, memories, deleted: 0 });
  }
  const memories = migrated(moves, read);
  // A fresh write already registered the target. A retry may have reused every record.
  const confirm = confirmStoredProfile.get(state.to);
  if (confirm && memories[0] && memories.every(({ skipped }) => skipped)) {
    try {
      state.signal?.throwIfAborted();
      await confirm(memories[0].to);
    } catch (error) {
      throw stopped(error, { memories, deleted: 0 });
    }
  }
  return memories;
}

/**
 * Delete the source records once every new record checks out.
 *
 * A record superseded in the target is gone from its listing, so a repeated
 * migration would write it again, newer than the record that replaced it:
 * those sources go first. The rest go newest first, and since a relates: line
 * names an older record, what a failed delete leaves is the oldest part of the
 * set with every record its lines name, which a repeated migration finds.
 *
 * @param from - Source profile.
 * @param state - The verified map and abort signal.
 * @returns {Promise<number>} How many were deleted.
 * @throws {MemoryMigrationError} When a delete fails, with how many went before it.
 */
async function deleteAll(
  from: MemoryProfile,
  state: AbortOptions & Readonly<{ memories: readonly MigratedMemory[] }>,
): Promise<number> {
  const remove = operation(from, "delete", "source");
  let deleted = 0;
  const newestFirst = state.memories.toReversed();
  const order = [
    ...newestFirst.filter(({ superseded }) => superseded),
    ...newestFirst.filter(({ superseded }) => !superseded),
  ];
  for (const { from: id } of order) {
    try {
      await remove(id, { signal: state.signal });
    } catch (error) {
      if (error instanceof MemoryIndexError && error.operation === "delete") deleted += 1;
      throw stopped(error, { memoryId: id, memories: state.memories, deleted });
    }
    deleted += 1;
  }
  return deleted;
}

/**
 * Move every listed memory of one profile into another, which may sit in another namespace.
 *
 * The service can't move a record, so each one is read, written to the target
 * with its session and read back, and the source goes only after all of them
 * check out. A target record already holding the session and content a record
 * would get counts as moved, which makes a failed migration safe to run again. New records get new ids and timestamps, and the service assigns their
 * types and summaries again. Superseded versions and ingested messages stay.
 *
 * @param route - Source and target profile.
 * @param options - Dry run, copy mode, stamp, byte cap and abort signal.
 * @returns {Promise<MemoryMigrationResult>} The listed count, the id map and the deletions.
 * @throws {MemoryInputError} When both are one profile, or a record would not fit.
 * @throws {MemoryMigrationError} When a step fails, with the id map so far.
 */
export async function migrateMemories(
  route: MemoryMigrationRoute,
  options: MemoryMigrationOptions = {},
): Promise<MemoryMigrationResult> {
  const { from, to } = route;
  if (from === to) throw new MemoryInputError("A migration needs two different profiles");
  const { signal, stamp } = options;
  const entries = await listAll(from, { side: "source", signal });
  if (options.dryRun === true) return { listed: entries.length, memories: [], deleted: 0 };
  const listed = await listAll(to, { side: "target", signal });
  assertTwoProfiles(entries, listed);
  const ids = entries.map(({ id }) => id);
  const sources = await readAll(from, { side: "source", ids, signal });
  assertContentBytes(sources, options);
  const present = await targetRecords(to, { listed, sources, signal });
  const moves = await writeAll(sources, { to, present, stamp, signal });
  const memories = await verifyAll(moves, { to, signal });
  const deleted = options.keepSource === true ? 0 : await deleteAll(from, { memories, signal });
  return { listed: entries.length, memories, deleted };
}
