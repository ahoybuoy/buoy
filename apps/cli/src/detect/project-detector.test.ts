import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { glob } from 'glob';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ProjectDetector } from './project-detector.js';

describe('project file discovery', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'buoy-detect-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function put(path: string, text = '') {
    const file = join(root, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
  }

  it('keeps each language and template rule in order, including overlapping suffixes', async () => {
    for (const file of [
      'src/components/B.vue', 'src/components/A.tsx', 'src/components/C.test.tsx',
      'src/components/X.spec.jsx', 'src/components/X.stories.svelte', 'src/components/node_modules/Z.vue',
      'src/components/.Hidden.tsx', 'src/Other.jsx', 'app/views/X.erb', 'app/views/Y.html.erb',
      'templates/one.html', 'templates/cache/X.html', 'templates/vendor/Y.html',
    ]) put(file);

    const { components } = await new ProjectDetector(root).detect();
    expect(components.slice(0, 2).map(c => [c.type, c.fileCount])).toEqual([['tsx', 1], ['vue', 1]]);
    expect(components.some(c => c.type === 'jsx' || c.type === 'svelte')).toBe(false);
    expect(components.filter(c => c.type === 'erb').map(c => c.fileCount)).toEqual([2, 1]);
    expect(components.filter(c => c.path === 'templates').map(c => [c.type, c.fileCount])).toEqual([
      ['html', 1], ['django', 1], ['thymeleaf', 1], ['alpine', 1], ['htmx', 1],
    ]);
  });

  it('only falls back to src when needed and sees new files on a second detection', async () => {
    put('src/Home.jsx');
    put('src/components/X.test.tsx');
    const detector = new ProjectDetector(root);
    expect((await detector.detect()).components[0]).toMatchObject({ path: 'src', type: 'jsx' });
    put('src/components/Button.tsx');
    put('src/tokens.json');
    const updated = await detector.detect();
    expect(updated.components[0]).toMatchObject({ path: 'src/components', type: 'tsx', fileCount: 1 });
    expect(updated.tokens).toHaveLength(1);
  });

  it('honors token priority, lexical order, depth, exclusions and CSS/SCSS inference', async () => {
    for (const file of [
      'z/tokens.json', 'a/tokens.json', 'tokens/a.tokens.json', 'tokens/deep/b.tokens.json',
      'a/b/c/d/e/f/g/h/theme.ts', '.hidden/tokens.json', 'dist/tokens.json', 'vendor/theme.js',
      'build/theme.js', 'node_modules/tokens.json', 'nested/tailwind.config.js', 'tailwind.config.mjs',
    ]) put(file);
    for (const file of ['theme.css', 'plain.css', 'other.min.css']) put(file, ':root { --a: red; }');
    put('many.scss', '$a:1;$b:2;$c:3;$d:4;$e:5;');
    put('few.scss', '$a:1;');

    const { tokens } = await new ProjectDetector(root).detect();
    expect(tokens.map(t => [t.path.replaceAll('\\', '/'), t.name])).toEqual([
      ['a/tokens.json', 'Design tokens (JSON)'], ['z/tokens.json', 'Design tokens (JSON)'],
      ['tokens/a.tokens.json', 'Design tokens (JSON)'], ['tokens/deep/b.tokens.json', 'Style Dictionary tokens'],
      ['theme.css', 'Theme CSS'], ['tailwind.config.mjs', 'Tailwind config'],
      ['plain.css', 'CSS variables (1 tokens)'], ['many.scss', 'SCSS variables (5 tokens)'],
    ]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'keeps literal token lookups in searchable directories without read permission',
    async () => {
      put('tailwind.config.js');
      put('theme/index.ts');
      const theme = join(root, 'theme');
      try {
        chmodSync(theme, 0o100);
        const inTheme = await new ProjectDetector(root).detect();
        expect(inTheme.tokens.map(t => t.path)).toContain('theme/index.ts');
        chmodSync(root, 0o100);
        const inRoot = await new ProjectDetector(root).detect();
        expect(inRoot.tokens.map(t => t.path)).toContain('tailwind.config.js');
      } finally {
        chmodSync(root, 0o700);
        chmodSync(theme, 0o700);
      }
    },
  );

  it('preserves standalone glob spelling for literal paths after a wildcard scan', async () => {
    for (const file of ['src/theme/index.ts', 'theme/InDeX.Js', 'TailWind.config.JS', 'tailwind.config.ts']) {
      put(file);
    }
    // Literal paths may use the pattern's spelling on a case-insensitive
    // volume. Use the filesystem's own glob behavior as the reference.
    const expected: string[] = [];
    for (const rule of ['**/theme/index.ts', '**/theme/index.js', 'tailwind.config.js', 'tailwind.config.ts']) {
      expected.push(...(await glob(rule, { cwd: root })).sort());
    }
    const { tokens } = await new ProjectDetector(root).detect();
    expect(tokens.map(token => token.path)).toEqual(expected);
  });

  it('does not let an explicit tokens symlink add matches to the broader recursive rule', async () => {
    put('z-shared/tokens.json');
    put('z-shared/theme.ts');
    symlinkSync(join(root, 'z-shared'), join(root, 'tokens'), 'junction');
    const { tokens } = await new ProjectDetector(root).detect();
    expect(tokens.map(t => t.path.replaceAll('\\', '/'))).toEqual([
      'z-shared/tokens.json', 'tokens/tokens.json', 'z-shared/theme.ts',
    ]);
  });
});
