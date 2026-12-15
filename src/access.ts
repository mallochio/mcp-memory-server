/** Parse the comma-separated numeric GitHub IDs allowed to use the server. */
export function parseAllowedIds(raw: unknown): Set<number> {
    const ids = new Set<number>();
    for (const part of String(raw ?? '').split(',')) {
        const value = part.trim();
        if (!/^\d+$/.test(value)) continue;
        const id = Number(value);
        if (Number.isSafeInteger(id) && id > 0) ids.add(id);
    }
    return ids;
}

/** An allowlist entry is a GitHub numeric user id, never a login. */
export function isAllowedId(allowed: Set<number>, githubId: number): boolean {
    return Number.isSafeInteger(githubId) && githubId > 0 && allowed.has(githubId);
}
