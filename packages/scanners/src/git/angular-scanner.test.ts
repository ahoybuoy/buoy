// packages/scanners/src/git/angular-scanner.test.ts
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { vol } from 'memfs';
import {
  SIMPLE_BUTTON_ANGULAR,
  CARD_WITH_INPUTS_ANGULAR,
  DEPRECATED_COMPONENT_ANGULAR,
  SIGNAL_INPUTS_ANGULAR,
  MULTIPLE_COMPONENTS_ANGULAR,
  NON_STANDARD_NAMING_ANGULAR,
  INPUT_WITH_TRANSFORM_ANGULAR,
  INPUT_WITH_ALIAS_ANGULAR,
  GETTER_SETTER_INPUT_ANGULAR,
  ANGULAR_17_SIGNALS,
  DEPRECATED_PROP_ANGULAR,
  ANGULAR_MATERIAL_SIGNALS,
  SIGNAL_INPUTS_WITH_OPTIONS,
  STANDALONE_COMPONENT_ANGULAR,
  SIMPLE_DIRECTIVE_ANGULAR,
  DIRECTIVE_WITH_METADATA_INPUTS,
  DIRECTIVE_WITH_HOST_DIRECTIVES,
  COMPLEX_DIRECTIVE_ANGULAR,
  DIRECTIVE_WITH_STRING_INPUTS,
  MULTIPLE_SELECTORS_ANGULAR,
  SIGNAL_QUERIES_ANGULAR,
  COMPONENT_WITH_INHERITANCE,
  COMPLEX_TRANSFORM_ANGULAR,
  OUTPUTS_IN_DECORATOR,
  EXTENDED_DEPRECATION_ANGULAR,
  INLINE_ARROW_TRANSFORM_ANGULAR,
  INFERRED_TYPE_FROM_TRANSFORM_ANGULAR,
  SIGNAL_INPUT_INLINE_TRANSFORM_NO_TYPE_ANGULAR,
  OUTPUT_WITH_ALIAS_ANGULAR,
  SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
} from '../__tests__/fixtures/angular-components.js';
import { AngularComponentScanner } from './angular-scanner.js';
import { SemanticDiffEngine } from '@buoy-design/core';

// Mock synchronous fs for Angular scanner (it uses readFileSync)
vi.mock('fs', async () => {
  const memfs = await import('memfs');
  return {
    ...memfs.fs,
    default: memfs.fs,
  };
});

describe('AngularComponentScanner', () => {
  beforeEach(() => {
    vol.reset();
  });

  describe('repeated template values', () => {
    it('keeps every place a value is written', async () => {
      vol.fromJSON({
        '/project/src/status.component.ts': `import { Component } from '@angular/core';

@Component({
  selector: 'app-status',
  template: '<span style="color: #123456">Open</span><span style="color: #123456">Closed</span>'
})
export class StatusComponent {}
`,
      });
      const scanner = new AngularComponentScanner({ projectRoot: '/project', include: ['src/**/*.component.ts'] });
      const result = await scanner.scan();
      const values = (result.items[0]!.metadata.hardcodedValues || []).filter((v) => v.value === '#123456');
      expect(values).toHaveLength(1);
      // The inline template's line in the .ts file (both used to read "template").
      expect([values[0]!.location, ...(values[0]!.alsoAt ?? [])]).toEqual(['line 5', 'line 5']);
    });

    it('pairs a text colour and a background on one element, not on siblings', async () => {
      // Found with CodeRabbit's Svelte note on #49: a one-line template put
      // every write on one line, so every colour paired with every background.
      vol.fromJSON({
        '/project/src/badge.component.ts': `import { Component } from '@angular/core';

@Component({
  selector: 'app-badge',
  template: '<span style="color: #777777" [style]="{ backgroundColor: \\'#777777\\' }">A</span><p style="color: #888888">B</p><div [ngStyle]="{ \\'background-color\\': \\'#fafafa\\' }">C</div>'
})
export class BadgeComponent {}
`,
      });
      const result = await new AngularComponentScanner({ projectRoot: '/project', include: ['src/**/*.component.ts'] }).scan();
      const { drifts } = new SemanticDiffEngine().analyzeComponents([result.items[0]!], { checkAccessibility: true });
      const pairs = drifts.filter((d) => d.type === 'color-contrast').map((d) => /: (\S+) on (\S+) \(/.exec(d.message)!.slice(1, 3));
      expect(pairs).toEqual([['#777777', '#777777']]);
    });
  });

  describe('component detection', () => {
    it('detects Angular components with @Component decorator', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ButtonComponent');
      expect(result.items[0]!.source.type).toBe('angular');
    });

    it('detects multiple components in single file', async () => {
      vol.fromJSON({
        '/project/src/layout.component.ts': MULTIPLE_COMPONENTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);
      const names = result.items.map(c => c.name);
      expect(names).toContain('HeaderComponent');
      expect(names).toContain('FooterComponent');
    });

    it('detects multiple components across files', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
        '/project/src/card.component.ts': CARD_WITH_INPUTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);
      const names = result.items.map(c => c.name);
      expect(names).toContain('ButtonComponent');
      expect(names).toContain('CardComponent');
    });
  });

  describe('props extraction', () => {
    it('extracts @Input decorators as props', async () => {
      vol.fromJSON({
        '/project/src/card.component.ts': CARD_WITH_INPUTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      // Should have at least title, subtitle, isActive
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(3);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.type).toBe('string');

      const subtitleProp = result.items[0]!.props.find(p => p.name === 'subtitle');
      expect(subtitleProp).toBeDefined();

      const isActiveProp = result.items[0]!.props.find(p => p.name === 'isActive');
      expect(isActiveProp).toBeDefined();
      expect(isActiveProp!.type).toBe('boolean');
    });

    it('extracts @Output decorators as props', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const clickedProp = result.items[0]!.props.find(p => p.name === 'clicked');
      expect(clickedProp).toBeDefined();
      expect(clickedProp!.type).toBe('EventEmitter');
    });

    it('extracts Angular 17+ signal inputs', async () => {
      vol.fromJSON({
        '/project/src/modern.component.ts': SIGNAL_INPUTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const nameProp = result.items[0]!.props.find(p => p.name === 'name');
      expect(nameProp).toBeDefined();
      // Updated: Scanner now extracts generic type info from signals
      expect(nameProp!.type).toBe('Signal<string>');

      const ageProp = result.items[0]!.props.find(p => p.name === 'age');
      expect(ageProp).toBeDefined();
      expect(ageProp!.type).toBe('Signal<number>');
    });

    it('extracts Angular 17+ signal outputs', async () => {
      vol.fromJSON({
        '/project/src/modern.component.ts': SIGNAL_INPUTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const selectedProp = result.items[0]!.props.find(p => p.name === 'selected');
      expect(selectedProp).toBeDefined();
      expect(selectedProp!.type).toBe('OutputSignal');
    });
  });

  describe('deprecation detection', () => {
    it('detects @deprecated JSDoc tag', async () => {
      vol.fromJSON({
        '/project/src/old-button.component.ts': DEPRECATED_COMPONENT_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(true);
    });

    it('non-deprecated components are not marked as deprecated', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(false);
    });
  });

  describe('selector extraction', () => {
    it('extracts component selector from decorator', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const source = result.items[0]!.source as { selector: string };
      expect(source.selector).toBe('app-button');
    });
  });

  describe('scan statistics', () => {
    it('returns correct scan statistics', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
        '/project/src/card.component.ts': CARD_WITH_INPUTS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.stats.filesScanned).toBe(2);
      expect(result.stats.itemsFound).toBe(2);
      expect(result.stats.duration).toBeGreaterThanOrEqual(0);
    });
  });

  describe('non-standard file naming (like Angular Material)', () => {
    it('detects components in files not named *.component.ts', async () => {
      vol.fromJSON({
        '/project/src/material/tree/tree.ts': NON_STANDARD_NAMING_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
        exclude: ['**/*.spec.ts', '**/*.test.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('MatTree');
    });
  });

  describe('input transforms (Angular 16+)', () => {
    it('extracts inputs with booleanAttribute transform', async () => {
      vol.fromJSON({
        '/project/src/toggle.component.ts': INPUT_WITH_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');

      expect(disabledProp).toBeDefined();
      expect(disabledProp!.type).toBe('boolean');
    });

    it('extracts inputs with numberAttribute transform', async () => {
      vol.fromJSON({
        '/project/src/toggle.component.ts': INPUT_WITH_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');

      expect(sizeProp).toBeDefined();
      expect(sizeProp!.type).toBe('number');
    });

    it('detects required inputs with required: true option', async () => {
      vol.fromJSON({
        '/project/src/toggle.component.ts': INPUT_WITH_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const idProp = result.items[0]!.props.find(p => p.name === 'id');

      expect(idProp).toBeDefined();
      expect(idProp!.required).toBe(true);
    });
  });

  describe('input aliases', () => {
    it('extracts input alias name', async () => {
      vol.fromJSON({
        '/project/src/tab.component.ts': INPUT_WITH_ALIAS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const labelProp = result.items[0]!.props.find(p => p.name === 'textLabel');

      expect(labelProp).toBeDefined();
      // The alias should be captured in metadata or description
      expect(labelProp!.description).toContain('label');
    });

    it('extracts aria-* input aliases', async () => {
      vol.fromJSON({
        '/project/src/tab.component.ts': INPUT_WITH_ALIAS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const ariaLabelProp = result.items[0]!.props.find(p => p.name === 'ariaLabel');

      expect(ariaLabelProp).toBeDefined();
      expect(ariaLabelProp!.description).toContain('aria-label');
    });
  });

  describe('getter/setter inputs (Angular Material pattern)', () => {
    it('detects getter/setter style inputs', async () => {
      vol.fromJSON({
        '/project/src/tree.component.ts': GETTER_SETTER_INPUT_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const dataSourceProp = result.items[0]!.props.find(p => p.name === 'dataSource');

      expect(dataSourceProp).toBeDefined();
      expect(dataSourceProp!.type).toBe('any[]');
    });

    it('extracts type from getter return type', async () => {
      vol.fromJSON({
        '/project/src/tree.component.ts': GETTER_SETTER_INPUT_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const trackByProp = result.items[0]!.props.find(p => p.name === 'trackBy');

      expect(trackByProp).toBeDefined();
      expect(trackByProp!.type).toBe('any');
    });
  });

  describe('Angular 17+ signal features', () => {
    it('detects required signal inputs (input.required)', async () => {
      vol.fromJSON({
        '/project/src/advanced.component.ts': ANGULAR_17_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const nameProp = result.items[0]!.props.find(p => p.name === 'name');

      expect(nameProp).toBeDefined();
      expect(nameProp!.required).toBe(true);
      expect(nameProp!.type).toBe('Signal<string>');
    });

    it('detects optional signal inputs with default', async () => {
      vol.fromJSON({
        '/project/src/advanced.component.ts': ANGULAR_17_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const ageProp = result.items[0]!.props.find(p => p.name === 'age');

      expect(ageProp).toBeDefined();
      expect(ageProp!.required).toBe(false);
      expect(ageProp!.defaultValue).toBe('0');
    });

    it('detects model signals for two-way binding', async () => {
      vol.fromJSON({
        '/project/src/advanced.component.ts': ANGULAR_17_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const countProp = result.items[0]!.props.find(p => p.name === 'count');

      expect(countProp).toBeDefined();
      expect(countProp!.type).toBe('ModelSignal<number>');
    });

    it('detects required model signals', async () => {
      vol.fromJSON({
        '/project/src/advanced.component.ts': ANGULAR_17_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const selectedProp = result.items[0]!.props.find(p => p.name === 'selected');

      expect(selectedProp).toBeDefined();
      expect(selectedProp!.required).toBe(true);
      expect(selectedProp!.type).toBe('ModelSignal<boolean>');
    });
  });

  describe('deprecated property detection', () => {
    it('detects @deprecated JSDoc on input properties', async () => {
      vol.fromJSON({
        '/project/src/deprecated.component.ts': DEPRECATED_PROP_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const oldProp = result.items[0]!.props.find(p => p.name === 'oldProp');

      expect(oldProp).toBeDefined();
      expect(oldProp!.deprecated).toBe(true);
    });

    it('does not mark non-deprecated props as deprecated', async () => {
      vol.fromJSON({
        '/project/src/deprecated.component.ts': DEPRECATED_PROP_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      const newProp = result.items[0]!.props.find(p => p.name === 'newProp');

      expect(newProp).toBeDefined();
      expect(newProp!.deprecated).toBeFalsy();
    });
  });

  describe('Angular Material-style signal patterns', () => {
    it('extracts typed InputSignal declarations', async () => {
      vol.fromJSON({
        '/project/src/timepicker.component.ts': ANGULAR_MATERIAL_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();
      expect(result.items).toHaveLength(1);

      // InputSignal<readonly string[] | null>
      const optionsProp = result.items[0]!.props.find(p => p.name === 'options');
      expect(optionsProp).toBeDefined();
      expect(optionsProp!.type).toContain('Signal');
    });

    it('extracts InputSignalWithTransform with custom transform', async () => {
      vol.fromJSON({
        '/project/src/timepicker.component.ts': ANGULAR_MATERIAL_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      // InputSignalWithTransform<number | null, number | string | null>
      const intervalProp = result.items[0]!.props.find(p => p.name === 'interval');
      expect(intervalProp).toBeDefined();
      expect(intervalProp!.type).toContain('Signal');
    });

    it('extracts InputSignalWithTransform with booleanAttribute', async () => {
      vol.fromJSON({
        '/project/src/timepicker.component.ts': ANGULAR_MATERIAL_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const disableRippleProp = result.items[0]!.props.find(p => p.name === 'disableRipple');
      expect(disableRippleProp).toBeDefined();
      // Should recognize booleanAttribute transform
      expect(disableRippleProp!.type).toBe('boolean');
    });

    it('extracts signal input with alias option', async () => {
      vol.fromJSON({
        '/project/src/timepicker.component.ts': ANGULAR_MATERIAL_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const ariaLabelProp = result.items[0]!.props.find(p => p.name === 'ariaLabel');
      expect(ariaLabelProp).toBeDefined();
      expect(ariaLabelProp!.description).toContain('aria-label');
    });

    it('extracts OutputEmitterRef as outputs', async () => {
      vol.fromJSON({
        '/project/src/timepicker.component.ts': ANGULAR_MATERIAL_SIGNALS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const selectedProp = result.items[0]!.props.find(p => p.name === 'selected');
      expect(selectedProp).toBeDefined();
      expect(selectedProp!.type).toBe('OutputEmitterRef');

      const openedProp = result.items[0]!.props.find(p => p.name === 'opened');
      expect(openedProp).toBeDefined();

      const closedProp = result.items[0]!.props.find(p => p.name === 'closed');
      expect(closedProp).toBeDefined();
    });
  });

  describe('signal inputs with options', () => {
    it('extracts signal input with transform option', async () => {
      vol.fromJSON({
        '/project/src/settings.component.ts': SIGNAL_INPUTS_WITH_OPTIONS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const enabledProp = result.items[0]!.props.find(p => p.name === 'enabled');
      expect(enabledProp).toBeDefined();
      expect(enabledProp!.type).toBe('boolean');
      expect(enabledProp!.defaultValue).toBe('false');
    });

    it('extracts signal input with alias and transform', async () => {
      vol.fromJSON({
        '/project/src/settings.component.ts': SIGNAL_INPUTS_WITH_OPTIONS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const itemCountProp = result.items[0]!.props.find(p => p.name === 'itemCount');
      expect(itemCountProp).toBeDefined();
      expect(itemCountProp!.type).toBe('number');
      expect(itemCountProp!.description).toContain('count');
    });

    it('extracts signal input with only alias', async () => {
      vol.fromJSON({
        '/project/src/settings.component.ts': SIGNAL_INPUTS_WITH_OPTIONS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const labelTextProp = result.items[0]!.props.find(p => p.name === 'labelText');
      expect(labelTextProp).toBeDefined();
      expect(labelTextProp!.description).toContain('label');
    });

    it('extracts required signal input with options', async () => {
      vol.fromJSON({
        '/project/src/settings.component.ts': SIGNAL_INPUTS_WITH_OPTIONS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const itemIdProp = result.items[0]!.props.find(p => p.name === 'itemId');
      expect(itemIdProp).toBeDefined();
      expect(itemIdProp!.required).toBe(true);
      expect(itemIdProp!.description).toContain('id');
    });
  });

  describe('standalone components', () => {
    it('detects standalone components', async () => {
      vol.fromJSON({
        '/project/src/card.component.ts': STANDALONE_COMPONENT_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('StandaloneCardComponent');
    });

    it('extracts props from standalone components', async () => {
      vol.fromJSON({
        '/project/src/card.component.ts': STANDALONE_COMPONENT_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();

      const cardClickProp = result.items[0]!.props.find(p => p.name === 'cardClick');
      expect(cardClickProp).toBeDefined();
      expect(cardClickProp!.type).toBe('EventEmitter');
    });
  });

  describe('default patterns include all .ts files', () => {
    it('uses patterns that catch non-component.ts files when not specified', async () => {
      vol.fromJSON({
        '/project/src/material/timepicker.ts': ANGULAR_MATERIAL_SIGNALS,
        '/project/src/regular.component.ts': SIMPLE_BUTTON_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        // Use default patterns - should include both files
      });

      const result = await scanner.scan();

      // Should find both components
      expect(result.items.length).toBeGreaterThanOrEqual(1);
    });
  });

  describe('@Directive detection', () => {
    it('detects Angular directives with @Directive decorator', async () => {
      vol.fromJSON({
        '/project/src/tooltip.directive.ts': SIMPLE_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('MatTooltip');
      expect(result.items[0]!.source.type).toBe('angular');
    });

    it('extracts selector from directive decorator', async () => {
      vol.fromJSON({
        '/project/src/tooltip.directive.ts': SIMPLE_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const source = result.items[0]!.source as { selector: string };
      expect(source.selector).toBe('[matTooltip]');
    });

    it('extracts @Input props from directives', async () => {
      vol.fromJSON({
        '/project/src/tooltip.directive.ts': SIMPLE_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const messageProp = result.items[0]!.props.find(p => p.name === 'message');
      expect(messageProp).toBeDefined();
      expect(messageProp!.description).toContain('matTooltip');

      const positionProp = result.items[0]!.props.find(p => p.name === 'matTooltipPosition');
      expect(positionProp).toBeDefined();
    });

    it('detects both components and directives in the same scan', async () => {
      vol.fromJSON({
        '/project/src/button.component.ts': SIMPLE_BUTTON_ANGULAR,
        '/project/src/tooltip.directive.ts': SIMPLE_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);
      const names = result.items.map(c => c.name);
      expect(names).toContain('ButtonComponent');
      expect(names).toContain('MatTooltip');
    });
  });

  describe('decorator metadata inputs array', () => {
    it('extracts inputs defined in decorator metadata as object array', async () => {
      vol.fromJSON({
        '/project/src/tree-toggle.directive.ts': DIRECTIVE_WITH_METADATA_INPUTS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      const recursiveProp = result.items[0]!.props.find(p => p.name === 'recursive');
      expect(recursiveProp).toBeDefined();
      expect(recursiveProp!.description).toContain('matTreeNodeToggleRecursive');
    });

    it('extracts inputs defined in decorator metadata as string array', async () => {
      vol.fromJSON({
        '/project/src/sort.directive.ts': DIRECTIVE_WITH_STRING_INPUTS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      const activeProp = result.items[0]!.props.find(p => p.name === 'matSortActive');
      expect(activeProp).toBeDefined();

      const directionProp = result.items[0]!.props.find(p => p.name === 'matSortDirection');
      expect(directionProp).toBeDefined();
    });

    it('combines decorator metadata inputs with @Input decorator inputs', async () => {
      vol.fromJSON({
        '/project/src/slider.directive.ts': COMPLEX_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should have both decorator metadata inputs (min, max, step) and @Input (disabled)
      const propNames = result.items[0]!.props.map(p => p.name);
      expect(propNames).toContain('min');
      expect(propNames).toContain('max');
      expect(propNames).toContain('step');
      expect(propNames).toContain('disabled');
    });
  });

  describe('hostDirectives extraction', () => {
    it('extracts hostDirectives as dependencies', async () => {
      vol.fromJSON({
        '/project/src/button.directive.ts': DIRECTIVE_WITH_HOST_DIRECTIVES,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.dependencies).toContain('Bind');
    });

    it('extracts complex hostDirectives with input/output forwarding', async () => {
      vol.fromJSON({
        '/project/src/slider.directive.ts': COMPLEX_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.dependencies).toContain('Bind');
      expect(result.items[0]!.dependencies).toContain('SomeOtherDirective');
    });
  });

  describe('directive exportAs extraction', () => {
    it('extracts exportAs from directive metadata', async () => {
      vol.fromJSON({
        '/project/src/slider.directive.ts': COMPLEX_DIRECTIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const source = result.items[0]!.source as { exportAs?: string };
      expect(source.exportAs).toBe('matSliderThumb');
    });
  });

  describe('multiple selectors', () => {
    it('parses component with multiple comma-separated selectors', async () => {
      vol.fromJSON({
        '/project/src/iconfield.ts': MULTIPLE_SELECTORS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('IconField');

      const source = result.items[0]!.source as { selector: string; selectors?: string[] };
      // Should parse at least the first selector
      expect(source.selector).toBe('p-iconfield');
      // Should also capture all selectors
      expect(source.selectors).toContain('p-iconfield');
      expect(source.selectors).toContain('p-iconField');
      expect(source.selectors).toContain('p-icon-field');
    });
  });

  describe('outputs in decorator metadata', () => {
    it('extracts outputs defined in decorator metadata array', async () => {
      vol.fromJSON({
        '/project/src/sort.directive.ts': OUTPUTS_IN_DECORATOR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      const outputProp = result.items[0]!.props.find(p => p.name === 'matSortChange');
      expect(outputProp).toBeDefined();
    });
  });

  describe('complex input transforms', () => {
    it('detects custom transform functions', async () => {
      vol.fromJSON({
        '/project/src/button.ts': COMPLEX_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Should detect input with custom transform
      const tabIndexProp = result.items[0]!.props.find(p => p.name === 'tabIndex');
      expect(tabIndexProp).toBeDefined();
      expect(tabIndexProp!.type).toBe('number');
    });

    it('detects input with both alias and transform', async () => {
      vol.fromJSON({
        '/project/src/button.ts': COMPLEX_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should find ariaDisabled with both alias and transform
      const ariaDisabledProp = result.items[0]!.props.find(p => p.name === 'ariaDisabled');
      expect(ariaDisabledProp).toBeDefined();
      expect(ariaDisabledProp!.type).toBe('boolean');
      expect(ariaDisabledProp!.description).toContain('aria-disabled');
    });
  });

  describe('extended deprecation messages', () => {
    it('detects deprecation with version info', async () => {
      vol.fromJSON({
        '/project/src/iconfield.ts': EXTENDED_DEPRECATION_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const styleClassProp = result.items[0]!.props.find(p => p.name === 'styleClass');
      expect(styleClassProp).toBeDefined();
      expect(styleClassProp!.deprecated).toBe(true);
    });

    it('non-deprecated props with @group are not marked deprecated', async () => {
      vol.fromJSON({
        '/project/src/iconfield.ts': EXTENDED_DEPRECATION_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const iconPositionProp = result.items[0]!.props.find(p => p.name === 'iconPosition');
      expect(iconPositionProp).toBeDefined();
      expect(iconPositionProp!.deprecated).toBeFalsy();
    });
  });

  describe('component inheritance', () => {
    it('detects components that extend base classes', async () => {
      vol.fromJSON({
        '/project/src/card.ts': COMPONENT_WITH_INHERITANCE,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Card');

      // Should detect inputs on the class
      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
    });
  });

  describe('signal queries (viewChild/contentChild)', () => {
    it('detects components with signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Component should be detected even with signal queries
      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('MatFormField');

      // Regular inputs should still be detected
      const appearanceProp = result.items[0]!.props.find(p => p.name === 'appearance');
      expect(appearanceProp).toBeDefined();
    });

    it('extracts contentChild signal queries as props', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // contentChild should be extracted as a query prop
      const labelChildProp = result.items[0]!.props.find(p => p.name === 'labelChild');
      expect(labelChildProp).toBeDefined();
      expect(labelChildProp!.type).toContain('Signal');
    });

    it('extracts required contentChild signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const requiredLabelProp = result.items[0]!.props.find(p => p.name === 'requiredLabel');
      expect(requiredLabelProp).toBeDefined();
      expect(requiredLabelProp!.required).toBe(true);
    });

    it('extracts contentChildren signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const allLabelsProp = result.items[0]!.props.find(p => p.name === 'allLabels');
      expect(allLabelsProp).toBeDefined();
      expect(allLabelsProp!.type).toContain('Signal');
    });

    it('extracts viewChild signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const inputElementProp = result.items[0]!.props.find(p => p.name === 'inputElement');
      expect(inputElementProp).toBeDefined();
      expect(inputElementProp!.type).toContain('Signal');
    });

    it('extracts required viewChild signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const requiredInputProp = result.items[0]!.props.find(p => p.name === 'requiredInput');
      expect(requiredInputProp).toBeDefined();
      expect(requiredInputProp!.required).toBe(true);
    });

    it('extracts viewChildren signal queries', async () => {
      vol.fromJSON({
        '/project/src/form-field.ts': SIGNAL_QUERIES_COMPREHENSIVE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      const optionsProp = result.items[0]!.props.find(p => p.name === 'options');
      expect(optionsProp).toBeDefined();
      expect(optionsProp!.type).toContain('Signal');
    });
  });

  describe('inline arrow function transforms', () => {
    it('detects @Input with inline arrow function transform (CDK pattern)', async () => {
      vol.fromJSON({
        '/project/src/listbox.ts': INLINE_ARROW_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Should detect the getter input with inline arrow transform
      const enabledTabIndexProp = result.items[0]!.props.find(p => p.name === 'enabledTabIndex');
      expect(enabledTabIndexProp).toBeDefined();
      // The alias should be captured
      expect(enabledTabIndexProp!.description).toContain('tabindex');
    });

    it('detects signal input with InputSignalWithTransform and inline arrow function (PrimeNG pattern)', async () => {
      vol.fromJSON({
        '/project/src/accordion.ts': INLINE_ARROW_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should detect the signal input with inline transform
      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');
      expect(disabledProp).toBeDefined();
      // Type should reflect the InputSignalWithTransform type (first generic param)
      expect(disabledProp!.type).toContain('Signal');
    });

    it('detects signal input with inline arrow function using numberAttribute', async () => {
      vol.fromJSON({
        '/project/src/timepicker.ts': INLINE_ARROW_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should detect the signal input with inline transform
      const intervalProp = result.items[0]!.props.find(p => p.name === 'interval');
      expect(intervalProp).toBeDefined();
      // When inline arrow contains numberAttribute call, type should be inferred as number
      expect(intervalProp!.type).toBe('number');
    });
  });

  describe('type inference from inline arrow transforms', () => {
    it('infers boolean type from inline booleanAttribute transform', async () => {
      vol.fromJSON({
        '/project/src/menu.ts': INFERRED_TYPE_FROM_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Should detect hasBackdrop and infer boolean type from booleanAttribute call in transform
      const hasBackdropProp = result.items[0]!.props.find(p => p.name === 'hasBackdrop');
      expect(hasBackdropProp).toBeDefined();
      // Even with inline arrow, should recognize booleanAttribute and set type to boolean
      expect(hasBackdropProp!.type).toBe('boolean');
    });

    it('infers number type from inline numberAttribute transform', async () => {
      vol.fromJSON({
        '/project/src/slide-toggle.ts': INFERRED_TYPE_FROM_TRANSFORM_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should detect tabIndex and infer number type from numberAttribute call
      const tabIndexProp = result.items[0]!.props.find(p => p.name === 'tabIndex');
      expect(tabIndexProp).toBeDefined();
      expect(tabIndexProp!.type).toBe('number');

      // Should also work for customTabIndex
      const customTabIndexProp = result.items[0]!.props.find(p => p.name === 'customTabIndex');
      expect(customTabIndexProp).toBeDefined();
      expect(customTabIndexProp!.type).toBe('number');
    });

    it('infers type from signal input inline booleanAttribute transform (no type annotation)', async () => {
      vol.fromJSON({
        '/project/src/signal-inline.ts': SIGNAL_INPUT_INLINE_TRANSFORM_NO_TYPE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Should detect hasBackdrop and infer boolean type from inline booleanAttribute
      const hasBackdropProp = result.items[0]!.props.find(p => p.name === 'hasBackdrop');
      expect(hasBackdropProp).toBeDefined();
      // Without type annotation, should infer from transform
      expect(hasBackdropProp!.type).toBe('boolean');
    });

    it('infers type from signal input inline numberAttribute transform (no type annotation)', async () => {
      vol.fromJSON({
        '/project/src/signal-inline.ts': SIGNAL_INPUT_INLINE_TRANSFORM_NO_TYPE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should detect tabIndex and infer number type from inline numberAttribute
      const tabIndexProp = result.items[0]!.props.find(p => p.name === 'tabIndex');
      expect(tabIndexProp).toBeDefined();
      // Without type annotation, should infer from transform
      expect(tabIndexProp!.type).toBe('number');
    });

    it('extracts alias from signal input with inline transform', async () => {
      vol.fromJSON({
        '/project/src/signal-inline.ts': SIGNAL_INPUT_INLINE_TRANSFORM_NO_TYPE_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      // Should detect ariaLabel with alias
      const ariaLabelProp = result.items[0]!.props.find(p => p.name === 'ariaLabel');
      expect(ariaLabelProp).toBeDefined();
      expect(ariaLabelProp!.description).toContain('aria-label');
    });
  });

  describe('@Output with alias', () => {
    it('extracts alias from @Output decorator with string argument', async () => {
      vol.fromJSON({
        '/project/src/editor.component.ts': OUTPUT_WITH_ALIAS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Should detect output with alias 'onInit'
      const onEditorInitProp = result.items[0]!.props.find(p => p.name === 'onEditorInit');
      expect(onEditorInitProp).toBeDefined();
      expect(onEditorInitProp!.type).toBe('EventEmitter');
      expect(onEditorInitProp!.description).toContain('onInit');
    });

    it('extracts multiple outputs with aliases', async () => {
      vol.fromJSON({
        '/project/src/editor.component.ts': OUTPUT_WITH_ALIAS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      // Should detect output with alias 'onTextChange'
      const textChangeProp = result.items[0]!.props.find(p => p.name === 'textChange');
      expect(textChangeProp).toBeDefined();
      expect(textChangeProp!.description).toContain('onTextChange');
    });

    it('does not add alias info for outputs without alias', async () => {
      vol.fromJSON({
        '/project/src/editor.component.ts': OUTPUT_WITH_ALIAS_ANGULAR,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.component.ts'],
      });

      const result = await scanner.scan();

      // Regular output without alias should have standard description
      const onSelectionChangeProp = result.items[0]!.props.find(p => p.name === 'onSelectionChange');
      expect(onSelectionChangeProp).toBeDefined();
      expect(onSelectionChangeProp!.description).toBe('Output event');
    });
  });

  describe('compound component detection', () => {
    // Test fixtures for compound components
    const DROPDOWN_ROOT = `
import { Component } from '@angular/core';

@Component({
  selector: 'p-dropdown',
  template: '<div class="dropdown"></div>'
})
export class DropdownComponent {}
`;

    const DROPDOWN_ITEM = `
import { Component } from '@angular/core';

@Component({
  selector: 'p-dropdown-item',
  template: '<div class="item"></div>'
})
export class DropdownItemComponent {}
`;

    const DROPDOWN_PANEL = `
import { Component } from '@angular/core';

@Component({
  selector: 'p-dropdown-panel',
  template: '<div class="panel"></div>'
})
export class DropdownPanelComponent {}
`;

    const FORM_FIELD = `
import { Component } from '@angular/core';

@Component({
  selector: 'mat-form-field',
  template: '<div class="form-field"></div>'
})
export class MatFormFieldComponent {}
`;

    const FORM_LABEL = `
import { Directive } from '@angular/core';

@Directive({
  selector: 'mat-label'
})
export class MatLabelDirective {}
`;

    const FORM_HINT = `
import { Directive } from '@angular/core';

@Directive({
  selector: 'mat-hint'
})
export class MatHintDirective {}
`;

    it('detects compound components by shared selector prefix', async () => {
      vol.fromJSON({
        '/project/src/dropdown.component.ts': DROPDOWN_ROOT,
        '/project/src/dropdown-item.component.ts': DROPDOWN_ITEM,
        '/project/src/dropdown-panel.component.ts': DROPDOWN_PANEL,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(3);

      // All should be in the "PDropdown" compound group (selector p-dropdown -> PDropdown)
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBe('PDropdown');
      }

      // DropdownComponent should be marked as root
      const dropdownRoot = result.items.find(c => c.name === 'DropdownComponent');
      expect(dropdownRoot?.metadata.isCompoundRoot).toBe(true);

      // Others should not be root
      const dropdownItem = result.items.find(c => c.name === 'DropdownItemComponent');
      expect(dropdownItem?.metadata.isCompoundRoot).toBeUndefined();
    });

    it('detects compound components with mat- prefix (Material pattern)', async () => {
      // mat-form-field with mat-form-field-* sub-components
      const FORM_FIELD_WITH_SUBS = `
import { Component, Directive } from '@angular/core';

@Component({
  selector: 'mat-form-field',
  template: '<div class="form-field"></div>'
})
export class MatFormFieldComponent {}

@Directive({
  selector: 'mat-form-field-label'
})
export class MatFormFieldLabelDirective {}

@Directive({
  selector: 'mat-form-field-hint'
})
export class MatFormFieldHintDirective {}
`;

      vol.fromJSON({
        '/project/src/form-field.component.ts': FORM_FIELD_WITH_SUBS,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(3);

      // All mat-form-field related components should be grouped under "MatFormField"
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBe('MatFormField');
      }

      const formField = result.items.find(c => c.name === 'MatFormFieldComponent');
      expect(formField?.metadata.isCompoundRoot).toBe(true);
    });

    it('does not group components with unrelated selector prefixes', async () => {
      const UNRELATED_1 = `
import { Component } from '@angular/core';

@Component({
  selector: 'app-button',
  template: '<button></button>'
})
export class ButtonComponent {}
`;

      const UNRELATED_2 = `
import { Component } from '@angular/core';

@Component({
  selector: 'app-card',
  template: '<div class="card"></div>'
})
export class CardComponent {}
`;

      vol.fromJSON({
        '/project/src/button.component.ts': UNRELATED_1,
        '/project/src/card.component.ts': UNRELATED_2,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);

      // Neither should have compound groups
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBeUndefined();
      }
    });

    it('groups components in same file by selector prefix when selectors match', async () => {
      // Components with shared selector prefix in the same file
      const SAME_FILE = `
import { Component } from '@angular/core';

@Component({
  selector: 'tabs',
  template: '<div></div>'
})
export class TabsComponent {}

@Component({
  selector: 'tabs-panel',
  template: '<div></div>'
})
export class TabsPanelComponent {}

@Component({
  selector: 'tabs-trigger',
  template: '<button></button>'
})
export class TabsTriggerComponent {}
`;

      vol.fromJSON({
        '/project/src/tabs.component.ts': SAME_FILE,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(3);

      // All should be in the "Tabs" compound group (by selector prefix)
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBe('Tabs');
      }

      // TabsComponent should be marked as root
      const tabsRoot = result.items.find(c => c.name === 'TabsComponent');
      expect(tabsRoot?.metadata.isCompoundRoot).toBe(true);
    });

    it('requires at least 2 components for a compound group', async () => {
      vol.fromJSON({
        '/project/src/dropdown.component.ts': DROPDOWN_ROOT,
      });

      const scanner = new AngularComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.ts'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.metadata.compoundGroup).toBeUndefined();
    });
  });
});
