import type { Embed } from '../src/vectors';

/**
 * A stand-in for the embedding model, used only by tests: one dimension per concept, so two texts
 * about the same thing point the same way whatever words they use. A text with none of these
 * words gets a zero vector, which is similar to nothing.
 */
const CONCEPTS = [
    ['disk', 'storage', 'volume', 'space'],
    ['deploy', 'deployment', 'release', 'rollout'],
    ['editor', 'vim', 'helix'],
    ['invoice', 'billing', 'payment']
];

export const fakeEmbed: Embed = async texts =>
    texts.map(text => {
        const words = text.toLowerCase().match(/[a-z]+/g) ?? [];
        return CONCEPTS.map(concept => words.filter(word => concept.includes(word)).length);
    });

export const failingEmbed: Embed = async () => {
    throw new Error('daily allocation used up');
};
