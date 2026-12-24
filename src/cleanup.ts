/**
 * A read-only cleanup report: exact duplicates, near-duplicates, likely secrets, and notes nobody has
 * used for a long time, among active notes. It never writes, merges, or deletes; a person reviews the
 * report and forgets notes one by one. Nothing is forgotten on a timer: research on agent memory
 * finds that automatic eviction destroys evidence that is needed later.
 */

import { normalizeProject, parseScopeFilter, type ScopeFilter, scopeCondition } from './notes';
import { findSecrets } from './secrets';

const PAGE = 200;
const MAX_ITEMS = 50;
const NEAR_THRESHOLD = 0.8;
/** Words in more notes than this don't start comparisons, so common words don't make it quadratic. */
const MAX_POSTINGS = 200;
/** A note is unused when it is at least this old and recall and get have not returned it since. */
const UNUSED_AFTER_DAYS = 90;
const DAY_MS = 86_400_000;
const NEGATION = /\b(?:not|never|no|none|without|avoid|don't|doesn't|didn't|isn't|aren't|won't|can't|cannot|shouldn't|stop)\b/gi;

export interface CleanupInput {
    scope?: string;
    project?: string;
}

interface UnusedNote {
    id: number;
    project: string;
    topic?: string; // omitted when the topic itself looks like a secret
    /** The day it was saved. */
    date: string;
    /** How many times recall returned it or get read it, ever. */
    uses: number;
}

interface Scanned {
    id: number;
    group: string; // scope: notes are only compared within one
    project: string;
    topic?: string; // omitted when the topic itself looks like a secret
    hash: string;
    /** Ids of its distinct words, in the order they first appear. */
    words: Uint32Array;
    negations: string;
    linked: Set<number>; // the note it replaces, so a replacement isn't reported as a near-duplicate
}

export interface CleanupReport {
    dry_run: true;
    scanned: number;
    exact_duplicates: { total: number; groups: { ids: number[]; projects: string[]; topic?: string }[] };
    near_duplicates: { total: number; pairs: { ids: [number, number]; similarity: number; possible_conflict: boolean }[] };
    likely_secrets: { total: number; notes: { id: number; project: string; kinds: string[]; fields: string[] }[] };
    /** Oldest first. Usage has been counted since migration 0005, so older reads are not included. */
    unused: { total: number; days: number; notes: UnusedNote[] };
}

async function sha256(text: string): Promise<string> {
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
    return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Exact repeats ignore only whitespace differences: case, dates, and negation all count. */
function canonical(text: string): string {
    return text.normalize('NFC').replace(/\s+/g, ' ').trim();
}

function negations(text: string): string {
    return [...new Set((text.match(NEGATION) ?? []).map(word => word.toLowerCase()))].sort().join(',');
}

interface Row {
    id: number;
    topic: string;
    text: string;
    project: string;
    tags: string;
    source: string;
    scope: string;
    supersedes: number | null;
    created_at: string;
    uses: number;
    last_used_at: string | null;
}

type SecretFinding = CleanupReport['likely_secrets']['notes'][number];
type NearPair = CleanupReport['near_duplicates']['pairs'][number];

function unusedNote(row: Row, topic: string | undefined, now: Date): UnusedNote | undefined {
    const cutoff = new Date(now.getTime() - UNUSED_AFTER_DAYS * DAY_MS).toISOString();
    if (row.created_at > cutoff || (row.last_used_at ?? '') > cutoff) return undefined;
    return { id: row.id, project: row.project, ...(topic != null ? { topic } : {}), date: row.created_at.slice(0, 10), uses: row.uses };
}

/** Ids of the distinct words of `text`, in order of first appearance. `dictionary` gives each word one id for the whole scan. */
function wordIds(text: string, dictionary: Map<string, number>): Uint32Array {
    const ids = new Set<number>();
    for (const word of text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []) {
        let id = dictionary.get(word);
        if (id === undefined) {
            id = dictionary.size;
            dictionary.set(word, id);
        }
        ids.add(id);
    }
    return Uint32Array.from(ids);
}

async function scanRow(row: Row, dictionary: Map<string, number>): Promise<{ note: Scanned; secret?: SecretFinding }> {
    const fields = Object.entries({ topic: row.topic, text: row.text, project: row.project, tags: row.tags, source: row.source });
    const found = fields.map(([field, value]) => [field, findSecrets(value)] as const).filter(([, kinds]) => kinds.length);
    const note: Scanned = {
        id: row.id,
        group: row.scope,
        project: row.project,
        ...(found.some(([field]) => field === 'topic') ? {} : { topic: row.topic }),
        hash: await sha256(canonical(row.text)),
        words: wordIds(`${row.topic} ${row.text}`, dictionary),
        negations: negations(row.text),
        linked: new Set(row.supersedes != null ? [row.supersedes] : [])
    };
    if (!found.length) return { note };
    const secret = {
        id: row.id,
        project: row.project,
        kinds: [...new Set(found.flatMap(([, kinds]) => kinds))],
        fields: found.map(([field]) => field)
    };
    return { note, secret };
}

/** Every active note in scope, read in id order a page at a time. */
async function scanNotes(db: D1Database, scope: ScopeFilter, project: string, now: Date) {
    const scanned: Scanned[] = [];
    const secrets: SecretFinding[] = [];
    const unused: UnusedNote[] = [];
    const dictionary = new Map<string, number>();
    for (let after = 0; ; ) {
        const binds: unknown[] = [after];
        const conditions = ['n.id > ?1', 'n.deleted_at IS NULL', scopeCondition(scope)];
        if (project) {
            binds.push(project);
            conditions.push(`n.project = ?${binds.length}`);
        }
        binds.push(PAGE);
        const { results } = await db
            .prepare(
                `SELECT n.id, n.topic, n.text, n.project, n.tags, n.source, n.scope, n.supersedes, n.created_at,
                     coalesce(u.uses, 0) AS uses, u.last_used_at
                 FROM notes AS n LEFT JOIN note_usage AS u ON u.note_id = n.id
                 WHERE ${conditions.join(' AND ')} ORDER BY n.id LIMIT ?${binds.length}`
            )
            .bind(...binds)
            .all<Row>();
        for (const row of results) {
            const { note, secret } = await scanRow(row, dictionary);
            scanned.push(note);
            if (secret) secrets.push(secret);
            const stale = unusedNote(row, note.topic, now);
            if (stale) unused.push(stale);
        }
        if (results.length < PAGE) return { scanned, secrets, unused, words: dictionary.size };
        after = results[results.length - 1]!.id;
    }
}

/**
 * Jaccard similarity of a note's words and `other`, or 0 once it cannot reach NEAR_THRESHOLD.
 * `marked[word]` is nonzero for the note's words; `size` is how many it has.
 */
function similarity(size: number, other: Uint32Array, marked: Int32Array): number {
    // J >= t exactly when shared >= t (|a| + |b|) / (1 + t). Stop when the words left cannot get there.
    const needed = (NEAR_THRESHOLD * (size + other.length)) / (1 + NEAR_THRESHOLD) - 1e-9;
    let shared = 0;
    for (let i = 0; i < other.length; i++) {
        if (marked[other[i]!]) shared++;
        else if (shared + other.length - i - 1 < needed) return 0;
    }
    return shared / (size + other.length - shared);
}

/** Whether word set sizes alone rule out reaching NEAR_THRESHOLD. */
const sizesApart = (a: number, b: number) => Math.min(a, b) < NEAR_THRESHOLD * Math.max(a, b);

type Postings = Map<number, Scanned[]>;

/** For each scope, the notes containing each word, in id order. */
function buildPostings(scanned: Scanned[]): Map<string, Postings> {
    const byScope = new Map<string, Postings>();
    for (const note of scanned) {
        const postings = byScope.get(note.group) ?? new Map<number, Scanned[]>();
        byScope.set(note.group, postings);
        for (const word of note.words) {
            const list = postings.get(word);
            if (list) list.push(note);
            else postings.set(word, [note]);
        }
    }
    return byScope;
}

/**
 * Later notes sharing an uncommon word with `note` whose size allows NEAR_THRESHOLD. Prefix filter: a
 * pair reaching it shares at least ceil(t |note|) words, so at least k = ceil(t |note|) - (common words
 * of note) uncommon ones, and the partner is in one of any |uncommon| - k + 1 of the uncommon lists.
 * The shortest are cheapest. With k <= 1 all are read.
 */
function candidatesOf(note: Scanned, postings: Postings): Set<Scanned> {
    const size = note.words.length;
    const uncommon: Scanned[][] = [];
    for (const word of note.words) {
        const list = postings.get(word)!;
        if (list.length <= MAX_POSTINGS) uncommon.push(list);
    }
    const k = Math.ceil(NEAR_THRESHOLD * size - 1e-9) - (size - uncommon.length);
    const lists = k > 1 ? uncommon.sort((a, b) => a.length - b.length).slice(0, uncommon.length - k + 1) : uncommon;
    const candidates = new Set<Scanned>();
    for (const list of lists) for (const other of list) if (other.id > note.id && !sizesApart(size, other.words.length)) candidates.add(other);
    return candidates;
}

/**
 * The position in `note` of the first uncommon word `other` shares: reading every uncommon list in
 * word order meets `other` there first, which is the order ties keep.
 */
function firstMet(other: Scanned, marked: Int32Array, postings: Postings): number {
    let at = Number.MAX_SAFE_INTEGER;
    for (const word of other.words) {
        const position = marked[word]! - 1;
        if (position >= 0 && position < at && postings.get(word)!.length <= MAX_POSTINGS) at = position;
    }
    return at;
}

/** The later notes in `note`'s scope that reach NEAR_THRESHOLD with it, in the order the full scan met them. */
function partnersOf(note: Scanned, postings: Postings, marked: Int32Array): { other: Scanned; score: number }[] {
    const found: { other: Scanned; score: number; at: number }[] = [];
    for (const other of candidatesOf(note, postings)) {
        if (note.hash === other.hash || note.linked.has(other.id) || other.linked.has(note.id)) continue;
        const score = similarity(note.words.length, other.words, marked);
        if (score >= NEAR_THRESHOLD) found.push({ other, score, at: firstMet(other, marked, postings) });
    }
    return found.sort((a, b) => a.at - b.at || a.other.id - b.other.id);
}

/**
 * Pairs whose topic and text word sets reach NEAR_THRESHOLD, within one scope. Notes are compared
 * only when they share an uncommon word; exact duplicates and replacement links are skipped.
 */
function findNearDuplicates(scanned: Scanned[], words: number): NearPair[] {
    const byScope = buildPostings(scanned);
    // marked[word] is 1 + the word's position in the note being compared, 0 for words it lacks.
    const marked = new Int32Array(words);
    const pairs: NearPair[] = [];
    for (const note of scanned) {
        for (let i = 0; i < note.words.length; i++) marked[note.words[i]!] = i + 1;
        for (const { other, score } of partnersOf(note, byScope.get(note.group)!, marked)) {
            pairs.push({ ids: [note.id, other.id], similarity: Math.round(score * 100) / 100, possible_conflict: note.negations !== other.negations });
        }
        for (const word of note.words) marked[word] = 0;
    }
    return pairs.sort((a, b) => b.similarity - a.similarity || a.ids[0] - b.ids[0]);
}

export async function cleanupReport(db: D1Database, input: CleanupInput, now: Date = new Date()): Promise<CleanupReport> {
    const project = normalizeProject(input.project);
    const { scanned, secrets, unused, words } = await scanNotes(db, parseScopeFilter(input.scope, project), project, now);

    // Exact duplicates: the same text, ignoring whitespace, within one scope.
    const byHash = new Map<string, Scanned[]>();
    for (const note of scanned) {
        const key = `${note.group}:${note.hash}`;
        const group = byHash.get(key);
        if (group) group.push(note);
        else byHash.set(key, [note]);
    }
    const exactGroups = [...byHash.values()].filter(group => group.length > 1);
    const exactIds = new Set(exactGroups.flat().map(note => note.id));
    const pairs = findNearDuplicates(scanned, words);

    return {
        dry_run: true,
        scanned: scanned.length,
        exact_duplicates: {
            total: exactIds.size,
            groups: exactGroups.slice(0, MAX_ITEMS).map(group => ({
                ids: group.map(note => note.id),
                projects: [...new Set(group.map(note => note.project))],
                ...(group[0]!.topic != null ? { topic: group[0]!.topic } : {})
            }))
        },
        near_duplicates: { total: pairs.length, pairs: pairs.slice(0, MAX_ITEMS) },
        likely_secrets: { total: secrets.length, notes: secrets.slice(0, MAX_ITEMS) },
        unused: { total: unused.length, days: UNUSED_AFTER_DAYS, notes: unused.slice(0, MAX_ITEMS) }
    };
}

export function formatCleanupReport(report: CleanupReport): string {
    const lines = [`Dry run: nothing was changed. Scanned ${report.scanned} active notes.`];
    lines.push(`\nExact duplicates: ${report.exact_duplicates.total} notes in ${report.exact_duplicates.groups.length} groups shown.`);
    for (const group of report.exact_duplicates.groups) {
        lines.push(`- ${group.ids.join(', ')}${group.topic ? ` (${group.topic})` : ''}${group.projects.some(Boolean) ? ` [${group.projects.join(', ')}]` : ''}`);
    }
    lines.push(`\nNear-duplicates: ${report.near_duplicates.total} pairs.`);
    for (const pair of report.near_duplicates.pairs) {
        lines.push(`- ${pair.ids.join(' and ')}: ${pair.similarity}${pair.possible_conflict ? ', negation differs: may contradict, do not merge' : ''}`);
    }
    lines.push(`\nLikely secrets: ${report.likely_secrets.total} notes. Values are not shown.`);
    for (const note of report.likely_secrets.notes) lines.push(`- ${note.id}: ${note.kinds.join(', ')} in ${note.fields.join(', ')}`);
    lines.push(`\nUnused for ${report.unused.days} days or more: ${report.unused.total} notes, oldest first. A note can be unused and still true.`);
    for (const note of report.unused.notes) {
        lines.push(`- ${note.id}${note.topic ? ` (${note.topic})` : ''}${note.project ? ` [${note.project}]` : ''}: saved ${note.date}, used ${note.uses} times`);
    }
    lines.push('\nReview with get before acting. Ask the user before forgetting any note.');
    return lines.join('\n');
}
