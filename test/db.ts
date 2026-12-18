import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

/** A tiny D1-shaped adapter over Node's SQLite, used only by tests. */
export function createTestDb() {
    const sqlite = new DatabaseSync(':memory:');
    for (const file of [
        '0001_create_notes.sql',
        '0002_add_created_with.sql',
        '0003_add_project_and_tags.sql',
        '0004_personal_scope_and_replacements.sql'
    ]) {
        sqlite.exec(readFileSync(join(root, 'migrations', file), 'utf8'));
    }

    const prepare = (sql: string) => {
        const statement = sqlite.prepare(sql);
        let params: unknown[] = [];
        const bound = {
            bind(...values: unknown[]) {
                params = values;
                return bound;
            },
            async first<T>() {
                return (statement.get(...params) as T | undefined) ?? null;
            },
            async all<T>() {
                return { results: statement.all(...params) as T[] };
            },
            async run() {
                statement.run(...params);
                return { success: true };
            }
        };
        return bound;
    };

    return { prepare };
}
