/** Query words, and the pure rules recall uses to decide which matches are worth returning and in what order. */

const MAX_QUERY_WORDS = 16;

const SUFFIXES = ['s', 'es', 'ed', 'ing', 'er', 'ers', 'ment', 'ments', 'ion', 'ions'];

/** Function words name no topic, so they neither search nor count towards how much of a query a note covers. */
const STOPWORDS = new Set(
    'a an and are as at be been but by can could did do does for from had has have how i if in into is it its me my of on or our should so than that the their them then there these they this to us was we were what when where which who why will with would you your'.split(
        ' '
    )
);

/**
 * Thresholds, set from `just eval`. Rerun it after changing one, and when the store has roughly
 * doubled: word rarity and similarity scores both drift as notes accumulate.
 */
export const TUNING = {
    /** A keyword match is strong when the query words it contains carry this share of the query's weight (rare words weigh more)... */
    minCoverage: 0.4,
    /** ...and at least this fraction of the best match's share. */
    relativeCoverage: 0.6,
    /** A semantic match is strong at this cosine similarity between query and note. */
    minSimilarity: 0.62,
    /** remember reports an existing note as similar at this cosine similarity between the two notes... */
    similarNote: 0.78,
    /** ...or, without embeddings, when it contains this share of the new topic's weight. */
    similarCoverage: 0.75,
    /** Reciprocal rank fusion constant, and how many semantic matches take part. */
    rrfK: 60,
    denseDepth: 50
};
export type Tuning = typeof TUNING;

function wordForms(word: string): string[] {
    const bases = new Set([word]);
    for (const suffix of SUFFIXES) {
        if (word.endsWith(suffix) && word.length - suffix.length >= 3) bases.add(word.slice(0, -suffix.length));
    }
    const forms = new Set<string>();
    for (const base of bases) {
        forms.add(base);
        for (const suffix of SUFFIXES) forms.add(base + suffix);
    }
    return [...forms];
}

/** A word in every common form. SQLite's porter stemmer is inconsistent across forms, so recall searches them all. */
export function formsOf(word: string): string[] {
    return word.length < 4 ? [word] : wordForms(word);
}

/** Every distinct word of the text, lowercased, in order. */
export function allWords(text: string): string[] {
    return [...new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, MAX_QUERY_WORDS);
}

/** The words a query searches for: its distinct words without function words, unless it has nothing else. */
export function queryWords(query: string): string[] {
    const words = allWords(query);
    const content = words.filter(word => !STOPWORDS.has(word));
    return content.length ? content : words;
}

/** One word's FTS5 query: the word in any common form. Words are letters and digits only, then quoted. */
export function wordQuery(word: string): string {
    return `(${formsOf(word)
        .map(form => `"${form}"`)
        .join(' OR ')})`;
}

/** Turn free text into an FTS5 query matching ANY word in any common form. */
export function toAnyWordQuery(query: string): string | undefined {
    const words = queryWords(query);
    return words.length ? words.map(wordQuery).join(' OR ') : undefined;
}

interface MatchBase {
    id: number;
    superseded: boolean;
    log: boolean;
    /** decided_on, or created_at without one. */
    at: string;
}

/** A note containing at least one query word. */
export interface KeywordMatch extends MatchBase {
    /** Bit i is set when the note contains query word i. */
    bits: number;
    /** The note contains the query's words as a phrase. */
    phrase: boolean;
    /** SQLite's bm25(): lower is better. */
    bm: number;
}

/** A note with an embedding, scored against the query's. */
export interface SemanticMatch extends MatchBase {
    similarity: number;
}

export interface Ranked {
    id: number;
    /** Share of the query's weight the note's words cover; absent when no query word matched. */
    coverage?: number;
    similarity?: number;
    /** Strong matches are returned; weak ones are counted and left out unless the caller asks for them. */
    strong: boolean;
}

const newestFirst = (a: MatchBase, b: MatchBase) => (a.at === b.at ? b.id - a.id : a.at < b.at ? 1 : -1);

/** Each match's share of the query's weight. A word in few notes says more about a note than a word in many. */
function coverages(matches: KeywordMatch[], wordCount: number, total: number): Map<number, number> {
    const weights = Array.from({ length: wordCount }, (_, word) => {
        const containing = matches.filter(match => (match.bits >> word) & 1).length;
        return Math.log(1 + (Math.max(total, containing) - containing + 0.5) / (containing + 0.5));
    });
    const whole = weights.reduce((sum, weight) => sum + weight, 0);
    const share = (match: KeywordMatch) => weights.reduce((sum, weight, word) => sum + ((match.bits >> word) & 1 ? weight : 0), 0) / whole;
    return new Map(matches.map(match => [match.id, whole > 0 ? share(match) : 0]));
}

/**
 * Order the matches best first and mark which are strong.
 *
 * Keyword order: the query as a phrase, then coverage, then current notes before superseded ones and
 * other kinds before logs, then BM25, then the newest. With semantic matches, the keyword order and
 * the similarity order are fused by reciprocal rank, so a note high in both comes first.
 *
 * `total` is roughly how many notes there are; it only sets how much a rare word outweighs a common one.
 */
export function rankMatches(keyword: KeywordMatch[], semantic: SemanticMatch[], wordCount: number, total: number, tuning: Tuning = TUNING): Ranked[] {
    const coverage = coverages(keyword, wordCount, total);
    const covered = (match: KeywordMatch) => coverage.get(match.id) ?? 0;
    const best = Math.max(0, ...coverage.values());
    const byKeywords = [...keyword].sort(
        (a, b) =>
            Number(b.phrase) - Number(a.phrase) ||
            covered(b) - covered(a) ||
            Number(a.superseded) - Number(b.superseded) ||
            Number(a.log) - Number(b.log) ||
            a.bm - b.bm ||
            newestFirst(a, b)
    );
    const bySimilarity = [...semantic].sort((a, b) => b.similarity - a.similarity || newestFirst(a, b)).slice(0, tuning.denseDepth);
    const similarity = new Map(bySimilarity.map(match => [match.id, match.similarity]));

    const describe = (id: number): Ranked => {
        const share = coverage.get(id);
        const cosine = similarity.get(id);
        const strongKeywords = share !== undefined && share >= tuning.minCoverage && share >= tuning.relativeCoverage * best;
        return {
            id,
            ...(share !== undefined ? { coverage: share } : {}),
            ...(cosine !== undefined ? { similarity: cosine } : {}),
            strong: strongKeywords || (cosine !== undefined && cosine >= tuning.minSimilarity)
        };
    };
    if (!bySimilarity.length) return byKeywords.map(match => describe(match.id));

    const fused = new Map<number, { match: MatchBase; score: number }>();
    for (const list of [byKeywords, bySimilarity]) {
        list.forEach((match, index) => {
            const entry = fused.get(match.id) ?? { match, score: 0 };
            entry.score += 1 / (tuning.rrfK + index + 1);
            fused.set(match.id, entry);
        });
    }
    return [...fused.values()]
        .sort((a, b) => Number(a.match.superseded) - Number(b.match.superseded) || b.score - a.score || newestFirst(a.match, b.match))
        .map(entry => describe(entry.match.id));
}
