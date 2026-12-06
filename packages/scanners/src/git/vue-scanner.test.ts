// packages/scanners/src/git/vue-scanner.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { vol } from 'memfs';
import {
  SIMPLE_BUTTON_VUE,
  CARD_WITH_PROPS_VUE,
  BADGE_WITH_STYLES_VUE,
  DEPRECATED_COMPONENT_VUE,
  OPTIONS_API_COMPONENT_VUE,
  COMPONENT_WITH_DEPENDENCIES_VUE,
  DEFINE_PROPS_VARIABLE_VUE,
  OPTIONS_API_EXTENDS_VUE,
  NESTED_TYPE_PROPS_VUE,
  WITH_DEFAULTS_PROPS_VUE,
  DESTRUCTURED_DEFINE_PROPS_VUE,
  ARRAY_PROPS_OPTIONS_API_VUE,
  PROP_TYPE_IMPORT_VUE,
  EXTERNAL_PROPS_IMPORT_VUE,
  STYLE_PROPS_VUE,
  COMPOUND_COMPONENT_VUE,
  GENERIC_COMPONENT_VUE,
  EMITS_VALIDATION_VUE,
  ELEMENT_PLUS_COMPONENT_VUE,
  ELEMENT_PLUS_PROPS_TS,
  PRIMEVUE_CHILD_VUE,
  PRIMEVUE_BASE_VUE,
  MULTIPLE_SCRIPT_BLOCKS_VUE,
  RUNTIME_PROPS_OBJECT_VUE,
  WITH_DEFAULTS_COMPLEX_VUE,
  TYPED_INTERFACE_PROPS_VUE,
  DEFINE_MODEL_VUE,
  DEFINE_MODEL_REQUIRED_VUE,
  DEFINE_MODEL_WITH_PROPS_VUE,
  OPTIONS_API_IMPORTED_PROPS_VUE,
  OPTIONS_API_IMPORTED_PROPS_TS,
  OPTIONS_API_DEFAULT_EXPORT_PROPS_VUE,
  DEFAULT_EXPORT_PROPS_TS,
  SCRIPT_SETUP_DEFAULT_EXPORT_PROPS_VUE,
  SCRIPT_SETUP_DEFAULT_EXPORT_PROPS_TS,
  PROP_NAMED_TYPE_VUE,
  MULTIPLE_SHORTHAND_PROPS_VUE,
} from '../__tests__/fixtures/vue-components.js';
import { VueComponentScanner } from './vue-scanner.js';
import { SemanticDiffEngine } from '@buoy-design/core';

/** The colour pairs the contrast check compares: [foreground, background]. */
function contrastPairs(component: Parameters<SemanticDiffEngine['analyzeComponents']>[0][number]): string[][] {
  const { drifts } = new SemanticDiffEngine().analyzeComponents([component], { checkAccessibility: true });
  return drifts
    .filter((d) => d.type === 'color-contrast')
    .map((d) => /: (\S+) on (\S+) \(/.exec(d.message)!.slice(1, 3))
    .sort((a, b) => a.join().localeCompare(b.join()));
}

describe('VueComponentScanner', () => {
  beforeEach(() => {
    vol.reset();
  });

  describe('repeated template values', () => {
    it('keeps every place a value is written', async () => {
      vol.fromJSON({
        '/project/src/Status.vue': `<template>
  <div>
    <span style="color: #123456">Open</span>
    <span style="color: #123456">Closed</span>
  </div>
</template>
<script setup lang="ts"></script>
`,
      });
      const scanner = new VueComponentScanner({ projectRoot: '/project', include: ['src/**/*.vue'] });
      const result = await scanner.scan();
      const values = (result.items[0]!.metadata.hardcodedValues || []).filter((v) => v.value === '#123456');
      expect(values).toHaveLength(1);
      // Each write's own line in the .vue file (both used to read "template").
      expect([values[0]!.location, ...(values[0]!.alsoAt ?? [])]).toEqual(['line 3', 'line 4']);
    });

    it("records the value's line, not its property's", async () => {
      // CodeRabbit on #49: a property on one line and its value on the next
      // read as the property's line.
      vol.fromJSON({
        '/project/src/Tone.vue': `<template>
  <span style="color:
    #123456" :style="{ backgroundColor:
      '#fafafa' }">Open</span>
</template>
<script setup lang="ts"></script>
`,
      });
      const result = await new VueComponentScanner({ projectRoot: '/project', include: ['src/**/*.vue'] }).scan();
      const at = Object.fromEntries((result.items[0]!.metadata.hardcodedValues || []).map((v) => [v.value, v.location]));
      expect(at).toMatchObject({ '#123456': 'line 3', '#fafafa': 'line 4' });
    });

    it('pairs a text colour and a background on one element, not on siblings', async () => {
      vol.fromJSON({
        '/project/src/Badge.vue': `<template>
  <div>
    <span style="color: #777777;
      background-color: #777777">A</span>
    <p style="color: #888888">B</p>
    <div style="background-color: #fafafa" :style="{ color: '#999999' }">C</div>
    <b style="color: #666666">D</b>
    <i style="color: #666666; background-color: #6a6a6a">E</i>
  </div>
</template>
<script setup lang="ts"></script>
`,
      });
      const result = await new VueComponentScanner({ projectRoot: '/project', include: ['src/**/*.vue'] }).scan();
      expect(contrastPairs(result.items[0]!)).toEqual([
        ['#666666', '#6a6a6a'],
        ['#777777', '#777777'],
        ['#999999', '#fafafa'],
      ]);
    });
  });

  describe('component detection', () => {
    it('detects Vue SFC components', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': SIMPLE_BUTTON_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Button');
      expect(result.items[0]!.source.type).toBe('vue');
    });

    it('detects lowercase named files and converts to PascalCase', async () => {
      vol.fromJSON({
        '/project/src/utils.vue': SIMPLE_BUTTON_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Utils');
    });

    it('detects multiple components', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': SIMPLE_BUTTON_VUE,
        '/project/src/Card.vue': CARD_WITH_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);
      const names = result.items.map(c => c.name);
      expect(names).toContain('Button');
      expect(names).toContain('Card');
    });
  });

  describe('props extraction', () => {
    it('extracts props from defineProps with TypeScript generics', async () => {
      vol.fromJSON({
        '/project/src/Card.vue': CARD_WITH_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.type).toBe('string');
      expect(titleProp!.required).toBe(true);

      const subtitleProp = result.items[0]!.props.find(p => p.name === 'subtitle');
      expect(subtitleProp).toBeDefined();
      expect(subtitleProp!.required).toBe(false);
    });

    it('extracts props from Options API', async () => {
      vol.fromJSON({
        '/project/src/MessageDisplay.vue': OPTIONS_API_COMPONENT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const messageProp = result.items[0]!.props.find(p => p.name === 'message');
      expect(messageProp).toBeDefined();
      expect(messageProp!.required).toBe(true);
    });
  });

  describe('deprecation detection', () => {
    it('detects @deprecated JSDoc tag', async () => {
      vol.fromJSON({
        '/project/src/OldButton.vue': DEPRECATED_COMPONENT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(true);
    });

    it('non-deprecated components are not marked as deprecated', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': SIMPLE_BUTTON_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(false);
    });
  });

  describe('dependency detection', () => {
    it('detects component dependencies from template', async () => {
      vol.fromJSON({
        '/project/src/Layout.vue': COMPONENT_WITH_DEPENDENCIES_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.dependencies).toContain('HeaderBar');
      expect(result.items[0]!.dependencies).toContain('FooterBar');
      // kebab-case is converted to PascalCase
      expect(result.items[0]!.dependencies).toContain('SidebarMenu');
    });
  });

  describe('scan statistics', () => {
    it('returns correct scan statistics', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': SIMPLE_BUTTON_VUE,
        '/project/src/Card.vue': CARD_WITH_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.stats.filesScanned).toBe(2);
      expect(result.stats.itemsFound).toBe(2);
      expect(result.stats.duration).toBeGreaterThanOrEqual(0);
    });
  });

  describe('advanced props extraction', () => {
    it('extracts complex nested type props with callbacks', async () => {
      vol.fromJSON({
        '/project/src/ComplexCard.vue': NESTED_TYPE_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(4);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.type).toBe('string');
      expect(titleProp!.required).toBe(true);

      const onClickProp = result.items[0]!.props.find(p => p.name === 'onClick');
      expect(onClickProp).toBeDefined();
      expect(onClickProp!.type).toBe('() => void');
      expect(onClickProp!.required).toBe(true);

      const dataProp = result.items[0]!.props.find(p => p.name === 'data');
      expect(dataProp).toBeDefined();
      expect(dataProp!.type).toContain('items');
      expect(dataProp!.required).toBe(true);

      const optionalProp = result.items[0]!.props.find(p => p.name === 'optional');
      expect(optionalProp).toBeDefined();
      expect(optionalProp!.required).toBe(false);
    });

    it('extracts props from withDefaults pattern', async () => {
      vol.fromJSON({
        '/project/src/MessageCard.vue': WITH_DEFAULTS_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(3);

      const messageProp = result.items[0]!.props.find(p => p.name === 'message');
      expect(messageProp).toBeDefined();
      expect(messageProp!.type).toBe('string');
      expect(messageProp!.required).toBe(true);

      const countProp = result.items[0]!.props.find(p => p.name === 'count');
      expect(countProp).toBeDefined();
      expect(countProp!.required).toBe(false);
    });

    it('extracts props from destructured defineProps', async () => {
      vol.fromJSON({
        '/project/src/NameCard.vue': DESTRUCTURED_DEFINE_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(2);

      const nameProp = result.items[0]!.props.find(p => p.name === 'name');
      expect(nameProp).toBeDefined();
      expect(nameProp!.type).toBe('string');
      expect(nameProp!.required).toBe(true);

      const ageProp = result.items[0]!.props.find(p => p.name === 'age');
      expect(ageProp).toBeDefined();
      expect(ageProp!.required).toBe(false);
    });

    it('extracts props from Options API with array syntax', async () => {
      vol.fromJSON({
        '/project/src/SimpleCard.vue': ARRAY_PROPS_OPTIONS_API_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(3);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
    });

    it('extracts props from defineComponent with PropType', async () => {
      vol.fromJSON({
        '/project/src/ConfigButton.vue': PROP_TYPE_IMPORT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(3);

      const labelProp = result.items[0]!.props.find(p => p.name === 'label');
      expect(labelProp).toBeDefined();

      const configProp = result.items[0]!.props.find(p => p.name === 'config');
      expect(configProp).toBeDefined();

      const severityProp = result.items[0]!.props.find(p => p.name === 'severity');
      expect(severityProp).toBeDefined();
    });

    it('detects extends pattern but still parses the component', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': OPTIONS_API_EXTENDS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Button');
      // extends components should record the base component as metadata
      expect(result.items[0]!.metadata.extendsComponent).toBe('BaseButton');
    });

    it('detects defineOptions name override', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': DEFINE_PROPS_VARIABLE_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Component name should be from defineOptions, not filename
      expect(result.items[0]!.metadata.defineOptionsName).toBe('ElButton');
    });

    it('detects external props reference', async () => {
      vol.fromJSON({
        '/project/src/Button.vue': EXTERNAL_PROPS_IMPORT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.metadata.defineOptionsName).toBe('ElButton');
      // Should record that props come from external source
      expect(result.items[0]!.metadata.externalPropsRef).toBe('buttonProps');
    });

    it('detects style-related props as theme tokens', async () => {
      vol.fromJSON({
        '/project/src/StyledButton.vue': STYLE_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      const props = result.items[0]!.props;

      // color prop should be detected with union type
      const colorProp = props.find(p => p.name === 'color');
      expect(colorProp).toBeDefined();
      expect(colorProp!.type).toContain('primary');

      // variant prop
      const variantProp = props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.type).toContain('filled');

      // size prop
      const sizeProp = props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();

      // Check metadata for style props detection
      expect(result.items[0]!.metadata.styleProps).toContain('color');
      expect(result.items[0]!.metadata.styleProps).toContain('variant');
      expect(result.items[0]!.metadata.styleProps).toContain('size');
    });

    it('detects compound component with subcomponents', async () => {
      vol.fromJSON({
        '/project/src/Card.vue': COMPOUND_COMPONENT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.metadata.defineOptionsName).toBe('Card');
      // Should detect subcomponents from defineExpose
      expect(result.items[0]!.metadata.subComponents).toContain('CardHeader');
      expect(result.items[0]!.metadata.subComponents).toContain('CardBody');
      expect(result.items[0]!.metadata.subComponents).toContain('CardFooter');
    });

    it('detects generic component type parameter', async () => {
      vol.fromJSON({
        '/project/src/GenericList.vue': GENERIC_COMPONENT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should detect the generic type parameter
      expect(result.items[0]!.metadata.genericType).toBe('T extends { id: string }');

      // Props should still be extracted
      const itemProp = result.items[0]!.props.find(p => p.name === 'item');
      expect(itemProp).toBeDefined();
      expect(itemProp!.type).toBe('T');
    });

    it('extracts emits from defineEmits with type signature', async () => {
      vol.fromJSON({
        '/project/src/EventButton.vue': EMITS_VALIDATION_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should extract emit definitions
      expect(result.items[0]!.metadata.emits).toContain('click');
      expect(result.items[0]!.metadata.emits).toContain('update:modelValue');
      expect(result.items[0]!.metadata.emits).toContain('focus');
    });

    it('resolves props from external TypeScript file (Element Plus pattern)', async () => {
      vol.fromJSON({
        '/project/src/rate/rate.vue': ELEMENT_PLUS_COMPONENT_VUE,
        '/project/src/rate/rate.ts': ELEMENT_PLUS_PROPS_TS,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ElRate');

      // Should resolve props from external file
      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const modelValueProp = result.items[0]!.props.find(p => p.name === 'modelValue');
      expect(modelValueProp).toBeDefined();
      expect(modelValueProp!.type).toBe('number');

      const maxProp = result.items[0]!.props.find(p => p.name === 'max');
      expect(maxProp).toBeDefined();

      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();

      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');
      expect(disabledProp).toBeDefined();

      const allowHalfProp = result.items[0]!.props.find(p => p.name === 'allowHalf');
      expect(allowHalfProp).toBeDefined();
    });

    it('extracts props from multiple script blocks (Vuetify docs pattern)', async () => {
      vol.fromJSON({
        '/project/src/TooltipBtn.vue': MULTIPLE_SCRIPT_BLOCKS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);

      // Props should be extracted from script setup
      const iconProp = result.items[0]!.props.find(p => p.name === 'icon');
      expect(iconProp).toBeDefined();

      const pathProp = result.items[0]!.props.find(p => p.name === 'path');
      expect(pathProp).toBeDefined();

      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
    });

    it('extracts props from runtime defineProps object syntax', async () => {
      vol.fromJSON({
        '/project/src/Card.vue': RUNTIME_PROPS_OBJECT_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(4);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.required).toBe(true);

      const countProp = result.items[0]!.props.find(p => p.name === 'count');
      expect(countProp).toBeDefined();
      expect(countProp!.type).toBe('number');

      const itemsProp = result.items[0]!.props.find(p => p.name === 'items');
      expect(itemsProp).toBeDefined();

      const onClickProp = result.items[0]!.props.find(p => p.name === 'onClick');
      expect(onClickProp).toBeDefined();
    });

    it('resolves inherited props from extends pattern (PrimeVue)', async () => {
      vol.fromJSON({
        '/project/src/tabs/Tabs.vue': PRIMEVUE_CHILD_VUE,
        '/project/src/tabs/BaseTabs.vue': PRIMEVUE_BASE_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      // Should find both components
      expect(result.items).toHaveLength(2);

      const tabsComponent = result.items.find(c => c.name === 'Tabs');
      expect(tabsComponent).toBeDefined();

      // Should have extends metadata
      expect(tabsComponent!.metadata.extendsComponent).toBe('BaseTabs');

      // Should inherit props from BaseTabs
      expect(tabsComponent!.props.length).toBeGreaterThan(0);

      const valueProp = tabsComponent!.props.find(p => p.name === 'value');
      expect(valueProp).toBeDefined();

      const lazyProp = tabsComponent!.props.find(p => p.name === 'lazy');
      expect(lazyProp).toBeDefined();
      expect(lazyProp!.type).toBe('boolean');

      const scrollableProp = tabsComponent!.props.find(p => p.name === 'scrollable');
      expect(scrollableProp).toBeDefined();
    });

    it('handles withDefaults with complex inline types', async () => {
      vol.fromJSON({
        '/project/src/DataList.vue': WITH_DEFAULTS_COMPLEX_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(4);

      const dataProp = result.items[0]!.props.find(p => p.name === 'data');
      expect(dataProp).toBeDefined();
      expect(dataProp!.type).toContain('items');

      const onChangeProp = result.items[0]!.props.find(p => p.name === 'onChange');
      expect(onChangeProp).toBeDefined();

      const optionsProp = result.items[0]!.props.find(p => p.name === 'options');
      expect(optionsProp).toBeDefined();
    });

    it('extracts props from defineProps with type reference to interface', async () => {
      vol.fromJSON({
        '/project/src/TypedCard.vue': TYPED_INTERFACE_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(3);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.type).toBe('string');
      expect(titleProp!.required).toBe(true);

      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.required).toBe(false);
    });

    it('extracts props from defineModel (Vue 3.4+ two-way binding)', async () => {
      vol.fromJSON({
        '/project/src/Input.vue': DEFINE_MODEL_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // defineModel creates modelValue prop by default, plus named models
      expect(result.items[0]!.props.length).toBe(3);

      const modelProp = result.items[0]!.props.find(p => p.name === 'modelValue');
      expect(modelProp).toBeDefined();
      expect(modelProp!.type).toBe('string');
      expect(modelProp!.required).toBe(false);

      const countProp = result.items[0]!.props.find(p => p.name === 'count');
      expect(countProp).toBeDefined();
      expect(countProp!.type).toBe('number');

      const searchProp = result.items[0]!.props.find(p => p.name === 'search');
      expect(searchProp).toBeDefined();
      expect(searchProp!.type).toBe('string');
    });

    it('extracts required props from defineModel', async () => {
      vol.fromJSON({
        '/project/src/Display.vue': DEFINE_MODEL_REQUIRED_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(2);

      const valueProp = result.items[0]!.props.find(p => p.name === 'modelValue');
      expect(valueProp).toBeDefined();
      expect(valueProp!.required).toBe(true);

      const itemsProp = result.items[0]!.props.find(p => p.name === 'items');
      expect(itemsProp).toBeDefined();
      expect(itemsProp!.required).toBe(true);
    });

    it('extracts both defineModel and defineProps', async () => {
      vol.fromJSON({
        '/project/src/FormInput.vue': DEFINE_MODEL_WITH_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // 1 from defineModel + 2 from defineProps
      expect(result.items[0]!.props.length).toBe(3);

      const modelProp = result.items[0]!.props.find(p => p.name === 'modelValue');
      expect(modelProp).toBeDefined();

      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');
      expect(disabledProp).toBeDefined();

      const placeholderProp = result.items[0]!.props.find(p => p.name === 'placeholder');
      expect(placeholderProp).toBeDefined();
    });

    it('resolves props from Options API with imported props variable (Element Plus defineComponent pattern)', async () => {
      vol.fromJSON({
        '/project/src/tree/Tree.vue': OPTIONS_API_IMPORTED_PROPS_VUE,
        '/project/src/tree/tree.ts': OPTIONS_API_IMPORTED_PROPS_TS,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ElTree');

      // Should resolve props from external file
      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const dataProp = result.items[0]!.props.find(p => p.name === 'data');
      expect(dataProp).toBeDefined();

      const nodeKeyProp = result.items[0]!.props.find(p => p.name === 'nodeKey');
      expect(nodeKeyProp).toBeDefined();

      const showCheckboxProp = result.items[0]!.props.find(p => p.name === 'showCheckbox');
      expect(showCheckboxProp).toBeDefined();

      const lazyProp = result.items[0]!.props.find(p => p.name === 'lazy');
      expect(lazyProp).toBeDefined();
    });

    it('resolves props from default export file (Element Plus Table pattern)', async () => {
      vol.fromJSON({
        '/project/src/table/Table.vue': OPTIONS_API_DEFAULT_EXPORT_PROPS_VUE,
        '/project/src/table/defaults.ts': DEFAULT_EXPORT_PROPS_TS,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ElTable');

      // Should resolve props from default export file
      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const dataProp = result.items[0]!.props.find(p => p.name === 'data');
      expect(dataProp).toBeDefined();

      const heightProp = result.items[0]!.props.find(p => p.name === 'height');
      expect(heightProp).toBeDefined();

      const fitProp = result.items[0]!.props.find(p => p.name === 'fit');
      expect(fitProp).toBeDefined();
      expect(fitProp!.type).toBe('boolean');

      const stripeProp = result.items[0]!.props.find(p => p.name === 'stripe');
      expect(stripeProp).toBeDefined();

      const lazyProp = result.items[0]!.props.find(p => p.name === 'lazy');
      expect(lazyProp).toBeDefined();
    });

    it('resolves props from default export in script setup (defineProps with default import)', async () => {
      vol.fromJSON({
        '/project/src/form/Form.vue': SCRIPT_SETUP_DEFAULT_EXPORT_PROPS_VUE,
        '/project/src/form/form-props.ts': SCRIPT_SETUP_DEFAULT_EXPORT_PROPS_TS,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ElForm');

      // Should resolve props from default export file
      expect(result.items[0]!.props.length).toBeGreaterThan(0);

      const modelProp = result.items[0]!.props.find(p => p.name === 'model');
      expect(modelProp).toBeDefined();

      const rulesProp = result.items[0]!.props.find(p => p.name === 'rules');
      expect(rulesProp).toBeDefined();

      const labelPositionProp = result.items[0]!.props.find(p => p.name === 'labelPosition');
      expect(labelPositionProp).toBeDefined();

      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');
      expect(disabledProp).toBeDefined();
    });

    it('extracts props named "type" correctly (Vuetify pattern)', async () => {
      vol.fromJSON({
        '/project/src/Alert.vue': PROP_NAMED_TYPE_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBe(1);

      // 'type' should be recognized as a prop name, not filtered out
      const typeProp = result.items[0]!.props.find(p => p.name === 'type');
      expect(typeProp).toBeDefined();
      expect(typeProp!.type).toBe('string');
    });

    it('extracts multiple shorthand and complex props (Vuetify Markup pattern)', async () => {
      vol.fromJSON({
        '/project/src/Markup.vue': MULTIPLE_SHORTHAND_PROPS_VUE,
      });

      const scanner = new VueComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.vue'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // resource, code, inline, language, rounded = 5 props
      expect(result.items[0]!.props.length).toBe(5);

      const resourceProp = result.items[0]!.props.find(p => p.name === 'resource');
      expect(resourceProp).toBeDefined();
      expect(resourceProp!.type).toBe('string');

      // code: null should be recognized as 'any' type
      const codeProp = result.items[0]!.props.find(p => p.name === 'code');
      expect(codeProp).toBeDefined();
      expect(codeProp!.type).toBe('any');

      const inlineProp = result.items[0]!.props.find(p => p.name === 'inline');
      expect(inlineProp).toBeDefined();
      expect(inlineProp!.type).toBe('boolean');

      const languageProp = result.items[0]!.props.find(p => p.name === 'language');
      expect(languageProp).toBeDefined();
      expect(languageProp!.type).toBe('string');

      const roundedProp = result.items[0]!.props.find(p => p.name === 'rounded');
      expect(roundedProp).toBeDefined();
      expect(roundedProp!.type).toBe('boolean');
    });
  });
});
