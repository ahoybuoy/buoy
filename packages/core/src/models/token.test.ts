// packages/core/src/models/token.test.ts
import { describe, it, expect } from 'vitest';
import {
  isDesignValueLiteral,
  canonicalColor,
  createTokenId,
  fixedValueTokens,
  normalizeTokenName,
  tokensMatch,
  type DesignToken,
  type TokenSource,
  type ColorValue,
  type SpacingValue,
  type TypographyValue,
  type ShadowValue,
  type BorderValue,
  type RawValue,
} from './token.js';

describe('token model helpers', () => {
  describe('createTokenId', () => {
    it('creates id for CSS token', () => {
      const source: TokenSource = { type: 'css', path: 'variables.css' };
      const id = createTokenId(source, '--primary-color');
      expect(id).toBe('css:variables.css:--primary-color');
    });

    it('creates id for JSON token', () => {
      const source: TokenSource = { type: 'json', path: 'tokens.json', key: 'colors' };
      const id = createTokenId(source, 'primary');
      expect(id).toBe('json:tokens.json:primary');
    });

    it('creates id for SCSS token', () => {
      const source: TokenSource = { type: 'scss', path: '_variables.scss', variableName: '$primary' };
      const id = createTokenId(source, '$primary');
      expect(id).toBe('scss:_variables.scss:$primary');
    });

    it('creates id for Figma token with variableId', () => {
      const source: TokenSource = { type: 'figma', fileKey: 'abc123', variableId: 'var-456' };
      const id = createTokenId(source, 'Primary/500');
      expect(id).toBe('figma:abc123:var-456');
    });

    it('creates id for Figma token without variableId (uses name)', () => {
      const source: TokenSource = { type: 'figma', fileKey: 'abc123' };
      const id = createTokenId(source, 'Primary/500');
      expect(id).toBe('figma:abc123:Primary/500');
    });
  });

  describe('normalizeTokenName', () => {
    it('lowercases names', () => {
      expect(normalizeTokenName('PrimaryColor')).toBe('primarycolor');
    });

    it('removes hyphens', () => {
      expect(normalizeTokenName('--primary-color')).toBe('primarycolor');
    });

    it('removes underscores', () => {
      expect(normalizeTokenName('primary_color')).toBe('primarycolor');
    });

    it('removes spaces', () => {
      expect(normalizeTokenName('primary color')).toBe('primarycolor');
    });

    it('removes dots', () => {
      expect(normalizeTokenName('color.primary.500')).toBe('colorprimary500');
    });

    it('normalizes complex names consistently', () => {
      // These should all normalize to the same value
      expect(normalizeTokenName('--spacing-lg')).toBe('spacinglg');
      expect(normalizeTokenName('spacing_lg')).toBe('spacinglg');
      expect(normalizeTokenName('spacing.lg')).toBe('spacinglg');
      expect(normalizeTokenName('SPACING-LG')).toBe('spacinglg');
    });
  });

  describe('tokensMatch', () => {
    describe('color tokens', () => {
      it('matches identical colors', () => {
        const a: ColorValue = { type: 'color', hex: '#ffffff' };
        const b: ColorValue = { type: 'color', hex: '#ffffff' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('matches equivalent hex colors (case insensitive)', () => {
        const a: ColorValue = { type: 'color', hex: '#FFFFFF' };
        const b: ColorValue = { type: 'color', hex: '#ffffff' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different colors', () => {
        const a: ColorValue = { type: 'color', hex: '#ffffff' };
        const b: ColorValue = { type: 'color', hex: '#000000' };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('spacing tokens', () => {
      it('matches identical spacing', () => {
        const a: SpacingValue = { type: 'spacing', value: 16, unit: 'px' };
        const b: SpacingValue = { type: 'spacing', value: 16, unit: 'px' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different spacing values', () => {
        const a: SpacingValue = { type: 'spacing', value: 16, unit: 'px' };
        const b: SpacingValue = { type: 'spacing', value: 24, unit: 'px' };
        expect(tokensMatch(a, b)).toBe(false);
      });

      it('detects different spacing units', () => {
        const a: SpacingValue = { type: 'spacing', value: 16, unit: 'px' };
        const b: SpacingValue = { type: 'spacing', value: 16, unit: 'rem' };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('typography tokens', () => {
      it('matches identical typography', () => {
        const a: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 400 };
        const b: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 400 };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different font family', () => {
        const a: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 400 };
        const b: TypographyValue = { type: 'typography', fontFamily: 'Roboto', fontSize: 16, fontWeight: 400 };
        expect(tokensMatch(a, b)).toBe(false);
      });

      it('detects different font size', () => {
        const a: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 400 };
        const b: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 18, fontWeight: 400 };
        expect(tokensMatch(a, b)).toBe(false);
      });

      it('detects different font weight', () => {
        const a: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 400 };
        const b: TypographyValue = { type: 'typography', fontFamily: 'Inter', fontSize: 16, fontWeight: 700 };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('shadow tokens', () => {
      it('matches identical shadows', () => {
        const a: ShadowValue = { type: 'shadow', x: 0, y: 4, blur: 8, spread: 0, color: '#000000' };
        const b: ShadowValue = { type: 'shadow', x: 0, y: 4, blur: 8, spread: 0, color: '#000000' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('matches shadows with case-insensitive colors', () => {
        const a: ShadowValue = { type: 'shadow', x: 0, y: 4, blur: 8, spread: 0, color: '#AABBCC' };
        const b: ShadowValue = { type: 'shadow', x: 0, y: 4, blur: 8, spread: 0, color: '#aabbcc' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different shadow properties', () => {
        const a: ShadowValue = { type: 'shadow', x: 0, y: 4, blur: 8, spread: 0, color: '#000000' };
        const b: ShadowValue = { type: 'shadow', x: 0, y: 8, blur: 8, spread: 0, color: '#000000' };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('border tokens', () => {
      it('matches identical borders', () => {
        const a: BorderValue = { type: 'border', width: 1, style: 'solid', color: '#000000' };
        const b: BorderValue = { type: 'border', width: 1, style: 'solid', color: '#000000' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('matches borders with case-insensitive colors', () => {
        const a: BorderValue = { type: 'border', width: 1, style: 'solid', color: '#AABBCC' };
        const b: BorderValue = { type: 'border', width: 1, style: 'solid', color: '#aabbcc' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different border style', () => {
        const a: BorderValue = { type: 'border', width: 1, style: 'solid', color: '#000000' };
        const b: BorderValue = { type: 'border', width: 1, style: 'dashed', color: '#000000' };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('raw tokens', () => {
      it('matches identical raw values', () => {
        const a: RawValue = { type: 'raw', value: '10px 20px' };
        const b: RawValue = { type: 'raw', value: '10px 20px' };
        expect(tokensMatch(a, b)).toBe(true);
      });

      it('detects different raw values', () => {
        const a: RawValue = { type: 'raw', value: '10px 20px' };
        const b: RawValue = { type: 'raw', value: '10px 30px' };
        expect(tokensMatch(a, b)).toBe(false);
      });
    });

    describe('cross-type matching', () => {
      it('returns false for different token types', () => {
        const color: ColorValue = { type: 'color', hex: '#ffffff' };
        const spacing: SpacingValue = { type: 'spacing', value: 16, unit: 'px' };
        expect(tokensMatch(color, spacing)).toBe(false);
      });
    });
  });
});

describe('isDesignValueLiteral', () => {
  it('reads colours, lengths, numbers, shorthands, gradients, easings and font stacks as values', () => {
    for (const literal of [
      '#ff4f00', '#FFF', '#0000001a', 'rgb(255, 79, 0)', 'rgba(0,0,0,.1)', 'oklch(70% 0.2 40)', 'color-mix(in srgb, red 50%, white)',
      '4px', '1.5rem', '-2px', '.5em', '100%', '100dvh', '200ms', '0.2s', '45deg', '1fr', '0', '400', '1.25',
      '0 1px 2px rgba(0, 0, 0, 0.1)', 'inset 0 0 0 1px #e5e5e5', '0 1px 2px #0001, 0 4px 8px #0002', '1px solid #ccc',
      'linear-gradient(90deg, #fff, #000)', 'cubic-bezier(0.4, 0, 0.2, 1)', 'calc(100% - 4px)', 'var(--space-2)',
      'Inter, sans-serif', 'system-ui', 'ui-monospace, SFMono-Regular, monospace',
    ]) expect(isDesignValueLiteral(literal), literal).toBe(true);
  });

  it('reads container-query and small/large viewport lengths as values', () => {
    // CodeRabbit on #49: type GapSize = '10cqw' | '20cqw' became name-only.
    for (const literal of ['10cqw', '20cqh', '1cqi', '2cqb', '5cqmin', '50cqmax', '10svmin', '100lvmax']) {
      expect(isDesignValueLiteral(literal), literal).toBe(true);
    }
    expect(isDesignValueLiteral('cqw')).toBe(false);
  });

  it('reads words as names for a choice, not values', () => {
    for (const literal of [
      'open', 'closed', 'primary', 'danger', 'sm', 'md', '2xl', 'ghost', 'outline', 'auto', 'inherit', 'red', 'solid',
      'dark', 'light', 'Inter', 'error-text', '', ' ', 'submit', '1x', 'translate(1px)',
    ]) expect(isDesignValueLiteral(literal), literal).toBe(false);
  });

  it('reads a colour keyword inside a shorthand as part of the value', () => {
    // CodeRabbit on #49: '1px solid red' became a name-only member.
    for (const literal of ['1px solid red', '2px dashed RebeccaPurple', '0 1px 2px black', '0 0 0 1px transparent', '1px solid currentColor']) {
      expect(isDesignValueLiteral(literal), literal).toBe(true);
    }
    // Words alone, or with only shorthand words, are still names.
    for (const literal of ['red', 'solid red', 'red blue', 'primary 1px']) {
      expect(isDesignValueLiteral(literal), literal).toBe(false);
    }
  });
});

describe('fixedValueTokens (CodeRabbit on #51)', () => {
  const colour = (name: string, hex: string, alternates: string[] = []): DesignToken => ({
    id: `css:tokens.css:${name}:${hex}`, name, category: 'color',
    value: { type: 'color', hex },
    source: { type: 'css', path: 'tokens.css' },
    aliases: [], usedBy: [],
    metadata: alternates.length ? { alternateValues: alternates.map((h) => ({ type: 'color', hex: h })) } : {},
    scannedAt: new Date(),
  });

  it('treats one colour spelled two ways as one fixed value', () => {
    // --color-text: #ffffff, then --color-text: #fff: the same white, not a theme.
    expect(fixedValueTokens([colour('--color-text', '#ffffff', ['#fff'])])).toHaveLength(1);
    expect(fixedValueTokens([colour('--color-text', '#FFF'), colour('--color-text', '#ffffffff')])).toHaveLength(2);
  });

  it('still drops a token whose colour or alpha really changes', () => {
    expect(fixedValueTokens([colour('--color-text', '#ffffff', ['#000'])])).toEqual([]);
    expect(fixedValueTokens([colour('--color-text', '#ffffff', ['#ffffff80'])])).toEqual([]);
  });

  it('keeps the digits of a colour function apart', () => {
    // CodeRabbit on #52: every space was stripped, so rgb(1 23 4) and
    // rgb(12 3 4) were one key, and a real theme change read as one value.
    expect(fixedValueTokens([colour('--color-text', 'rgb(1 23 4)', ['rgb(12 3 4)'])])).toEqual([]);
    expect(fixedValueTokens([colour('--color-text', 'rgba(0, 0, 0, .5)', ['rgba( 0,0,0, .5 )'])])).toHaveLength(1);
  });
});

describe('canonicalColor', () => {
  it('spells a colour one way and keeps different colours apart', () => {
    expect(canonicalColor('#FFF')).toBe('#ffffff');
    expect(canonicalColor('#ffff')).toBe('#ffffff');
    expect(canonicalColor('#ffffffff')).toBe('#ffffff');
    expect(canonicalColor('#ffffff80')).toBe('#ffffff80');
    expect(canonicalColor(' RGBA( 0, 0, 0, .5 ) ')).toBe('rgba(0,0,0,.5)');
    expect(canonicalColor('rgb(1 23 4)')).toBe('rgb(1 23 4)');
    expect(canonicalColor('rgb(12 3 4)')).toBe('rgb(12 3 4)');
    expect(canonicalColor('hsl(210  40%   50% / .5)')).toBe('hsl(210 40% 50%/.5)');
  });
});
