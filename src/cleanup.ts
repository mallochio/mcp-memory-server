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
    words: Set<string>;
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

async function scanRow(row: Row): Promise<{ note: Scanned; secret?: SecretFinding }> {
    const fields = Object.entries({ topic: row.topic, text: row.text, project: row.project, tags: row.tags, source: row.source });
    const found = fields.map(([field, value]) => [field, findSecrets(value)] as const).filter(([, kinds]) => kinds.length);
    const note: Scanned = {
        id: row.id,
        group: row.scope,
        project: row.project,
        ...(found.some(([field]) => field === 'topic') ? {} : { topic: row.topic }),
        hash: await sha256(canonical(row.text)),
        words: new Set(`${row.topic} ${row.text}`.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []),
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
            const { note, secret } = await scanRow(row);
            scanned.push(note);
            if (secret) secrets.push(secret);
            const stale = unusedNote(row, note.topic, now);
            if (stale) unused.push(stale);
        }
        if (results.length < PAGE) return { scanned, secrets, unused };
        after = results[results.length - 1]!.id;
    }
}

/** Jaccard similarity of two word sets, or 0 when their sizes alone rule out reaching NEAR_THRESHOLD. */
function similarity(a: Set<string>, b: Set<string>): number {
    const [small, large] = a.size <= b.size ? [a, b] : [b, a];
    if (small.size < NEAR_THRESHOLD * large.size) return 0;
    let shared = 0;
    for (const word of small) if (large.has(word)) shared++;
    return shared / (small.size + large.size - shared);
}

/**
 * Pairs whose topic and text word sets reach NEAR_THRESHOLD, within one scope. Notes are compared
 * only when they share an uncommon word; exact duplicates and replacement links are skipped.
 */
function findNearDuplicates(scanned: Scanned[]): NearPair[] {
    const postings = new Map<string, Scanned[]>();
    for (const note of scanned) {
        for (const word of note.words) postings.set(`${note.group}:${word}`, [...(postings.get(`${note.group}:${word}`) ?? []), note]);
    }
    const candidatesOf = (note: Scanned) => {
        const candidates = new Set<Scanned>();
        for (const word of note.words) {
            const list = postings.get(`${note.group}:${word}`)!;
            if (list.length <= MAX_POSTINGS) for (const other of list) if (other.id > note.id) candidates.add(other);
        }
        return candidates;
    };
    const pairs: NearPair[] = [];
    for (const note of scanned) {
        for (const other of candidatesOf(note)) {
            if (note.hash === other.hash || note.linked.has(other.id) || other.linked.has(note.id)) continue;
            const score = similarity(note.words, other.words);
            if (score >= NEAR_THRESHOLD) {
                pairs.push({ ids: [note.id, other.id], similarity: Math.round(score * 100) / 100, possible_conflict: note.negations !== other.negations });
            }
        }
    }
    return pairs.sort((a, b) => b.similarity - a.similarity || a.ids[0] - b.ids[0]);
}

export async function cleanupReport(db: D1Database, input: CleanupInput, now: Date = new Date()): Promise<CleanupReport> {
    const project = normalizeProject(input.project);
    const { scanned, secrets, unused } = await scanNotes(db, parseScopeFilter(input.scope, project), project, now);

    // Exact duplicates: the same text, ignoring whitespace, within one scope.
    const byHash = new Map<string, Scanned[]>();
    for (const note of scanned) {
        const key = `${note.group}:${note.hash}`;
        byHash.set(key, [...(byHash.get(key) ?? []), note]);
    }
    const exactGroups = [...byHash.values()].filter(group => group.length > 1);
    const exactIds = new Set(exactGroups.flat().map(note => note.id));
    const pairs = findNearDuplicates(scanned);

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
