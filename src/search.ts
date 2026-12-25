/**
 * Recall: keyword search over every note, semantic search over the newest notes that have an
 * embedding, and the rules in rank.ts for what is worth returning. Also finds the existing notes
 * closest to one that was just saved.
 */

import {
    DEFAULT_RESULTS,
    EXCERPT_LENGTH,
    filterConditions,
    IMPORT_TAG,
    IS_IMPORTED,
    IS_SUPERSEDED,
    MAX_RESULTS,
    META_COLUMNS,
    type MetaRow,
    type Note,
    type NotePreview,
    normalizeProject,
    optionalTag,
    parseScopeFilter,
    previewFromRow,
    REPLACEMENT_JOIN,
    requireText,
    type ScopeFilter,
    scopeCondition,
    UserError
} from './notes';
import { allWords, formsOf, type KeywordMatch, queryWords, rankMatches, type SemanticMatch, TUNING, type Tuning, wordQuery } from './rank';
import { EMBEDDING_MODEL, type Embed, MAX_VECTORS, similarityTo, tryEmbed } from './vectors';

const MAX_QUERY = 1_000;
export const MAX_SIMILAR = 3;

export interface RecallInput {
    query: string;
    project?: string;
    tag?: string;
    scope?: string;
    limit?: number;
    /** Also return notes that have an active replacement. They are left out by default. */
    include_superseded?: boolean;
    /** Also return weak matches, which are otherwise counted in `withheld` and left out. */
    include_weak?: boolean;
}

export interface SearchOptions {
    /** Without it, or when it fails, recall is keyword search only. */
    embed?: Embed;
    now?: Date;
    tuning?: Tuning;
    /** similarNotes returns at most this many notes. Defaults to MAX_SIMILAR. */
    limit?: number;
}

/** What similarNotes needs to know about the note it looks around: a saved note, or one about to be saved with id 0. */
export type SimilarProbe = Pick<Note, 'id' | 'topic' | 'project' | 'scope' | 'supersedes' | 'tags'>;

export interface RecallResult {
    notes: NotePreview[];
    /** Notes that share some of the query's words but too few to count as a match, and were left out. */
    withheld: number;
}

/** An existing note close to one just saved. */
export interface SimilarNote {
    id: number;
    topic: string;
    project: string;
    date: string;
}

interface Filter {
    scope: ScopeFilter;
    project: string;
    tag: string;
    includeSuperseded: boolean;
    exclude: number[];
    /** true: only imports from the web; false: only other notes. Absent: both. */
    imported?: boolean;
}

/** The condition every search applies to notes aliased n, before any ranking, limit, or count. */
function where(filter: Filter, binds: unknown[]): string {
    const conditions = ['n.deleted_at IS NULL', scopeCondition(filter.scope), ...filterConditions(filter.project, filter.tag, binds)];
    if (filter.imported !== undefined) conditions.push(filter.imported ? IS_IMPORTED : `NOT ${IS_IMPORTED}`);
    if (!filter.includeSuperseded) conditions.push(`NOT ${IS_SUPERSEDED}`);
    if (filter.exclude.length) {
        binds.push(JSON.stringify(filter.exclude));
        conditions.push(`n.id NOT IN (SELECT value FROM json_each(?${binds.length}))`);
    }
    return conditions.join(' AND ');
}

const RANK_COLUMNS = `${IS_SUPERSEDED} AS superseded, n.kind = 'log' AS log, coalesce(n.decided_on, n.created_at) AS at`;

interface RankRow {
    id: number;
    superseded: number;
    log: number;
    at: string;
}

/**
 * Every note containing any of the words, with which words it contains. One statement: each word
 * and the phrase is a subquery SQLite runs once.
 *
 * `total` is the highest note id, which stands in for the number of notes when weighing how rare a
 * word is. Counting the notes a search covers would read every one of them on each recall, and D1
 * bills and caps rows read; the highest id costs one row and is close enough for a weight.
 */
function keywordQuery(db: D1Database, words: string[], phrase: string[], filter: Filter): D1PreparedStatement {
    const binds: unknown[] = [words.map(wordQuery).join(' OR ')];
    const conditions = where(filter, binds);
    const contains = (ftsQuery: string) => {
        binds.push(ftsQuery);
        return `(n.id IN (SELECT rowid FROM notes_fts WHERE notes_fts MATCH ?${binds.length}))`;
    };
    const bits = words.map((word, index) => `${contains(wordQuery(word))} * ${2 ** index}`).join(' + ');
    const asPhrase = phrase.length > 1 ? contains(`"${phrase.join(' ')}"`) : '0';
    return db
        .prepare(
            `SELECT n.id, bm25(notes_fts, 2.0, 1.0, 1.5, 1.5) AS bm, ${bits} AS bits, ${asPhrase} AS phrase, ${RANK_COLUMNS},
                 (SELECT max(id) FROM notes) AS total
             FROM notes_fts
             JOIN notes AS n ON n.id = notes_fts.rowid
             WHERE notes_fts MATCH ?1 AND ${conditions}`
        )
        .bind(...binds);
}

type KeywordRow = RankRow & { bm: number; bits: number; phrase: number; total: number };

function keywordMatches(results: KeywordRow[]): { matches: KeywordMatch[]; total: number } {
    return {
        matches: results.map(row => ({
            id: row.id,
            bm: row.bm,
            bits: row.bits,
            phrase: Boolean(row.phrase),
            superseded: Boolean(row.superseded),
            log: Boolean(row.log),
            at: row.at
        })),
        total: results[0]?.total ?? 0
    };
}

/**
 * The newest MAX_VECTORS notes that have an embedding. Reading them does not need the query's
 * vector, so recall fetches them while the query is being embedded.
 *
 * A project or the personal scope keeps few notes: once most notes have a vector, walking notes
 * and looking up their vectors reads fewer rows (6,403 rather than 9,931 for a project at 5,000
 * notes). Otherwise walking note_vectors newest first reads far fewer (2,467 rather than 14,497).
 */
function vectorQuery(db: D1Database, filter: Filter): D1PreparedStatement {
    const binds: unknown[] = [EMBEDDING_MODEL];
    const conditions = where(filter, binds);
    const [from, order] = filter.project || filter.scope === 'personal'
        ? ['note_vectors AS v JOIN notes AS n ON n.id = v.note_id', 'n.id']
        : ['note_vectors AS v CROSS JOIN notes AS n ON n.id = v.note_id', 'v.note_id'];
    return db
        .prepare(
            `SELECT n.id, v.vector, ${RANK_COLUMNS}
             FROM ${from}
             WHERE v.model = ?1 AND ${conditions}
             ORDER BY ${order} DESC
             LIMIT ${MAX_VECTORS}`
        )
        .bind(...binds);
}

export type VectorRow = RankRow & { vector: string };

/** Each row of vectorQuery scored against `vector`. */
function semanticMatches(results: VectorRow[], vector: number[]): SemanticMatch[] {
    const similarity = similarityTo(vector);
    return results.map(row => ({
        id: row.id,
        similarity: similarity(row.vector),
        superseded: Boolean(row.superseded),
        log: Boolean(row.log),
        at: row.at
    }));
}

/** Up to EXCERPT_LENGTH characters of the text, starting shortly before the first query word in it. */
function excerptAround(text: string, forms: Set<string>): string {
    if (text.length <= EXCERPT_LENGTH) return text;
    let hit = -1;
    for (const word of text.matchAll(/[\p{L}\p{N}]+/gu)) {
        if (forms.has(word[0].toLowerCase())) {
            hit = word.index;
            break;
        }
    }
    // previewFromRow cuts the end and marks it; a hit near the start needs no leading cut.
    if (hit < EXCERPT_LENGTH * 0.6) return text;
    let start = Math.min(hit - Math.floor(EXCERPT_LENGTH / 3), text.length - (EXCERPT_LENGTH - 1));
    const wordBreak = text.indexOf(' ', start);
    if (wordBreak >= 0 && wordBreak < hit) start = wordBreak + 1;
    return `…${text.slice(start, start + EXCERPT_LENGTH)}`;
}

/** Previews of the notes with these ids, in the order given. */
async function previews(db: D1Database, ids: number[], words: string[], now: Date): Promise<NotePreview[]> {
    if (!ids.length) return [];
    const { results } = await db
        .prepare(
            `SELECT ${META_COLUMNS}, n.text
             FROM notes AS n
             ${REPLACEMENT_JOIN}
             WHERE n.id IN (SELECT value FROM json_each(?1))`
        )
        .bind(JSON.stringify(ids))
        .all<MetaRow & { text: string }>();
    const rows = new Map(results.map(row => [row.id, row]));
    const forms = new Set(words.flatMap(formsOf));
    return ids.flatMap(id => {
        const row = rows.get(id);
        return row ? [previewFromRow(row, excerptAround(row.text, forms), row.text.length, now)] : [];
    });
}

/**
 * Search memory, best first, returning only strong matches: see rankMatches for the order and
 * TUNING for what counts as strong. An empty result means memory has nothing on the subject, which
 * is the common case for a question about something never saved.
 */
export async function recallNotes(db: D1Database, input: RecallInput, options: SearchOptions = {}): Promise<RecallResult> {
    const query = requireText(input.query, 'query', MAX_QUERY);
    const words = queryWords(query);
    if (!words.length) throw new UserError('The query has no searchable words. Use letters or digits.');
    const project = normalizeProject(input.project);
    const limit = input.limit ?? DEFAULT_RESULTS;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_RESULTS) {
        throw new UserError(`limit must be an integer from 1 to ${MAX_RESULTS}.`);
    }
    const filter: Filter = {
        scope: parseScopeFilter(input.scope, project),
        project,
        tag: optionalTag(input.tag),
        includeSuperseded: input.include_superseded === true,
        exclude: []
    };

    // One D1 round trip for both searches, while the query is embedded. When embedding fails the vectors go unused.
    const searches = [keywordQuery(db, words, allWords(query), filter), ...(options.embed ? [vectorQuery(db, filter)] : [])];
    const [[keywordRows, vectorRows], queryVector] = await Promise.all([db.batch(searches), tryEmbed(options.embed, [query])]);
    const keyword = keywordMatches(keywordRows!.results as KeywordRow[]);
    const semantic = queryVector && vectorRows ? semanticMatches(vectorRows.results as VectorRow[], queryVector[0]!) : [];
    const ranked = rankMatches(keyword.matches, semantic, words.length, keyword.total, options.tuning);
    const shown = input.include_weak ? ranked : ranked.filter(match => match.strong);
    return {
        notes: await previews(
            db,
            shown.slice(0, limit).map(match => match.id),
            words,
            options.now ?? new Date()
        ),
        withheld: input.include_weak ? 0 : ranked.filter(match => !match.strong && match.coverage !== undefined).length
    };
}

/**
 * Up to three existing notes close to `note`, which was just saved (or, for the decision gate,
 * is about to be), so its author can replace one instead of leaving two notes that say nearly
 * the same thing. With the note's embedding, close
 * means similar text; without one, a note containing most of the new topic's words.
 */
export async function similarNotes(db: D1Database, note: SimilarProbe, vector: number[] | null, options: SearchOptions = {}): Promise<SimilarNote[]> {
    const ids = await similarIds(db, note, vector, options);
    if (!ids.length) return [];
    const { results } = await db
        .prepare(
            `SELECT n.id, n.topic, n.project, substr(coalesce(n.decided_on, n.created_at), 1, 10) AS date
             FROM notes AS n WHERE n.id IN (SELECT value FROM json_each(?1))`
        )
        .bind(JSON.stringify(ids))
        .all<SimilarNote>();
    const rows = new Map(results.map(row => [row.id, row]));
    return ids.flatMap(id => rows.get(id) ?? []);
}

const similarFilter = (note: SimilarProbe): Filter => ({
    scope: note.scope === 'personal' || note.project === 'personal' ? 'personal' : 'shared',
    project: '',
    tag: '',
    includeSuperseded: false,
    exclude: [note.id, ...(note.supersedes != null ? [note.supersedes] : [])],
    // Like with like: a web page must not block or retire what the user said, nor the reverse.
    imported: note.tags.includes(IMPORT_TAG)
});

/** The rows similarIds scores `note`'s vector against. Start it before the vector is ready and pass it to similarIds. */
export const similarVectors = async (db: D1Database, note: SimilarProbe): Promise<VectorRow[]> =>
    (await vectorQuery(db, similarFilter(note)).all<VectorRow>()).results;

/** The ids of the notes similarNotes returns, closest first, without reading the notes. `vectors`: similarVectors for `note`, when already started. */
export async function similarIds(
    db: D1Database,
    note: SimilarProbe,
    vector: number[] | null,
    options: SearchOptions = {},
    vectors?: Promise<VectorRow[]>
): Promise<number[]> {
    const tuning = options.tuning ?? TUNING;
    const filter = similarFilter(note);
    let ids: number[];
    if (vector) {
        const semantic = semanticMatches(await (vectors ?? similarVectors(db, note)), vector);
        ids = semantic
            .filter(match => match.similarity >= tuning.similarNote)
            .sort((a, b) => b.similarity - a.similarity)
            .map(match => match.id);
    } else {
        const words = queryWords(note.topic);
        // One shared word says little: "Deploy" would match every note about deploying.
        if (words.length < 2) return [];
        const keyword = keywordMatches((await keywordQuery(db, words, allWords(note.topic), filter).all<KeywordRow>()).results);
        ids = rankMatches(keyword.matches, [], words.length, keyword.total, tuning)
            .filter(match => (match.coverage ?? 0) >= tuning.similarCoverage)
            .map(match => match.id);
    }
    return ids.slice(0, options.limit ?? MAX_SIMILAR);
}
