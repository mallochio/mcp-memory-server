/**
 * The weekly sweep, run by the Cloudflare cron trigger. It groups active notes by subject using the
 * stored embeddings, asks Jev about each group (SWEEP.groupSize notes at a time, never the whole
 * store), with each note's date, the time it was saved (`saved_at`, which decides which of two
 * notes is later), and today's date, and writes a report of what it WOULD supersede or flag for review. It is a dry run: notes are only read, and the one thing written is the report in
 * sweep_reports. It never proposes forget, and it does not count as a "use" of any note, because it
 * does not go through recall or get: recordUse is never called.
 */

import { SWEEP } from './gate-config';
import { choiceOf, type Jev, type JevResult, noulOf, type Question, topNote } from './jev';
import { IS_SUPERSEDED, scopeCondition } from './notes';
import { decodeVector, EMBEDDING_MODEL } from './vectors';

const DAY_MS = 86_400_000;
const T = SWEEP.thresholds;

interface SweepNote {
    id: number;
    topic: string;
    kind: string;
    project: string;
    /** decided_on, or the day it was saved. */
    date: string;
    /** The day it was saved, for the unused check. */
    saved: string;
    /** The full ISO time it was saved. Same-day notes differ only here. */
    savedAt: string;
    text: string;
    uses: number;
    lastUsedAt?: string;
    /** The note this one replaces, if any. */
    supersedes?: number;
    /** The stored embedding, scaled to unit length. Absent when the note has none. */
    vector?: Float32Array;
}

interface NoteRow {
    id: number;
    topic: string;
    kind: string;
    project: string;
    decided_on: string | null;
    created_at: string;
    text: string;
    supersedes: number | null;
    uses: number | null;
    last_used_at: string | null;
    vector: string | null;
}

function unit(encoded: string): Float32Array | undefined {
    const components = decodeVector(encoded);
    const length = Math.hypot(...components);
    return length ? Float32Array.from(components, value => value / length) : undefined;
}

/**
 * created_at as a full UTC ISO time. A value that is missing or does not parse (an old or hand-made
 * row, such as "2026-03-01 09:30:00" or a bare date) is read as UTC, and one that cannot be read at
 * all falls back to the note's date at midnight (the epoch when it has none), so Jev always sees a time and not a gap.
 */
export function isoTime(createdAt: string | null | undefined, fallbackDate: string | null): string {
    const raw = (createdAt ?? '').trim();
    const zoned = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(raw) ? raw : `${raw.replace(' ', 'T')}${raw.includes('T') || raw.includes(' ') ? 'Z' : 'T00:00:00Z'}`;
    const parsed = Date.parse(zoned);
    if (raw && !Number.isNaN(parsed)) return new Date(parsed).toISOString();
    const day = Date.parse(`${(fallbackDate ?? '').slice(0, 10)}T00:00:00Z`);
    return new Date(Number.isNaN(day) ? 0 : day).toISOString();
}

const cosine = (a: Float32Array, b: Float32Array) => a.reduce((sum, value, index) => sum + value * b[index]!, 0);

/** Active notes without an active replacement, newest first, with their usage and embedding. Read only. */
async function readNotes(db: D1Database): Promise<SweepNote[]> {
    const { results } = await db
        .prepare(
            `SELECT n.id, n.topic, n.kind, n.project, n.decided_on, n.created_at, substr(n.text, 1, ?1) AS text, n.supersedes,
                 u.uses, u.last_used_at, v.vector
             FROM notes AS n
             LEFT JOIN note_usage AS u ON u.note_id = n.id
             LEFT JOIN note_vectors AS v ON v.note_id = n.id AND v.model = ?2
             WHERE n.deleted_at IS NULL AND ${scopeCondition(SWEEP.scope)} AND NOT ${IS_SUPERSEDED}
             ORDER BY n.id DESC`
        )
        .bind(SWEEP.maxCharsPerNote, EMBEDDING_MODEL)
        .all<NoteRow>();
    return results.map(row => ({
        id: row.id,
        topic: row.topic,
        kind: row.kind,
        project: row.project,
        date: (row.decided_on ?? row.created_at).slice(0, 10),
        saved: row.created_at.slice(0, 10),
        savedAt: isoTime(row.created_at, row.decided_on),
        text: row.text,
        uses: row.uses ?? 0,
        ...(row.last_used_at ? { lastUsedAt: row.last_used_at } : {}),
        ...(row.supersedes != null ? { supersedes: row.supersedes } : {}),
        ...(row.vector ? { vector: unit(row.vector) } : {})
    }));
}

// ---- grouping --------------------------------------------------------------------------------

/** `related` is false for a batch of notes that have nothing close to them: only the "task ended" question makes sense for those. */
interface Group {
    notes: SweepNote[];
    related: boolean;
}

const asksEnded = (note: SweepNote) => T.endedReviewKinds.includes(note.kind);

/**
 * Greedy cover on the stored embeddings, with no call to the memory tools: each note not yet
 * covered, newest first, seeds a group of its nearest neighbours by cosine similarity. A note with
 * no neighbour joins a batch of such notes, and only a state note is worth asking about then.
 */
function buildGroups(notes: SweepNote[]): { groups: Group[]; examined: Set<number> } {
    const embedded = notes.filter(note => note.vector);
    const examined = new Set<number>();
    const groups: Group[] = [];
    const alone: SweepNote[] = [];
    for (const seed of notes) {
        if (examined.has(seed.id)) continue;
        if (groups.length >= SWEEP.maxGroups) break;
        const near = seed.vector
            ? embedded
                  .filter(other => other.id !== seed.id)
                  .map(other => ({ other, similarity: cosine(seed.vector!, other.vector!) }))
                  .filter(match => match.similarity >= SWEEP.minSimilarity)
                  .sort((a, b) => b.similarity - a.similarity)
                  .slice(0, SWEEP.groupSize - 1)
            : [];
        const members = [seed, ...near.map(match => match.other)];
        for (const member of members) examined.add(member.id);
        if (members.length > 1) groups.push({ notes: members.sort((a, b) => a.id - b.id), related: true });
        else if (asksEnded(seed)) alone.push(seed);
    }
    for (let start = 0; start < alone.length && groups.length < SWEEP.maxGroups; start += SWEEP.groupSize) {
        groups.push({ notes: alone.slice(start, start + SWEEP.groupSize), related: false });
    }
    return { groups, examined };
}

// ---- the questions asked of each group -------------------------------------------------------

const viewOf = (note: SweepNote) => ({
    id: note.id,
    topic: note.topic,
    kind: note.kind,
    project: note.project,
    date: note.date,
    saved_at: note.savedAt,
    text: note.text
});

function relatedQuestions(note: SweepNote, others: SweepNote[]): Record<string, Question> {
    return {
        [`contra_${note.id}`]: {
            type: 'noul',
            instructions: `Does any memory in \`memories\` whose \`saved_at\` is later than memory #${note.id}'s \`saved_at\` contradict or replace memory #${note.id}, so that #${note.id} is no longer true?`
        },
        [`dup_${note.id}`]: {
            type: 'noul',
            instructions: `Does another memory in \`memories\` say the same thing as memory #${note.id}, adding nothing that #${note.id} lacks?`
        },
        [`by_${note.id}`]: {
            type: 'choice',
            instructions: `Which other memory contradicts, replaces, or duplicates memory #${note.id}? Answer none if nothing does.`,
            criteria: { ...Object.fromEntries(others.map(other => [`#${other.id}`, other.topic])), none: 'None of them' }
        }
    };
}

function groupQuestions(group: Group): Record<string, Question> {
    const questions: Record<string, Question> = {};
    for (const note of group.notes) {
        if (asksEnded(note)) {
            questions[`ended_${note.id}`] = {
                type: 'noul',
                instructions: `Does memory #${note.id} describe a task, deadline, or time-limited state that has already ended as of \`today\`?`
            };
        }
        if (group.related) Object.assign(questions, relatedQuestions(note, group.notes.filter(other => other.id !== note.id)));
    }
    if (SWEEP.useScreen && group.related) {
        questions.screen = {
            type: 'choice',
            instructions: 'Which memory in `memories` is the most out of date? Answer none if all are current.',
            criteria: { ...Object.fromEntries(group.notes.map(note => [`#${note.id}`, note.topic])), none: 'None, all are current' }
        };
    }
    return questions;
}

// ---- evidence --------------------------------------------------------------------------------

interface Evidence {
    ended: number;
    contradicted: number;
    duplicate: number;
    /** The note named as the replacement, from the group with the strongest evidence. */
    by?: { id: number; p: number };
    /** P(this note) in the group-level "most out of date" question, highest over groups. Corroboration only. */
    screen: number;
}

const answered = (p: number) => (Number.isNaN(p) ? 0 : p);

function foldGroup(evidence: Map<number, Evidence>, group: Group, result: JevResult) {
    const screen = choiceOf(result, 'screen') ?? {};
    for (const note of group.notes) {
        const current = evidence.get(note.id) ?? { ended: 0, contradicted: 0, duplicate: 0, screen: 0 };
        const contradicted = answered(noulOf(result, `contra_${note.id}`));
        const duplicate = answered(noulOf(result, `dup_${note.id}`));
        const by = topNote(choiceOf(result, `by_${note.id}`));
        if (Math.max(contradicted, duplicate) > Math.max(current.contradicted, current.duplicate) && by.id !== undefined) {
            current.by = { id: by.id, p: by.p };
        }
        current.ended = Math.max(current.ended, answered(noulOf(result, `ended_${note.id}`)));
        current.contradicted = Math.max(current.contradicted, contradicted);
        current.duplicate = Math.max(current.duplicate, duplicate);
        current.screen = Math.max(current.screen, screen[`#${note.id}`] ?? 0);
        evidence.set(note.id, current);
    }
}

interface Proposal {
    newer: number;
    older: number;
    reason: 'contradicted' | 'duplicate';
    p: { contradicted: number; duplicate: number; replacement: number };
}

interface Review {
    id: number;
    why: string;
    p?: number;
}

/** Why a supersede the evidence points to could not be proposed, or undefined when it can. */
function proposalBlocker(notes: Map<number, SweepNote>, reason: Proposal['reason'], id: number, newer: number, otherId: number): string | undefined {
    if (reason === 'contradicted' && otherId < id) return `contradiction names older note ${otherId}`;
    const replaced = notes.get(newer)?.supersedes;
    return replaced !== undefined ? `note ${newer} already replaces note ${replaced}` : undefined;
}

type Outcome = { proposal: Proposal } | { review: Review } | undefined;

/** What the evidence about one note would lead to, by thresholds from gate-config.ts. Never a forget. */
function outcomeFor(notes: Map<number, SweepNote>, id: number, e: Evidence): Outcome {
    const strongest = Math.max(e.contradicted, e.duplicate);
    if (strongest >= T.supersedeMin && e.by && e.by.p >= T.replacementMin && notes.has(e.by.id)) {
        const reason = e.duplicate >= e.contradicted ? 'duplicate' : 'contradicted';
        // supersede only lets a newer note replace an older one, and a note replace only one other note.
        const newer = Math.max(id, e.by.id);
        const blocker = proposalBlocker(notes, reason, id, newer, e.by.id);
        if (blocker) return { review: { id, why: `${blocker}; check by hand`, p: strongest } };
        return { proposal: { newer, older: Math.min(id, e.by.id), reason, p: { contradicted: e.contradicted, duplicate: e.duplicate, replacement: e.by.p } } };
    }
    if (e.ended >= T.endedReviewMin && T.endedReviewKinds.includes(notes.get(id)!.kind)) {
        return { review: { id, why: 'task or deadline appears to have ended: review, then supersede or forget by hand', p: e.ended } };
    }
    return undefined;
}

function decide(notes: Map<number, SweepNote>, evidence: Map<number, Evidence>): { proposals: Proposal[]; reviews: Review[] } {
    const proposals = new Map<string, Proposal>();
    const reviews: Review[] = [];
    for (const [id, e] of evidence) {
        const outcome = outcomeFor(notes, id, e);
        if (!outcome) continue;
        if ('review' in outcome) {
            reviews.push(outcome.review);
            continue;
        }
        const { proposal } = outcome;
        const key = `${proposal.newer}->${proposal.older}`;
        const previous = proposals.get(key);
        const strength = (p: Proposal) => Math.max(p.p.contradicted, p.p.duplicate);
        if (!previous || strength(proposal) > strength(previous)) proposals.set(key, proposal);
    }
    return { proposals: [...proposals.values()], reviews };
}

// ---- the report ------------------------------------------------------------------------------

const fmt = (x: number) => x.toFixed(2);
const label = (notes: Map<number, SweepNote>, id: number) => {
    const note = notes.get(id);
    return note ? `#${id} ${note.topic} [${note.kind}, ${note.date}]` : `#${id}`;
};

interface Usage {
    requests: number;
    inputTokens: number;
    costUSD: number;
    model: string;
}

interface ReportInput {
    notes: Map<number, SweepNote>;
    groups: Group[];
    examined: number;
    usage: Usage;
    failures: string[];
    proposals: Proposal[];
    reviews: Review[];
    unused: SweepNote[];
    borderline: [number, Evidence][];
    seconds: number;
    now: Date;
}

function proposalLines({ notes, proposals }: ReportInput): string[] {
    if (!proposals.length) return ['None above threshold.'];
    return [
        '| Replacement (newer) | Old note | Reason | P(contradicted) | P(duplicate) | P(replacement) |',
        '| - | - | - | - | - | - |',
        ...proposals.map(
            p => `| ${label(notes, p.newer)} | ${label(notes, p.older)} | ${p.reason} | ${fmt(p.p.contradicted)} | ${fmt(p.p.duplicate)} | ${fmt(p.p.replacement)} |`
        )
    ];
}

function reviewLines({ notes, reviews }: ReportInput): string[] {
    return reviews.length ? reviews.map(r => `- ${label(notes, r.id)}: ${r.why}${r.p != null ? ` (P=${fmt(r.p)})` : ''}`) : ['None.'];
}

function unusedLines({ notes, unused }: ReportInput): string[] {
    const max = SWEEP.reportLimits.unused;
    if (!unused.length) return ['None.'];
    return [
        ...unused.slice(0, max).map(n => `- ${label(notes, n.id)}: saved ${n.saved}, used ${n.uses} times${n.lastUsedAt ? `, last ${n.lastUsedAt.slice(0, 10)}` : ''}`),
        ...(unused.length > max ? [`- and ${unused.length - max} more (see details)`] : [])
    ];
}

function borderlineLines({ notes, borderline }: ReportInput): string[] {
    if (!borderline.length) return ['None.'];
    return [
        '| Note | P(contradicted) | P(duplicate) | P(ended) | P(most out of date) |',
        '| - | - | - | - | - |',
        ...borderline
            .slice(0, SWEEP.reportLimits.borderline)
            .map(([id, e]) => `| ${label(notes, id)} | ${fmt(e.contradicted)} | ${fmt(e.duplicate)} | ${fmt(e.ended)} | ${fmt(e.screen)} |`)
    ];
}

function failureLines({ failures }: ReportInput): string[] {
    if (!failures.length) return [];
    const more = failures.length > 10 ? [`- and ${failures.length - 10} more`] : [];
    return ['', '## Failures', '', ...failures.slice(0, 10).map(f => `- ${f}`), ...more];
}

function renderReport(input: ReportInput): string {
    const { notes, groups, examined, usage, failures, proposals, reviews, unused, borderline } = input;
    const cost = `Measured Jev cost: $${usage.costUSD.toFixed(5)} for ${usage.inputTokens.toLocaleString('en-US')} input tokens (${usage.model || 'no model'}; output is free). Wall time ${input.seconds.toFixed(1)}s.`;
    const thresholds = `Thresholds: supersede ≥ ${T.supersedeMin}, replacement ≥ ${T.replacementMin}, ended-review ≥ ${T.endedReviewMin} (kinds: ${T.endedReviewKinds.join(', ')}). The supersede proposals are for review only: the sweep supersedes and forgets nothing.`;
    return `${[
        '# Memory sweep (DRY RUN)',
        '',
        `Nothing was changed. Run ${input.now.toISOString()}, scope ${SWEEP.scope}, ${notes.size} active notes, ${groups.length} Jev requests covering ${examined} notes (${failures.length} failed).`,
        '',
        cost,
        '',
        thresholds,
        '',
        `## Proposed supersedes (${proposals.length})`,
        '',
        ...proposalLines(input),
        '',
        `## Flagged for human review (${reviews.length})`,
        '',
        ...reviewLines(input),
        '',
        `## Unused for ${SWEEP.unusedAfterDays}+ days: review only, never acted on (${unused.length})`,
        '',
        ...unusedLines(input),
        '',
        `## Borderline: P ≥ ${SWEEP.borderlineMin} but below an action threshold (${borderline.length})`,
        '',
        'For tuning the thresholds.',
        '',
        ...borderlineLines(input),
        ...failureLines(input),
        '',
        '## Side effects',
        '',
        'None on the notes. The sweep reads notes, usage counts, and embeddings from D1 and makes no recall or get call, so no note was counted as used.'
    ].join('\n')}\n`;
}

// ---- the sweep -------------------------------------------------------------------------------

export interface SweepOutcome {
    id: number;
    summary: string;
}

/** Ask Jev about every group, SWEEP.concurrency at a time. A failed group is recorded, and the others carry on. */
async function askGroups(jev: Jev, groups: Group[], usage: Usage, failures: string[]): Promise<Map<number, Evidence>> {
    const evidence = new Map<number, Evidence>();
    const queue = [...groups];
    await Promise.all(
        Array.from({ length: SWEEP.concurrency }, async () => {
            for (let group = queue.shift(); group; group = queue.shift()) {
                try {
                    const result = await jev({ today: new Date().toISOString().slice(0, 10), memories: group.notes.map(viewOf) }, groupQuestions(group));
                    usage.requests++;
                    usage.inputTokens += result.inputTokens;
                    usage.costUSD += result.costUSD;
                    usage.model = result.model;
                    foldGroup(evidence, group, result);
                } catch (error) {
                    failures.push(`group ${group.notes.map(note => note.id).join(',')}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
        })
    );
    return evidence;
}

export async function runSweep(db: D1Database, jev: Jev, now: Date = new Date()): Promise<SweepOutcome> {
    const started = Date.now();
    const list = await readNotes(db);
    const notes = new Map(list.map(note => [note.id, note]));
    const cutoff = now.getTime() - SWEEP.unusedAfterDays * DAY_MS;
    const unused = list.filter(note => Date.parse(note.saved) < cutoff && (!note.lastUsedAt || Date.parse(note.lastUsedAt) < cutoff));

    const { groups, examined } = buildGroups(list);
    const usage: Usage = { requests: 0, inputTokens: 0, costUSD: 0, model: '' };
    const failures: string[] = [];
    const evidence = await askGroups(jev, groups, usage, failures);
    const { proposals, reviews } = decide(notes, evidence);

    const acted = new Set([...proposals.map(p => p.older), ...reviews.map(r => r.id)]);
    const score = (e: Evidence) => Math.max(e.contradicted, e.duplicate, e.ended);
    const borderline = [...evidence].filter(([id, e]) => !acted.has(id) && score(e) >= SWEEP.borderlineMin).sort((a, b) => score(b[1]) - score(a[1]));
    const unusedOnly = unused.filter(note => !acted.has(note.id));

    const summary = `Dry-run sweep: ${list.length} notes in ${groups.length} Jev requests (${failures.length} failed), ${usage.inputTokens} input tokens, $${usage.costUSD.toFixed(5)}. Would supersede ${proposals.length}, flag ${reviews.length} for review, ${unusedOnly.length} unused 90+ days.`;
    const report = renderReport({ notes, groups, examined: examined.size, usage, failures, proposals, reviews, unused: unusedOnly, borderline, seconds: (Date.now() - started) / 1000, now });
    const details = JSON.stringify({ usage, groups: groups.map(g => ({ related: g.related, ids: g.notes.map(n => n.id) })), evidence: Object.fromEntries(evidence), proposals, reviews, unused: unusedOnly.map(n => n.id), failures });

    const saved = await db.prepare('INSERT INTO sweep_reports (summary, report, details) VALUES (?1, ?2, ?3) RETURNING id').bind(summary, report, details).first<{ id: number }>();
    await db.prepare('DELETE FROM sweep_reports WHERE id NOT IN (SELECT id FROM sweep_reports ORDER BY id DESC LIMIT ?1)').bind(SWEEP.keepReports).run();
    console.log(JSON.stringify({ event: 'memory_sweep', dry_run: true, report_id: saved?.id, summary }));
    return { id: saved?.id ?? 0, summary };
}

/** The newest sweep report, or null when none has run. */
export async function latestSweepReport(db: D1Database): Promise<{ id: number; created_at: string; summary: string; report: string } | null> {
    return db.prepare('SELECT id, created_at, summary, report FROM sweep_reports ORDER BY id DESC LIMIT 1').first();
}
