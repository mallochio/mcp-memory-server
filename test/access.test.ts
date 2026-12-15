import { describe, expect, it } from 'vitest';
import { isAllowedId, parseAllowedIds } from '../src/access';

describe('GitHub access allowlist', () => {
    it('accepts only positive numeric GitHub user ids', () => {
        const allowed = parseAllowedIds(' 12345, 0, -7, mallochio, 999999999999999999999, 67890 ');
        expect([...allowed]).toEqual([12345, 67890]);
        expect(isAllowedId(allowed, 12345)).toBe(true);
        expect(isAllowedId(allowed, 67890)).toBe(true);
        expect(isAllowedId(allowed, 54321)).toBe(false);
        expect(isAllowedId(allowed, 0)).toBe(false);
    });

    it('denies everyone when the allowlist is empty or unset', () => {
        expect(parseAllowedIds('').size).toBe(0);
        expect(parseAllowedIds(undefined).size).toBe(0);
        expect(isAllowedId(parseAllowedIds(''), 12345)).toBe(false);
    });
});
