/**
 * The decision gate. Before remember, supersede, and forget write, it asks Jev whether the write is
 * worth making, using the existing notes closest to it (found with the embeddings in note_vectors).
 * In log-only mode it records the verdict and Jev's probabilities and the write goes ahead; in
 * enforce mode it refuses a write it would stop, with a message telling the agent what to do
 * instead: skip it, or supersede note N. Every check is logged, allowed or refused. If Jev or its
 * key is unavailable the write goes ahead and the failure is logged.
 * Thresholds and the mode are in gate-config.ts.
 */

import { GATE, type GateMode } from './gate-config';
import { choiceOf, type Jev, type JevResult, noulOf, type Question, topNote } from './jev';
import { getNote, type Note, type ParsedRemember, UserError } from './notes';
import { type SimilarProbe, similarIds, type VectorRow } from './search';
import { decodeVector, EMBEDDING_MODEL, type Embed, embeddingText, tryEmbed } from './vectors';

export interface GateRuntime {
    jev: Jev;
    mode: GateMode;
}

type Tool = 'remember' | 'supersede' | 'forget';

export interface Decision {
    verdict: string;
    /** What the gate wants: allow, or stop the write with `message` for the agent. */
    action: 'allow' | 'block';
    message?: string;
    /** Jev's probabilities by question id. */
    probabilities: Record<string, number | Record<string, number>>;
    existingIds: number[];
    /** What the write is about: a topic or a note id, to find the log line again. */
    subject: string;
    /** Absent when no Jev call was needed. */
    jev?: { model: string; inputTokens: number; latencyMs: number; costUSD: number };
}

/** An existing note as Jev sees it. */
export interface NoteView {
    id: number;
    topic: string;
    kind: string;
    project: string;
    date: string;
    text: string;
}

/** What a check with nothing to ask answers. */
const NO_ANSWERS: JevResult = { model: '', answers: {}, inputTokens: 0, latencyMs: 0, costUSD: 0 };

const today = () => new Date().toISOString().slice(0, 10);
const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1)}…`);
const jevMeta = (r: JevResult) => ({ model: r.model, inputTokens: r.inputTokens, latencyMs: r.latencyMs, costUSD: r.costUSD });

/** Options for a choice over notes: one per id, and "none". */
const noteOptions = (notes: NoteView[]): Record<string, string> => ({
    ...Object.fromEntries(notes.map(note => [`#${note.id}`, note.topic])),
    none: 'None of them'
});

/** Read these notes in the order given, with the start of their text. Forgotten notes are left out. */
async function readViews(db: D1Database, ids: number[]): Promise<NoteView[]> {
    if (!ids.length) return [];
    const { results } = await db
        .prepare(
            `SELECT id, topic, kind, project, substr(coalesce(decided_on, created_at), 1, 10) AS date, substr(text, 1, ?2) AS text
             FROM notes WHERE deleted_at IS NULL AND id IN (SELECT value FROM json_each(?1))`
        )
        .bind(JSON.stringify(ids), GATE.maxCharsPerNote)
        .all<NoteView>();
    const rows = new Map(results.map(row => [row.id, row]));
    return ids.flatMap(id => rows.get(id) ?? []);
}

const viewOf = (note: Note): NoteView => ({
    id: note.id,
    topic: note.topic,
    kind: note.kind,
    project: note.project,
    date: (note.decided_on ?? note.created_at).slice(0, 10),
    text: clip(note.text, GATE.maxCharsPerNote)
});

/** The candidate's embedding, computed before it is saved. Null when embedding is unavailable; the caller then looks for close notes by keyword. */
export async function candidateVector(embed: Embed | undefined, candidate: Pick<ParsedRemember, 'topic' | 'text'>): Promise<number[] | null> {
    return (await tryEmbed(embed, [embeddingText(candidate)]))?.[0] ?? null;
}

// ---- remember --------------------------------------------------------------------------------

function rememberQuestions(existing: NoteView[]): Record<string, Question> {
    const questions: Record<string, Question> = {
        worth_saving: {
            type: 'noul',
            instructions:
                'Would a later conversation need `candidate`, and is it something it could NOT work out from the code, the git history, or a guidance file? Answer no for routine progress, trivia, and anything a repository already records.'
        }
    };
    if (existing.length) {
        questions.duplicate = {
            type: 'noul',
            instructions: 'Does `candidate` say the same thing as one of `existing_memories`, adding no new information?'
        };
        questions.update_existing = {
            type: 'noul',
            instructions: 'Is `candidate` a newer version of one of `existing_memories`: the same subject, but with changed or additional facts?'
        };
        questions.makes_stale = {
            type: 'noul',
            instructions: 'Does `candidate` contradict or replace one of `existing_memories`, so that memory is no longer true?'
        };
        questions.closest = {
            type: 'choice',
            instructions: 'Which one of `existing_memories` is `candidate` closest to in subject?',
            criteria: noteOptions(existing)
        };
    }
    return questions;
}

function judgeRemember(
    p: { worth_saving: number; duplicate: number; update_existing: number; makes_stale: number },
    closest: NoteView | undefined,
    hasReplacement: boolean
): Pick<Decision, 'verdict' | 'action' | 'message'> {
    const T = GATE.remember;
    const label = closest ? `note ${closest.id} ("${closest.topic}")` : 'an existing note';
    if (!hasReplacement && p.duplicate >= T.duplicateBlock) {
        return {
            verdict: 'duplicate',
            action: 'block',
            message: `Memory gate: this note duplicates ${label}. Skip it: do not call remember again for this. If it adds a detail, call supersede, or remember with supersedes set to ${closest?.id ?? 'that note'}, instead.`
        };
    }
    if (!hasReplacement && (p.update_existing >= T.updateBlock || p.makes_stale >= T.makesStaleBlock)) {
        const stale = p.makes_stale >= T.makesStaleBlock;
        return {
            verdict: stale ? 'makes_stale' : 'update_existing',
            action: 'block',
            message: `Memory gate: this note ${stale ? 'makes' : 'updates'} ${label}${stale ? ' out of date' : ''}. Save it again with supersedes set to ${closest?.id ?? 'that note'}, so the old note is replaced and not left beside it.`
        };
    }
    // Advisory only: logged so a week of verdicts shows what it would catch, but it never stops a write.
    if (p.worth_saving <= T.notWorthRejectBelow) return { verdict: 'not_worth', action: 'allow' };
    return { verdict: 'save', action: 'allow' };
}

/** What similarIds looks around for a remember candidate, which has no id yet. */
export const rememberProbe = (parsed: ParsedRemember): SimilarProbe => ({
    id: 0,
    topic: parsed.topic,
    project: parsed.project,
    scope: parsed.scope,
    supersedes: parsed.supersedes ?? undefined,
    tags: parsed.tags
});

/**
 * The existing notes Jev sees beside a remember candidate, closest first. `vector` is the
 * candidate's embedding from candidateVector, or null; `vectors` is similarVectors for
 * rememberProbe, when already started.
 */
export async function rememberNeighbours(db: D1Database, parsed: ParsedRemember, vector: number[] | null, vectors?: Promise<VectorRow[]>): Promise<NoteView[]> {
    return readViews(db, await similarIds(db, rememberProbe(parsed), vector, { limit: GATE.neighbours }, vectors));
}

/** `existing` is rememberNeighbours for the candidate. */
export async function gateRemember(jev: Jev, parsed: ParsedRemember, existing: NoteView[]): Promise<Decision> {
    const state = {
        today: today(),
        candidate: {
            topic: parsed.topic,
            kind: parsed.kind,
            project: parsed.project,
            tags: parsed.tags,
            decided_on: parsed.decidedOn ?? undefined,
            text: clip(parsed.text, GATE.maxCharsCandidate)
        },
        existing_memories: existing
    };
    const result = await jev(state, rememberQuestions(existing));
    const asked = existing.length > 0;
    const p = {
        worth_saving: noulOf(result, 'worth_saving'),
        duplicate: asked ? noulOf(result, 'duplicate') : 0,
        update_existing: asked ? noulOf(result, 'update_existing') : 0,
        makes_stale: asked ? noulOf(result, 'makes_stale') : 0
    };
    const closestProbabilities = choiceOf(result, 'closest');
    const closest = existing.find(note => note.id === (topNote(closestProbabilities).id ?? existing[0]?.id));
    return {
        ...judgeRemember(p, closest, parsed.supersedes !== null),
        probabilities: { ...p, ...(closestProbabilities ? { closest: closestProbabilities } : {}) },
        existingIds: existing.map(note => note.id),
        subject: parsed.topic,
        jev: jevMeta(result)
    };
}

// ---- supersede -------------------------------------------------------------------------------

/** Null when either note is missing: supersede then reports that itself. */
export async function gateSupersede(db: D1Database, jev: Jev, id: number, supersedes: number): Promise<Decision | null> {
    const [replacement, replaced] = await Promise.all([getNote(db, id), getNote(db, supersedes)]);
    if (!replacement || !replaced) return null;
    const result = await jev(
        { today: today(), replacement: viewOf(replacement), replaced: viewOf(replaced) },
        {
            replaces: {
                type: 'noul',
                instructions: 'Is `replacement` a newer version of the same subject as `replaced`, so that `replaced` is no longer the current note?'
            }
        }
    );
    const replaces = noulOf(result, 'replaces');
    const base = { probabilities: { replaces }, existingIds: [replacement.id, replaced.id], subject: `${id} replaces ${supersedes}`, jev: jevMeta(result) };
    if (replaces < GATE.supersede.replacesMin) {
        return {
            ...base,
            verdict: 'supersede_doubtful',
            action: 'block',
            message: `Memory gate: note ${replacement.id} does not look like a newer version of note ${replaced.id} ("${replaced.topic}"). Do not link them: leave both notes as they are. If you meant to replace a different note, call supersede again with id ${replacement.id} and that note's id as supersedes.`
        };
    }
    return { ...base, verdict: 'supersede_ok', action: 'allow' };
}

// ---- forget ----------------------------------------------------------------------------------

function forgetQuestions(others: NoteView[], askEnded: boolean): Record<string, Question> {
    const questions: Record<string, Question> = {};
    if (askEnded) {
        questions.ended = {
            type: 'noul',
            instructions: 'Does `target` describe a task, deadline, or time-limited state that has already ended as of `today`?'
        };
    }
    if (others.length) {
        questions.contradicted = {
            type: 'noul',
            instructions: 'Does a LATER memory in `other_memories` (a later `date` than `target`) contradict or replace `target`, so that it is no longer true?'
        };
        questions.duplicate = {
            type: 'noul',
            instructions: 'Does one of `other_memories` say the same thing as `target`, adding nothing `target` lacks?'
        };
        questions.replacement = {
            type: 'choice',
            instructions: 'Which one of `other_memories` replaces, contradicts, or duplicates `target`?',
            criteria: noteOptions(others)
        };
    }
    return questions;
}

function judgeForget(
    target: Note,
    p: { ended: number; contradicted: number; duplicate: number },
    replacementId: number | undefined,
    askEnded: boolean
): Pick<Decision, 'verdict' | 'action' | 'message'> {
    const F = GATE.forget;
    if (Math.max(p.contradicted, p.duplicate) >= F.supersedeInsteadMin && replacementId !== undefined) {
        const [newer, older] = [Math.max(target.id, replacementId), Math.min(target.id, replacementId)];
        const why = p.duplicate >= p.contradicted ? `duplicated by note ${replacementId}` : `contradicted by note ${replacementId}`;
        return {
            verdict: 'forget_use_supersede',
            action: 'block',
            message: `Memory gate: do not forget note ${target.id}. It is ${why}. Call supersede with id ${newer} and supersedes ${older}, so the history stays readable.`
        };
    }
    if (askEnded && p.ended >= F.evidenceMin) return { verdict: 'forget_ok', action: 'allow' };
    return {
        verdict: 'forget_unjustified',
        action: 'block',
        message: `Memory gate: not enough evidence to forget note ${target.id}. Skip the forget and leave the note as it is. A note is stale only if a later note contradicts it, the task or deadline it describes has ended (state notes only), or it duplicates another; "unused for a long time" is grounds for review, not for forgetting. If a newer note replaces it, call supersede with that note's id and supersedes ${target.id}.`
    };
}

/** Null when the note is missing: forget then reports that itself. */
export async function gateForget(db: D1Database, jev: Jev, id: number): Promise<Decision | null> {
    const [target, stored] = await Promise.all([
        getNote(db, id),
        db.prepare('SELECT vector FROM note_vectors WHERE note_id = ?1 AND model = ?2').bind(id, EMBEDDING_MODEL).first<{ vector: string }>()
    ]);
    if (!target) return null;
    // Already replaced: the evidence is on record and the history is kept, so forgetting it only hides it.
    if (target.superseded_by != null) {
        return { verdict: 'forget_already_superseded', action: 'allow', probabilities: {}, existingIds: [id, target.superseded_by], subject: String(id) };
    }
    const others = await readViews(db, await similarIds(db, target, stored ? decodeVector(stored.vector) : null, { limit: GATE.neighbours }));
    const askEnded = GATE.forget.endedKinds.includes(target.kind);
    // A note that is not a state note and has nothing close to it leaves nothing to ask Jev.
    const questions = forgetQuestions(others, askEnded);
    const result = Object.keys(questions).length ? await jev({ today: today(), target: viewOf(target), other_memories: others }, questions) : NO_ANSWERS;
    const p = {
        ended: askEnded ? noulOf(result, 'ended') : 0,
        contradicted: others.length ? noulOf(result, 'contradicted') : 0,
        duplicate: others.length ? noulOf(result, 'duplicate') : 0
    };
    const replacementProbabilities = choiceOf(result, 'replacement');
    return {
        ...judgeForget(target, p, topNote(replacementProbabilities).id, askEnded),
        probabilities: { ...p, ...(replacementProbabilities ? { replacement: replacementProbabilities } : {}) },
        existingIds: [id, ...others.map(note => note.id)],
        subject: String(id),
        ...(result === NO_ANSWERS ? {} : { jev: jevMeta(result) })
    };
}

// ---- applying a decision ---------------------------------------------------------------------

/**
 * Run a gate check, log it, and in enforce mode refuse the write it would stop (a UserError the
 * tool reports to the agent). Any failure of the check itself, such as Jev being down, lets the
 * write go ahead and is logged.
 */
export async function applyGate(gate: GateRuntime, tool: Tool, decide: () => Promise<Decision | null>): Promise<void> {
    let decision: Decision | null;
    try {
        decision = await decide();
    } catch (error) {
        console.warn(JSON.stringify({ event: 'memory_gate_fail_open', tool, mode: gate.mode, reason: String(error instanceof Error ? error.message : error).slice(0, 300) }));
        return;
    }
    if (!decision) return;
    const stops = decision.action !== 'allow';
    console.log(
        JSON.stringify({
            event: 'memory_gate',
            tool,
            mode: gate.mode,
            subject: decision.subject,
            verdict: decision.verdict,
            action: decision.action,
            refused: stops && gate.mode === 'enforce',
            ...(stops && gate.mode === 'enforce' ? { message: decision.message } : {}),
            probabilities: decision.probabilities,
            existing_ids: decision.existingIds,
            jev: decision.jev
        })
    );
    if (stops && gate.mode === 'enforce') throw new UserError(decision.message ?? 'Memory gate: this write was refused.');
}
