import { describe, it, expect } from 'vitest';
import * as fc from 'fast-check';
import { detectFormat, parseTokenFile, type TokenFormat } from './parser.js';
import {
  TokenCategorySchema,
  type DesignToken,
  type TokenCategory,
} from '../models/token.js';

const NUM_RUNS = 150;
const FORMATS: TokenFormat[] = ['dtcg', 'tokens-studio', 'style-dictionary'];
const CATEGORIES = new Set<TokenCategory>(TokenCategorySchema.options);
const SPACING_UNITS = new Set(['px', 'rem', 'em']);
const EDGE_KEYS = [
  '__proto__',
  'constructor',
  'prototype',
  '',
  '.',
  '/',
  'a.b',
  'a/b',
  'toString',
];

const jsonObjectArb = fc
  .jsonValue({ maxDepth: 3 })
  .map((value) => JSON.parse(JSON.stringify(value)) as unknown)
  .filter((value): value is Record<string, unknown> => {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  });

const hexArb = fc
  .integer({ min: 0, max: 0xffffff })
  .map((n) => `#${n.toString(16).padStart(6, '0')}`);

const pathSegmentArb = fc.oneof(
  fc.constantFrom(
    ...EDGE_KEYS,
    'color',
    'colors',
    'spacing',
    'font',
    'primary',
    'sm',
  ),
  fc
    .string({ minLength: 1, maxLength: 8 })
    .filter((key) => !key.includes('\u0000')),
);

function assignKey(
  target: Record<string, unknown>,
  key: string,
  value: unknown,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function nestToken(
  path: string[],
  leaf: Record<string, unknown>,
): Record<string, unknown> {
  return path.reduceRight<Record<string, unknown>>((child, segment) => {
    const group: Record<string, unknown> = {};
    assignKey(group, segment, child);
    return group;
  }, leaf);
}

function mergeTrees(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...left };
  for (const key of Object.keys(right)) {
    const existing = out[key];
    const incoming = right[key];
    if (
      existing !== null &&
      incoming !== null &&
      typeof existing === 'object' &&
      typeof incoming === 'object' &&
      !Array.isArray(existing) &&
      !Array.isArray(incoming) &&
      !('$value' in (existing as object)) &&
      !('$value' in (incoming as object)) &&
      !('value' in (existing as object)) &&
      !('value' in (incoming as object))
    ) {
      assignKey(
        out,
        key,
        mergeTrees(
          existing as Record<string, unknown>,
          incoming as Record<string, unknown>,
        ),
      );
    } else {
      assignKey(out, key, incoming);
    }
  }
  return out;
}

const dtcgFileArb = fc
  .uniqueArray(
    fc.record({
      path: fc.array(pathSegmentArb, { minLength: 1, maxLength: 3 }),
      value: fc.oneof(
        hexArb,
        fc.integer({ min: 0, max: 64 }).map((n) => `${n}px`),
      ),
      type: fc.constantFrom('color', 'dimension'),
    }),
    { selector: (token) => token.path.join('\0'), maxLength: 6, minLength: 1 },
  )
  .map((tokens) =>
    tokens.reduce<Record<string, unknown>>((tree, token) => {
      const leaf: Record<string, unknown> = {
        $value: token.value,
        $type: token.type,
      };
      return mergeTrees(tree, nestToken(token.path, leaf));
    }, {}),
  );

const tokensStudioFileArb = fc
  .uniqueArray(
    fc.record({
      path: fc.array(pathSegmentArb, { minLength: 1, maxLength: 3 }),
      value: fc.oneof(hexArb, fc.integer({ min: 0, max: 64 }).map(String)),
      type: fc.constantFrom('color', 'spacing'),
    }),
    { selector: (token) => token.path.join('\0'), maxLength: 6, minLength: 1 },
  )
  .map((tokens) =>
    tokens.reduce<Record<string, unknown>>((tree, token) => {
      const leaf: Record<string, unknown> = {
        value: token.value,
        type: token.type,
      };
      return mergeTrees(tree, nestToken(token.path, leaf));
    }, {}),
  );

const styleDictionaryFileArb = fc
  .uniqueArray(
    fc.record({
      path: fc.array(
        fc.oneof(
          fc.constantFrom('color', 'spacing', 'font', 'size'),
          pathSegmentArb,
        ),
        { minLength: 1, maxLength: 3 },
      ),
      value: fc.oneof(
        hexArb,
        fc.integer({ min: 0, max: 64 }).map((n) => `${n}px`),
      ),
    }),
    { selector: (token) => token.path.join('\0'), maxLength: 6, minLength: 1 },
  )
  .map((tokens) =>
    tokens.reduce<Record<string, unknown>>((tree, token) => {
      const leaf: Record<string, unknown> = { value: token.value };
      return mergeTrees(tree, nestToken(token.path, leaf));
    }, {}),
  );

const edgeCaseObjectArb = fc
  .record({
    key: fc.constantFrom(...EDGE_KEYS),
    value: fc.oneof(
      hexArb,
      fc.constant(null),
      fc.integer(),
      fc.boolean(),
      fc.string(),
    ),
    type: fc.constantFrom('color', 'dimension', 'spacing'),
    format: fc.constantFrom('dtcg', 'tokens-studio', 'style-dictionary'),
  })
  .map(({ key, value, type, format }) => {
    const leaf: Record<string, unknown> = {};
    if (format === 'dtcg') {
      assignKey(leaf, '$value', value);
      assignKey(leaf, '$type', type);
    } else if (format === 'tokens-studio') {
      assignKey(leaf, 'value', value);
      assignKey(leaf, 'type', type);
    } else {
      assignKey(leaf, 'value', value);
    }
    const tree: Record<string, unknown> = {};
    assignKey(tree, key, leaf);
    return tree;
  });

function assertDesignTokenInvariants(token: DesignToken): void {
  expect(typeof token.id).toBe('string');
  expect(token.id.length).toBeGreaterThan(0);
  expect(typeof token.name).toBe('string');
  expect(CATEGORIES.has(token.category)).toBe(true);
  expect(token.source).toEqual({ type: 'json', path: 'imported' });
  expect(Array.isArray(token.aliases)).toBe(true);
  expect(Array.isArray(token.usedBy)).toBe(true);
  expect(token.metadata).toEqual(expect.any(Object));
  expect(token.scannedAt).toBeInstanceOf(Date);
  expect(Number.isNaN(token.scannedAt.getTime())).toBe(false);

  if (token.value.type === 'color') {
    expect(typeof token.value.hex).toBe('string');
  } else if (token.value.type === 'spacing') {
    expect(Number.isFinite(token.value.value)).toBe(true);
    expect(SPACING_UNITS.has(token.value.unit)).toBe(true);
  } else {
    expect(token.value.type).toBe('raw');
    expect(typeof token.value.value).toBe('string');
  }
}

describe('detectFormat / parseTokenFile properties', () => {
  it('never throws on arbitrary valid JSON objects or trees', () => {
    fc.assert(
      fc.property(jsonObjectArb, (json) => {
        expect(() => detectFormat(json)).not.toThrow();
        expect(FORMATS).toContain(detectFormat(json));
        expect(() => parseTokenFile(JSON.stringify(json))).not.toThrow();
        for (const token of parseTokenFile(JSON.stringify(json))) {
          assertDesignTokenInvariants(token);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });

  it('does not throw on dimension tokens whose $value is null or non-numeric', () => {
    const cases = [
      '{"spacing":{"$type":"dimension","$value":null}}',
      '{"spacing":{"sm":{"$value":null,"$type":"dimension"}}}',
      '{"spacing":{"sm":{"value":null,"type":"spacing"}}}',
      '{"spacing":{"sm":{"value":null}}}',
      '{"spacing":{"sm":{"$value":{"value":"nope"},"$type":"dimension"}}}',
      '{"spacing":{"sm":{"$value":{"value":8,"unit":"foo"},"$type":"dimension"}}}',
    ];

    for (const content of cases) {
      expect(() => parseTokenFile(content)).not.toThrow();
      for (const token of parseTokenFile(content)) {
        assertDesignTokenInvariants(token);
      }
    }
  });

  it('preserves DesignToken invariants for generated DTCG, Tokens Studio, and Style Dictionary files', () => {
    fc.assert(
      fc.property(
        fc.oneof(dtcgFileArb, tokensStudioFileArb, styleDictionaryFileArb),
        (json) => {
          const tokens = parseTokenFile(JSON.stringify(json));
          expect(Array.isArray(tokens)).toBe(true);
          for (const token of tokens) {
            assertDesignTokenInvariants(token);
          }
        },
      ),
      { numRuns: NUM_RUNS },
    );
  });

  it('handles edge-case keys safely without throwing or dropping token shape', () => {
    fc.assert(
      fc.property(edgeCaseObjectArb, jsonObjectArb, (edgeJson, extra) => {
        const merged = mergeTrees(extra, edgeJson);
        expect(() => detectFormat(merged)).not.toThrow();
        const tokens = parseTokenFile(JSON.stringify(merged));
        for (const token of tokens) {
          assertDesignTokenInvariants(token);
        }
      }),
      { numRuns: NUM_RUNS },
    );
  });
});
