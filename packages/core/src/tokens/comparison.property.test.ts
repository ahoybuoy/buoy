import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { compareTokens } from './comparison.js';
import type { DesignToken, TokenValue } from '../models/token.js';

const NUM_RUNS = 150;

const hexArb = fc
  .integer({ min: 0, max: 0xffffff })
  .map((n) => `#${n.toString(16).padStart(6, '0')}`);

const tokenValueArb: fc.Arbitrary<TokenValue> = fc.oneof(
  fc.record({
    type: fc.constant('color' as const),
    hex: hexArb,
  }),
  fc.record({
    type: fc.constant('spacing' as const),
    value: fc.integer({ min: 0, max: 128 }),
    unit: fc.constantFrom('px', 'rem', 'em'),
  }),
  fc.record({
    type: fc.constant('raw' as const),
    value: fc.string({ maxLength: 16 }),
  }),
);

const tokenNameArb = fc.oneof(
  fc.string({ minLength: 1, maxLength: 16 }),
  fc.constantFrom(
    'color.primary',
    'color-primary',
    'color_primary',
    'Color.Primary',
    'spacing.md',
    'spacing-md',
  ),
);

function makeToken(id: string, name: string, value: TokenValue): DesignToken {
  return {
    id,
    name,
    category:
      value.type === 'color'
        ? 'color'
        : value.type === 'spacing'
          ? 'spacing'
          : 'other',
    value,
    source: { type: 'json', path: 'generated.json' },
    aliases: [],
    usedBy: [],
    metadata: {},
    scannedAt: new Date(0),
  };
}

const uniqueTokenListArb = fc
  .uniqueArray(
    fc.record({
      id: fc.uuid(),
      name: tokenNameArb,
      value: tokenValueArb,
    }),
    { selector: (token) => token.id, maxLength: 12 },
  )
  .map((rows) => rows.map((row) => makeToken(row.id, row.name, row.value)));

function idsOf(tokens: DesignToken[]): string[] {
  return tokens.map((token) => token.id);
}

describe('compareTokens properties', () => {
  it('conserves unique-ID tokens: matched + missing/orphan equals each input length', () => {
    fc.assert(
      fc.property(
        uniqueTokenListArb,
        uniqueTokenListArb,
        (designTokens, codeTokens) => {
          const result = compareTokens(designTokens, codeTokens);

          expect(result.summary.matched + result.summary.missing).toBe(
            designTokens.length,
          );
          expect(result.summary.matched + result.summary.orphan).toBe(
            codeTokens.length,
          );
          expect(result.matches.length).toBe(result.summary.matched);
          expect(result.missingTokens.length).toBe(result.summary.missing);
          expect(result.orphanTokens.length).toBe(result.summary.orphan);
          expect(result.summary.totalDesignTokens).toBe(designTokens.length);
          expect(result.summary.totalCodeTokens).toBe(codeTokens.length);
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('never double-matches a token across matches, missingTokens, and orphanTokens', () => {
    fc.assert(
      fc.property(
        uniqueTokenListArb,
        uniqueTokenListArb,
        (designTokens, codeTokens) => {
          const result = compareTokens(designTokens, codeTokens);

          const matchedDesignIds = result.matches.map(
            (match) => match.designToken.id,
          );
          const matchedCodeIds = result.matches.map(
            (match) => match.codeToken.id,
          );
          const missingIds = idsOf(result.missingTokens);
          const orphanIds = idsOf(result.orphanTokens);

          expect(new Set(matchedDesignIds).size).toBe(matchedDesignIds.length);
          expect(new Set(matchedCodeIds).size).toBe(matchedCodeIds.length);
          expect(new Set(missingIds).size).toBe(missingIds.length);
          expect(new Set(orphanIds).size).toBe(orphanIds.length);

          const designSeen = new Set([...matchedDesignIds, ...missingIds]);
          const codeSeen = new Set([...matchedCodeIds, ...orphanIds]);
          expect(designSeen.size).toBe(designTokens.length);
          expect(codeSeen.size).toBe(codeTokens.length);
          expect([...designSeen].sort()).toEqual(
            idsOf(designTokens).slice().sort(),
          );
          expect([...codeSeen].sort()).toEqual(
            idsOf(codeTokens).slice().sort(),
          );

          for (const id of matchedDesignIds) {
            expect(missingIds).not.toContain(id);
          }
          for (const id of matchedCodeIds) {
            expect(orphanIds).not.toContain(id);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('is reflexive: comparing a unique-ID list to itself yields no missing, orphan, or drift', () => {
    fc.assert(
      fc.property(uniqueTokenListArb, (tokens) => {
        const result = compareTokens(tokens, tokens);

        expect(result.missingTokens).toHaveLength(0);
        expect(result.orphanTokens).toHaveLength(0);
        expect(result.summary.missing).toBe(0);
        expect(result.summary.orphan).toBe(0);
        expect(result.summary.matched).toBe(tokens.length);
        expect(result.summary.matchedWithDrift).toBe(0);
        expect(
          result.matches.every((match) => match.valueDrift === false),
        ).toBe(true);
        expect(
          result.matches.every(
            (match) => match.designToken.id === match.codeToken.id,
          ),
        ).toBe(true);
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('matches duplicate names to the same identity on self-comparison', () => {
    const tokens = [
      makeToken('id-a', 'color-primary', { type: 'raw', value: 'one' }),
      makeToken('id-b', 'color-primary', { type: 'raw', value: 'two' }),
    ];
    const result = compareTokens(tokens, tokens);

    expect(result.summary.missing).toBe(0);
    expect(result.summary.orphan).toBe(0);
    expect(result.summary.matchedWithDrift).toBe(0);
    expect(
      result.matches.map((match) => [match.designToken.id, match.codeToken.id]),
    ).toEqual([
      ['id-a', 'id-a'],
      ['id-b', 'id-b'],
    ]);
  });

  it('does not report drift for identical shadow values matched by identity', () => {
    const shadow = {
      type: 'shadow' as const,
      x: 0,
      y: 1,
      blur: 2,
      spread: 0,
      color: '#000000',
    };
    const design = [
      {
        ...makeToken('shadow-1', 'shadow.sm', { type: 'raw', value: 'unused' }),
        category: 'shadow' as const,
        value: shadow,
      },
    ];
    const code = [
      {
        ...makeToken('shadow-1', 'elevation-sm', { type: 'raw', value: 'unused' }),
        category: 'shadow' as const,
        value: shadow,
      },
    ];

    const result = compareTokens(design, code);

    expect(result.matches).toHaveLength(1);
    expect(result.matches[0]?.valueDrift).toBe(false);
    expect(result.summary.matchedWithDrift).toBe(0);
  });
});
