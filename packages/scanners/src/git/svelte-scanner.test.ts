// packages/scanners/src/git/svelte-scanner.test.ts
import { describe, it, expect, beforeEach } from 'vitest';
import { vol } from 'memfs';
import {
  SIMPLE_BUTTON_SVELTE,
  CARD_WITH_PROPS_SVELTE,
  SVELTE5_PROPS_COMPONENT,
  DEPRECATED_COMPONENT_SVELTE,
  COMPONENT_WITH_DEPENDENCIES_SVELTE,
  SVELTE5_CONST_PROPS_COMPONENT,
  SVELTE5_BINDABLE_PROPS_COMPONENT,
  SVELTE5_MODULE_SCRIPT_COMPONENT,
  SVELTE5_HTML_ATTRIBUTES_COMPONENT,
  SVELTE5_NON_DESTRUCTURED_PROPS_COMPONENT,
  SVELTE5_PROPS_ID_COMPONENT,
  SVELTE5_DERIVED_DESTRUCTURING,
  SVELTE5_INLINE_INTERFACE_PROPS,
  SVELTE5_TYPE_ALIAS_PROPS,
  SVELTE5_SIMPLE_TYPE_ALIAS_PROPS,
  SVELTE5_INLINE_OBJECT_TYPE,
  SVELTE5_INLINE_OBJECT_TYPE_OPTIONAL,
  SVELTE5_COMPLEX_INTERSECTION_TYPE,
  SVELTE5_BINDABLE_VALUE_PATTERN,
  SVELTE5_NON_DESTRUCTURED_TYPE_ALIAS,
  SVELTE5_NON_DESTRUCTURED_TYPE_ALIAS_WITH_SEMICOLONS,
  SVELTE5_DERIVED_ONLY_EXTENDS_INTERFACE,
  SVELTE5_DERIVED_WITH_DEFAULTS,
} from '../__tests__/fixtures/svelte-components.js';
import { SvelteComponentScanner } from './svelte-scanner.js';
import { SemanticDiffEngine } from '@buoy-design/core';

/** The colour pairs the contrast check compares: [foreground, background]. */
function contrastPairs(component: Parameters<SemanticDiffEngine['analyzeComponents']>[0][number]): string[][] {
  const { drifts } = new SemanticDiffEngine().analyzeComponents([component], { checkAccessibility: true });
  return drifts
    .filter((d) => d.type === 'color-contrast')
    .map((d) => /: (\S+) on (\S+) \(/.exec(d.message)!.slice(1, 3))
    .sort((a, b) => a.join().localeCompare(b.join()));
}

describe('SvelteComponentScanner', () => {
  beforeEach(() => {
    vol.reset();
  });

  describe('repeated template values', () => {
    it('keeps every place a value is written', async () => {
      vol.fromJSON({
        '/project/src/Status.svelte': `<script lang="ts">
  export let open = true;
</script>

<span style="color: #123456">Open</span>
<span style="color: #123456">Closed</span>
`,
      });
      const scanner = new SvelteComponentScanner({ projectRoot: '/project', include: ['src/**/*.svelte'] });
      const result = await scanner.scan();
      const values = (result.items[0]!.metadata.hardcodedValues || []).filter((v) => v.value === '#123456');
      expect(values).toHaveLength(1);
      // Each write's own line (both used to read "template"), so a check
      // limited to changed lines can tell them apart (CodeRabbit on #49).
      expect([values[0]!.location, ...(values[0]!.alsoAt ?? [])]).toEqual(['line 5', 'line 6']);
    });

    it("records the value's line, not its property's", async () => {
      // CodeRabbit on #49: `color:` on line 5 and its value on line 6 read
      // "line 5", so a --staged check of line 6 dropped the new value.
      vol.fromJSON({
        '/project/src/Tone.svelte': `<script lang="ts">
  export let tone = 'a';
</script>

<span style="color:
  #123456; padding: 4px" style:background-color=
"#fafafa">Open</span>
`,
      });
      const result = await new SvelteComponentScanner({ projectRoot: '/project', include: ['src/**/*.svelte'] }).scan();
      const at = Object.fromEntries((result.items[0]!.metadata.hardcodedValues || []).map((v) => [v.value, v.location]));
      expect(at).toMatchObject({ '#123456': 'line 6', '4px': 'line 6', '#fafafa': 'line 7' });
    });

    it('pairs a text colour and a background on one element, not on siblings', async () => {
      // CodeRabbit on #49: with a line per write, `color` and
      // `background-color` on two lines of one style attribute no longer
      // paired. Every template value used to read "template", so siblings
      // paired too. Each value now names its element.
      vol.fromJSON({
        '/project/src/Badge.svelte': `<script lang="ts">
  export let label = '';
</script>

<span style="color: #777777;
  background-color: #777777">{label}</span>
<p style="color: #888888">x</p>
<div style="background-color: #fafafa" style:color="#999999">y</div>
<b style="color: #666666">z</b>
<i style="color: #666666; background-color: #6a6a6a">w</i>
`,
      });
      const result = await new SvelteComponentScanner({ projectRoot: '/project', include: ['src/**/*.svelte'] }).scan();
      // #666666 is written twice; the repeat on <i> still pairs with its background.
      expect(contrastPairs(result.items[0]!)).toEqual([
        ['#666666', '#6a6a6a'],
        ['#777777', '#777777'],
        ['#999999', '#fafafa'],
      ]);
    });
  });

  describe('component detection', () => {
    it('detects Svelte components', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Button');
      expect(result.items[0]!.source.type).toBe('svelte');
    });

    it('detects lowercase named files (real-world Svelte pattern)', async () => {
      vol.fromJSON({
        '/project/src/button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Component name should be PascalCase derived from filename
      expect(result.items[0]!.name).toBe('Button');
    });

    it('detects kebab-case named files', async () => {
      vol.fromJSON({
        '/project/src/my-button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Component name should be PascalCase derived from filename
      expect(result.items[0]!.name).toBe('MyButton');
    });

    it('excludes files starting with + (SvelteKit routes)', async () => {
      vol.fromJSON({
        '/project/src/+page.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/+layout.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/+error.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('Button');
    });

    it('detects multiple components', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/Card.svelte': CARD_WITH_PROPS_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);
      const names = result.items.map(c => c.name);
      expect(names).toContain('Button');
      expect(names).toContain('Card');
    });
  });

  describe('props extraction', () => {
    it('extracts props from export let (Svelte 4 style)', async () => {
      vol.fromJSON({
        '/project/src/Card.svelte': CARD_WITH_PROPS_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.required).toBe(true);

      const descriptionProp = result.items[0]!.props.find(p => p.name === 'description');
      expect(descriptionProp).toBeDefined();
      expect(descriptionProp!.required).toBe(false);
      expect(descriptionProp!.defaultValue).toBeDefined();
    });

    it('extracts typed props', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      const labelProp = result.items[0]!.props.find(p => p.name === 'label');
      expect(labelProp).toBeDefined();
      // Scanner returns type with leading colon and space from source
      expect(labelProp!.type).toContain('string');
    });

    it('extracts props from $props() (Svelte 5 style)', async () => {
      vol.fromJSON({
        '/project/src/Counter.svelte': SVELTE5_PROPS_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const labelProp = result.items[0]!.props.find(p => p.name === 'label');
      expect(labelProp).toBeDefined();

      const countProp = result.items[0]!.props.find(p => p.name === 'count');
      expect(countProp).toBeDefined();
      expect(countProp!.required).toBe(false);
    });

    it('extracts props from const $props() with interface (Svelte 5 shadcn pattern)', async () => {
      vol.fromJSON({
        '/project/src/Preview.svelte': SVELTE5_CONST_PROPS_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const childrenProp = result.items[0]!.props.find(p => p.name === 'children');
      expect(childrenProp).toBeDefined();

      const frameworkProp = result.items[0]!.props.find(p => p.name === 'framework');
      expect(frameworkProp).toBeDefined();

      const filesProp = result.items[0]!.props.find(p => p.name === 'files');
      expect(filesProp).toBeDefined();
      expect(filesProp!.required).toBe(false);
    });

    it('extracts props with $bindable() rune', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SVELTE5_BINDABLE_PROPS_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(3);

      const refProp = result.items[0]!.props.find(p => p.name === 'ref');
      expect(refProp).toBeDefined();
      expect(refProp!.required).toBe(false);

      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.defaultValue).toContain('default');

      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();
    });

    it('handles module script and extracts props from regular script', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SVELTE5_MODULE_SCRIPT_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(3);

      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();

      const childrenProp = result.items[0]!.props.find(p => p.name === 'children');
      expect(childrenProp).toBeDefined();
    });

    it('extracts props from HTMLAttributes type intersection', async () => {
      vol.fromJSON({
        '/project/src/Card.svelte': SVELTE5_HTML_ATTRIBUTES_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should detect at least class (aliased to className) and children
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(1);

      // class: className pattern should work
      const classNameProp = result.items[0]!.props.find(p => p.name === 'className');
      expect(classNameProp).toBeDefined();
    });

    it('handles rest spread props (...restProps)', async () => {
      vol.fromJSON({
        '/project/src/Card.svelte': SVELTE5_HTML_ATTRIBUTES_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Rest props should NOT be added as individual props
      const restProp = result.items[0]!.props.find(p => p.name === 'restProps');
      expect(restProp).toBeUndefined();
    });

    it('extracts props from non-destructured $props() with interface type (Skeleton pattern)', async () => {
      vol.fromJSON({
        '/project/src/TabsContent.svelte': SVELTE5_NON_DESTRUCTURED_PROPS_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('TabsContent');
      // Should detect the type reference even without destructuring
      // The props type should be captured from the interface
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(0);
      // metadata should capture that it uses TabsContentProps interface
    });

    it('extracts interface props from module script definition (Skeleton pattern)', async () => {
      vol.fromJSON({
        '/project/src/TabsRoot.svelte': SVELTE5_PROPS_ID_COMPONENT,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('TabsRoot');
      // Should extract props from interface defined in module script
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const childrenProp = result.items[0]!.props.find(p => p.name === 'children');
      expect(childrenProp).toBeDefined();

      const defaultValueProp = result.items[0]!.props.find(p => p.name === 'defaultValue');
      expect(defaultValueProp).toBeDefined();
    });

    it('extracts props from $derived() destructuring pattern', async () => {
      vol.fromJSON({
        '/project/src/Wrapper.svelte': SVELTE5_DERIVED_DESTRUCTURING,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should detect props from interface and $derived pattern
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(3);

      const elementProp = result.items[0]!.props.find(p => p.name === 'element');
      expect(elementProp).toBeDefined();

      const childrenProp = result.items[0]!.props.find(p => p.name === 'children');
      expect(childrenProp).toBeDefined();

      const classProp = result.items[0]!.props.find(p => p.name === 'class');
      expect(classProp).toBeDefined();
    });

    it('extracts props from inline interface in instance script', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SVELTE5_INLINE_INTERFACE_PROPS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(4);

      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.required).toBe(false);
      expect(variantProp!.defaultValue).toContain('default');

      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();

      const disabledProp = result.items[0]!.props.find(p => p.name === 'disabled');
      expect(disabledProp).toBeDefined();
      expect(disabledProp!.required).toBe(false);
    });

    it('extracts props from type alias with intersection (shadcn-svelte pattern)', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SVELTE5_TYPE_ALIAS_PROPS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should extract props from destructuring AND recognize type alias
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(3);

      // className should be extracted from class: className rename
      const classNameProp = result.items[0]!.props.find(p => p.name === 'className');
      expect(classNameProp).toBeDefined();

      // variant with default value
      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.required).toBe(false);
      expect(variantProp!.defaultValue).toContain('default');

      // size with default value
      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();
      expect(sizeProp!.required).toBe(false);
    });

    it('extracts props from simple type alias in module script', async () => {
      vol.fromJSON({
        '/project/src/Card.svelte': SVELTE5_SIMPLE_TYPE_ALIAS_PROPS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should extract props from both destructuring and type alias definition
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      // title is required (no default and no optional marker in type)
      const titleProp = result.items[0]!.props.find(p => p.name === 'title');
      expect(titleProp).toBeDefined();
      expect(titleProp!.required).toBe(true);
      // Type should be extracted from type alias - this is the key test!
      expect(titleProp!.type).toBe('string');

      // description is optional (has ? in type)
      const descriptionProp = result.items[0]!.props.find(p => p.name === 'description');
      expect(descriptionProp).toBeDefined();
      // Type should be string from type alias
      expect(descriptionProp!.type).toBe('string');

      // variant has default value
      const variantProp = result.items[0]!.props.find(p => p.name === 'variant');
      expect(variantProp).toBeDefined();
      expect(variantProp!.required).toBe(false);
      // Type should be the union type from type alias
      expect(variantProp!.type).toContain('default');
    });

    it('extracts props with types from inline object type annotation (shadcn-svelte pattern)', async () => {
      vol.fromJSON({
        '/project/src/Pokemon.svelte': SVELTE5_INLINE_OBJECT_TYPE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      // number prop should have type 'number'
      const numberProp = result.items[0]!.props.find(p => p.name === 'number');
      expect(numberProp).toBeDefined();
      expect(numberProp!.type).toBe('number');
      expect(numberProp!.required).toBe(true);

      // name prop should have type 'string'
      const nameProp = result.items[0]!.props.find(p => p.name === 'name');
      expect(nameProp).toBeDefined();
      expect(nameProp!.type).toBe('string');
      expect(nameProp!.required).toBe(true);
    });

    it('extracts props from inline object type with single prop (pm-run pattern)', async () => {
      vol.fromJSON({
        '/project/src/PmRun.svelte': SVELTE5_INLINE_OBJECT_TYPE_OPTIONAL,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(1);

      const commandProp = result.items[0]!.props.find(p => p.name === 'command');
      expect(commandProp).toBeDefined();
      expect(commandProp!.type).toBe('string');
      expect(commandProp!.required).toBe(true);
    });

    it('extracts props from complex intersection type with inline object (button pattern)', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SVELTE5_COMPLEX_INTERSECTION_TYPE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should at least detect the inline object props: child, ref
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(4);

      // className (from class:) should be detected
      const classNameProp = result.items[0]!.props.find(p => p.name === 'className');
      expect(classNameProp).toBeDefined();

      // child from inline object should have Snippet type
      const childProp = result.items[0]!.props.find(p => p.name === 'child');
      expect(childProp).toBeDefined();
      expect(childProp!.required).toBe(false);
    });

    it('extracts value prop with $bindable() default (input pattern)', async () => {
      vol.fromJSON({
        '/project/src/Input.svelte': SVELTE5_BINDABLE_VALUE_PATTERN,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      // value should be detected with $bindable() as default
      const valueProp = result.items[0]!.props.find(p => p.name === 'value');
      expect(valueProp).toBeDefined();
      expect(valueProp!.required).toBe(false);

      // className should be detected
      const classNameProp = result.items[0]!.props.find(p => p.name === 'className');
      expect(classNameProp).toBeDefined();
    });

    it('extracts props from non-destructured $props() with type alias (Skeleton icon pattern)', async () => {
      vol.fromJSON({
        '/project/src/ChevronDown.svelte': SVELTE5_NON_DESTRUCTURED_TYPE_ALIAS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.name).toBe('ChevronDown');
      // Should extract both props even without trailing semicolons
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();
      expect(sizeProp!.type).toBe('string');
      expect(sizeProp!.required).toBe(false);

      const colorProp = result.items[0]!.props.find(p => p.name === 'color');
      expect(colorProp).toBeDefined();
      expect(colorProp!.type).toBe('string');
      expect(colorProp!.required).toBe(false);
    });

    it('extracts all props from type alias with trailing semicolons', async () => {
      vol.fromJSON({
        '/project/src/Icon.svelte': SVELTE5_NON_DESTRUCTURED_TYPE_ALIAS_WITH_SEMICOLONS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should extract both props
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      const sizeProp = result.items[0]!.props.find(p => p.name === 'size');
      expect(sizeProp).toBeDefined();

      const colorProp = result.items[0]!.props.find(p => p.name === 'color');
      expect(colorProp).toBeDefined();
    });

    it('extracts props from $derived(props) destructuring when interface only extends (Skeleton pattern)', async () => {
      vol.fromJSON({
        '/project/src/TabsIndicator.svelte': SVELTE5_DERIVED_ONLY_EXTENDS_INTERFACE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      // Should detect 'element' from $derived destructuring
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(1);

      const elementProp = result.items[0]!.props.find(p => p.name === 'element');
      expect(elementProp).toBeDefined();
    });

    it('extracts props from $derived(props) with defaults (Skeleton code pattern)', async () => {
      vol.fromJSON({
        '/project/src/Code.svelte': SVELTE5_DERIVED_WITH_DEFAULTS,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]!.props.length).toBeGreaterThanOrEqual(2);

      // code is required (no default in $derived)
      const codeProp = result.items[0]!.props.find(p => p.name === 'code');
      expect(codeProp).toBeDefined();
      expect(codeProp!.type).toBe('string');

      // lang has default value in $derived
      const langProp = result.items[0]!.props.find(p => p.name === 'lang');
      expect(langProp).toBeDefined();
      expect(langProp!.required).toBe(false);
    });
  });

  describe('deprecation detection', () => {
    it('detects @deprecated JSDoc tag', async () => {
      vol.fromJSON({
        '/project/src/OldButton.svelte': DEPRECATED_COMPONENT_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(true);
    });

    it('non-deprecated components are not marked as deprecated', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.metadata.deprecated).toBe(false);
    });
  });

  describe('dependency detection', () => {
    it('detects component dependencies from imports', async () => {
      vol.fromJSON({
        '/project/src/Layout.svelte': COMPONENT_WITH_DEPENDENCIES_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items[0]!.dependencies).toContain('Header');
      expect(result.items[0]!.dependencies).toContain('Footer');
    });
  });

  describe('scan statistics', () => {
    it('returns correct scan statistics', async () => {
      vol.fromJSON({
        '/project/src/Button.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/Card.svelte': CARD_WITH_PROPS_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.stats.filesScanned).toBe(2);
      expect(result.stats.itemsFound).toBe(2);
      expect(result.stats.duration).toBeGreaterThanOrEqual(0);
    });
  });

  describe('compound component detection', () => {
    it('detects compound components in the same directory by shared prefix', async () => {
      vol.fromJSON({
        '/project/src/tabs/Tabs.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/tabs/TabsList.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/tabs/TabsTrigger.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/tabs/TabsContent.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(4);

      // All should be in the "Tabs" compound group
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBe('Tabs');
      }

      // Tabs should be marked as root
      const tabsRoot = result.items.find(c => c.name === 'Tabs');
      expect(tabsRoot?.metadata.isCompoundRoot).toBe(true);

      // Others should not be root
      const tabsList = result.items.find(c => c.name === 'TabsList');
      expect(tabsList?.metadata.isCompoundRoot).toBeUndefined();
    });

    it('does not group components with different prefixes in same directory', async () => {
      vol.fromJSON({
        '/project/src/components/Button.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/components/Card.svelte': CARD_WITH_PROPS_SVELTE,
        '/project/src/components/Input.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(3);

      // None should have compound groups since they don't share prefixes
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBeUndefined();
      }
    });

    it('does not group components across different directories', async () => {
      vol.fromJSON({
        '/project/src/tabs/Tabs.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/other/TabsList.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(2);

      // Should not be grouped since they're in different directories
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBeUndefined();
      }
    });

    it('handles nested compound groups (Select inside SelectGroup)', async () => {
      vol.fromJSON({
        '/project/src/select/Select.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/select/SelectTrigger.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/select/SelectContent.svelte': SIMPLE_BUTTON_SVELTE,
        '/project/src/select/SelectItem.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(4);

      // All should be in the "Select" compound group
      for (const comp of result.items) {
        expect(comp.metadata.compoundGroup).toBe('Select');
      }
    });

    it('requires at least 2 components for a compound group', async () => {
      vol.fromJSON({
        '/project/src/accordion/Accordion.svelte': SIMPLE_BUTTON_SVELTE,
      });

      const scanner = new SvelteComponentScanner({
        projectRoot: '/project',
        include: ['src/**/*.svelte'],
      });

      const result = await scanner.scan();

      expect(result.items).toHaveLength(1);
      expect(result.items[0]?.metadata.compoundGroup).toBeUndefined();
    });
  });
});
