/**
 * Note embeddings for the semantic half of recall, kept in D1 beside the notes.
 *
 * Embedding is best effort. When the model call fails, such as when the Workers AI daily free
 * allocation is used up, saving and searching carry on with keywords alone, and the notes that
 * missed out are embedded by a later save.
 */

/** 384 dimensions, English. Changing it re-embeds notes a few at a time; rerun `just eval` for the thresholds. */
export const EMBEDDING_MODEL = '@cf/baai/bge-small-en-v1.5';

/** Recall scores at most this many of the newest notes semantically. Keyword search always covers every note. */
export const MAX_VECTORS = 1_000;

/** Older notes without an embedding that each save embeds along with the new note, in the same model call. */
const BACKFILL_PER_SAVE = 24;

/** Enough for the model's 512-token input; the rest of a long note would be cut off by the model anyway. */
const MAX_EMBEDDED_CHARS = 2_000;

/** Returns one vector per text, in order. Throws when the model is unavailable. */
export type Embed = (texts: string[]) => Promise<number[][]>;

interface Embeddable {
    id: number;
    topic: string;
    text: string;
}

/** What the model reads of a note: its topic and the start of its text. */
export const embeddingText = (note: Pick<Embeddable, 'topic' | 'text'>) => `${note.topic}. ${note.text}`.slice(0, MAX_EMBEDDED_CHARS);

/** The vectors, or null when there is no model or it failed: the caller then uses keywords only. */
export async function tryEmbed(embed: Embed | undefined, texts: string[]): Promise<number[][] | null> {
    if (!embed || !texts.length) return null;
    try {
        const vectors = await embed(texts);
        if (vectors.length !== texts.length) throw new Error(`asked for ${texts.length} vectors, got ${vectors.length}`);
        return vectors;
    } catch (error) {
        console.warn(JSON.stringify({ message: 'Embedding failed; using keyword search only.', error: String(error) }));
        return null;
    }
}

/** Base64 of the components scaled to signed bytes. Cosine similarity survives this to within about 0.004. */
export function encodeVector(vector: number[]): string {
    const peak = vector.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
    let bytes = '';
    for (const value of vector) bytes += String.fromCharCode(Math.round((value / peak) * 127) & 0xff);
    return btoa(bytes);
}

/** The signed-byte components of a stored vector. Not unit length; similarityTo and cosine similarity do not need it. */
export function decodeVector(encoded: string): number[] {
    const bytes = atob(encoded);
    return Array.from(bytes, (_, i) => {
        const code = bytes.charCodeAt(i);
        return code > 127 ? code - 256 : code;
    });
}

/**
 * A function giving the cosine similarity between `query` and an encoded vector; 0 when the sizes
 * differ. Recall calls it for every stored vector, inside the Workers Free plan's 10 ms of CPU per
 * request: 1,000 vectors took about 2 ms in Node.
 */
export function similarityTo(query: number[]): (encoded: string) => number {
    const queryLength = Math.hypot(...query);
    return encoded => {
        const bytes = atob(encoded);
        if (bytes.length !== query.length || !queryLength) return 0;
        let dot = 0;
        let squares = 0;
        for (let i = 0; i < bytes.length; i++) {
            const code = bytes.charCodeAt(i);
            const value = code > 127 ? code - 256 : code;
            dot += value * query[i]!;
            squares += value * value;
        }
        return squares ? dot / (Math.sqrt(squares) * queryLength) : 0;
    };
}

/** Up to BACKFILL_PER_SAVE of the newest MAX_VECTORS active notes, other than `skip`, that have no vector for the current model. */
const missingQuery = (db: D1Database, skip: number) =>
    db
        .prepare(
            `SELECT n.id, n.topic, n.text
             FROM (SELECT id, topic, text FROM notes WHERE deleted_at IS NULL ORDER BY id DESC LIMIT ${MAX_VECTORS}) AS n
             LEFT JOIN note_vectors AS v ON v.note_id = n.id AND v.model = ?1
             WHERE v.note_id IS NULL AND n.id <> ?2
             ORDER BY n.id DESC
             LIMIT ?3`
        )
        .bind(EMBEDDING_MODEL, skip, BACKFILL_PER_SAVE);

async function storeVectors(db: D1Database, vectors: Map<number, number[]>): Promise<void> {
    await db
        .prepare(
            `INSERT OR REPLACE INTO note_vectors (note_id, model, vector)
             SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.vector') FROM json_each(?1)`
        )
        .bind(JSON.stringify([...vectors].map(([id, vector]) => ({ id, vector: encodeVector(vector) }))), EMBEDDING_MODEL)
        .run();
}

/**
 * Store the vector of a note that was just saved, together with those of up to BACKFILL_PER_SAVE
 * older notes that have none for the current model, as embedNote does. The vector is stored while
 * the older notes are read, as neither waits for the other. Returns how many older notes were read.
 */
export async function storeKnownVector(db: D1Database, embed: Embed | undefined, noteId: number, known: number[]): Promise<number> {
    const [{ results: missing }] = await Promise.all([missingQuery(db, noteId).all<Embeddable>(), storeVectors(db, new Map([[noteId, known]]))]);
    const embedded = await tryEmbed(embed, missing.map(embeddingText));
    if (embedded) await storeVectors(db, new Map(missing.map((item, index) => [item.id, embedded[index]!])));
    return missing.length;
}

/**
 * Embed a note that was just saved and store its vector, together with up to BACKFILL_PER_SAVE
 * older notes that have none for the current model. Only the newest MAX_VECTORS notes are looked
 * at: recall scores no others, and the bound keeps a save from reading the whole table. Returns
 * the new note's vector, or null when embedding is unavailable. A caller that already embedded
 * the note, as the decision gate does before saving, passes `known` to spare a second model call.
 */
export async function embedNote(db: D1Database, embed: Embed | undefined, note: Embeddable, known?: number[] | null): Promise<number[] | null> {
    if (known) {
        await storeKnownVector(db, embed, note.id, known);
        return known;
    }
    if (!embed) return null;
    const { results: missing } = await missingQuery(db, note.id).all<Embeddable>();
    const toEmbed = [note, ...missing];
    const embedded = await tryEmbed(embed, toEmbed.map(embeddingText));
    if (!embedded) return null;
    await storeVectors(db, new Map(toEmbed.map((item, index) => [item.id, embedded[index]!])));
    return embedded[0]!;
}
