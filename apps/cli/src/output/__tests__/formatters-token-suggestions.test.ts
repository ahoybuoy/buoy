import { describe, it, expect } from 'vitest';
import { formatAgent, formatDriftList, formatDriftTree } from '../formatters.js';
import type { DriftSignal } from '@buoy-design/core';

function makeDrift(overrides: Partial<DriftSignal> & { location?: string } = {}): DriftSignal {
  const { location = 'src/Button.tsx:15', ...rest } = overrides;
  return {
    id: `test-${Math.random().toString(36).slice(2)}`,
    type: 'hardcoded-value',
    severity: 'warning',
    message: 'Hardcoded color #3b82f6 found',
    source: {
      entityType: 'component',
      entityId: 'comp-Button',
      entityName: 'Button',
      location,
    },
    details: {},
    detectedAt: new Date(),
    ...rest,
  };
}

describe('formatDriftTree token suggestions', () => {
  it('should show actual token name when tokenSuggestions exists', () => {
    const drifts: DriftSignal[] = [
      makeDrift({
        details: {
          tokenSuggestions: ['#3b82f6 → --color-primary (92% match)'],
        },
      }),
    ];

    const output = formatDriftTree(drifts);
    expect(output).toContain('--color-primary');
    expect(output).toContain('92%');
    expect(output).not.toContain('use var(--color-*)');
  });

  it('should fall back to generic text when no tokenSuggestions', () => {
    const drifts: DriftSignal[] = [
      makeDrift({ details: {} }),
    ];

    const output = formatDriftTree(drifts);
    expect(output).toContain('use var(--color-*)');
  });
});

describe('formatDriftTree prioritization', () => {
  it('should show file with most issues first within a category', () => {
    const drifts = [
      makeDrift({ location: 'src/Card.tsx:5', message: 'Hardcoded color #aaa found' }),
      makeDrift({ location: 'src/Button.tsx:10', message: 'Hardcoded color #aaa found' }),
      makeDrift({ location: 'src/Button.tsx:20', message: 'Hardcoded color #aaa found' }),
      makeDrift({ location: 'src/Button.tsx:30', message: 'Hardcoded color #aaa found' }),
    ];
    const output = formatDriftTree(drifts);
    const buttonIdx = output.indexOf('Button.tsx');
    const cardIdx = output.indexOf('Card.tsx');
    expect(buttonIdx).toBeLessThan(cardIdx);
  });
});

describe('formatAgent vocabulary kind', () => {
  it('does not treat SpacingCard as a spacing signal when the clause is a color', () => {
    const output = formatAgent([
      makeDrift({
        message: 'Component "SpacingCard" has 1 hardcoded color: #fff',
        details: { tokenSuggestions: ['#fff → --color-surface'] },
      }),
    ]);
    expect(output).toContain('Harmonize this color to the token');
    expect(output).not.toContain('Harmonize this spacing to the scale');
  });

  it('does not treat colorPicker as a color signal when the clause is a size', () => {
    const output = formatAgent([
      makeDrift({
        message: 'Component "colorPicker" has 1 hardcoded size value: 17px',
        details: { tokenSuggestions: ['17px → spacing.4'] },
      }),
    ]);
    expect(output).toContain('Harmonize this spacing to the scale');
    expect(output).not.toContain('Harmonize this color to the token');
  });
});

// CodeRabbit on #46: with no token suggestions, the generic advice read the
// whole message, so a component's name could pick colour or spacing advice.
describe('generic advice without token suggestions ignores component names', () => {
  const sizeOnColorPicker = () => makeDrift({ message: 'Component "colorPicker" has 1 hardcoded size value: 17px', details: {} });
  const colorOnSpacingCard = () => makeDrift({ message: 'Component "SpacingCard" has 1 hardcoded color: #fff', details: {} });

  it('formatAgent gives size advice for a size value on colorPicker', () => {
    const output = formatAgent([sizeOnColorPicker()]);
    expect(output).toContain('Harmonize this size to the scale');
    expect(output).not.toContain('Harmonize this color');
  });

  it('formatAgent gives colour advice for a colour on SpacingCard', () => {
    const output = formatAgent([colorOnSpacingCard()]);
    expect(output).toContain('Harmonize this color to a token in the system (e.g. #fff');
    expect(output).not.toContain('Harmonize this spacing');
  });

  it('formatDriftList gives size advice for a size value on colorPicker', () => {
    const output = formatDriftList([sizeOnColorPicker()]);
    expect(output).toContain('Harmonize hardcoded sizes to the spacing or type scale');
    expect(output).not.toContain('Harmonize hardcoded colors');
  });

  it('formatDriftList still gives colour advice for an ordinary colour', () => {
    const output = formatDriftList([colorOnSpacingCard()]);
    expect(output).toContain('Harmonize hardcoded colors to tokens in the system');
  });
});
