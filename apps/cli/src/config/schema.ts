import { z } from 'zod';

// Base component source config (shared by all component scanners)
export const ComponentSourceConfigSchema = z.object({
  enabled: z.boolean().default(true),
  include: z.array(z.string()),
  exclude: z.array(z.string()).default(['**/*.test.*', '**/*.spec.*', '**/*.stories.*']),
  designSystemPackage: z.string().optional(),
});

// React source config
export const ReactConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default([
    'src/**/*.tsx',
    'src/**/*.jsx',
    'app/**/*.tsx',
    'app/**/*.jsx',
    'components/**/*.tsx',
    'components/**/*.jsx',
  ]),
});

// Next.js source config
export const NextJSConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default(['app/**/*.tsx', 'app/**/*.jsx', 'src/**/*.tsx', 'src/**/*.jsx', 'components/**/*.tsx', 'components/**/*.jsx']),
  /** Whether to scan App Router structure (default: true) */
  appRouter: z.boolean().default(true),
  /** Whether to scan CSS modules (default: true) */
  cssModules: z.boolean().default(true),
  /** Whether to validate next/image usage (default: true) */
  validateImage: z.boolean().default(true),
});

// Vue source config
export const VueConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default(['src/**/*.vue']),
});

// Svelte source config
export const SvelteConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default(['src/**/*.svelte']),
});

// Angular source config
// Note: Defaults to **/*.ts to catch Angular Material-style naming (e.g., button.ts, tab.ts)
// as well as standard *.component.ts files
export const AngularConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default(['src/**/*.ts']),
});

// Web component source config (Lit, Stencil)
export const WebComponentConfigSchema = ComponentSourceConfigSchema.extend({
  include: z.array(z.string()).default(['src/**/*.ts']),
  framework: z.enum(['lit', 'stencil', 'auto']).default('auto'),
});

// Template source config (Blade, ERB, Twig, etc.)
export const TemplateConfigSchema = z.object({
  enabled: z.boolean().default(true),
  include: z.array(z.string()),
  exclude: z.array(z.string()).default(['**/vendor/**', '**/cache/**']),
  type: z.enum([
    // Server-side templates
    'blade', 'erb', 'twig', 'php', 'html', 'njk', 'razor', 'hbs', 'mustache',
    'ejs', 'pug', 'liquid', 'slim', 'haml', 'jinja', 'django', 'thymeleaf',
    'freemarker', 'go-template', 'edge', 'eta', 'heex', 'velocity', 'xslt',
    // JS frameworks
    'astro', 'solid', 'qwik', 'marko', 'lit', 'fast', 'angular', 'stencil',
    'alpine', 'htmx',
    // Static site generators
    'hugo', 'jekyll', 'eleventy', 'shopify',
    // Documentation
    'markdown', 'mdx', 'asciidoc',
    // Graphics
    'svg',
    // Data templates
    'yaml-template', 'json-template'
  ]),
});

// Figma source config
export const FigmaConfigSchema = z.object({
  enabled: z.boolean().default(false),
  accessToken: z.string().optional(),
  fileKeys: z.array(z.string()).default([]),
  componentPageName: z.string().default('Components'),
  tokenPageName: z.string().default('Design Tokens'),
});

// Storybook source config
export const StorybookConfigSchema = z.object({
  enabled: z.boolean().default(false),
  url: z.string().optional(),
  staticDir: z.string().optional(),
});

// Token source config
const CssVariablesSchema = z.object({
  /** Without leading dashes; empty means --<path>. */
  prefix: z.string().default(''),
  /** What replaces the dots of a token path (default "-"). */
  separator: z.string().min(1).default('-'),
});

export const TokenConfigSchema = z.object({
  enabled: z.boolean().default(true),
  files: z.array(z.string()).default([]),
  cssVariablePrefix: z.string().optional(),
  /**
   * How tokens.json paths become CSS custom properties, e.g. { prefix: "cds" }
   * makes color.white also known as --cds-color-white. Same setting the
   * GitHub App reads as tokens.css_variables; both spellings are accepted.
   */
  cssVariables: CssVariablesSchema.optional(),
  css_variables: CssVariablesSchema.optional(),
  /** Glob patterns for canonical (source-of-truth) token files */
  canonical: z.array(z.string()).default([]),
  /** Set by zero-config: `files` were found by Buoy, not named by the user. */
  discovered: z.boolean().optional(),
});

// Tailwind source config (for arbitrary value detection)
export const TailwindConfigSchema = z.object({
  enabled: z.boolean().default(true),
  files: z.array(z.string()).default([
    'src/**/*.tsx',
    'src/**/*.jsx',
    'src/**/*.vue',
    'src/**/*.svelte',
    'app/**/*.tsx',
    'app/**/*.jsx',
    'components/**/*.tsx',
    'components/**/*.jsx',
  ]),
  exclude: z.array(z.string()).default(['**/node_modules/**', '**/dist/**', '**/.next/**']),
});

// Sources config
export const SourcesConfigSchema = z.object({
  // JS Frameworks
  react: ReactConfigSchema.optional(),
  nextjs: NextJSConfigSchema.optional(),
  vue: VueConfigSchema.optional(),
  svelte: SvelteConfigSchema.optional(),
  angular: AngularConfigSchema.optional(),
  webcomponent: WebComponentConfigSchema.optional(),
  // Templates
  templates: TemplateConfigSchema.optional(),
  // CSS Frameworks
  tailwind: TailwindConfigSchema.optional(),
  // Design tools
  figma: FigmaConfigSchema.optional(),
  storybook: StorybookConfigSchema.optional(),
  tokens: TokenConfigSchema.optional(),
});

// Shared filter fields for ignore/promote/enforce rules
const DriftRuleFilterFields = {
  type: z.string().optional(),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  file: z.string().optional(),
  component: z.string().optional(),
  token: z.string().optional(),
  value: z.string().optional(),
  /** When the team made this decision, if they recorded it. Not a filter. */
  date: z.string().optional(),
};

// Drift ignore rule — all filter fields optional, multiple = AND
export const DriftIgnoreSchema = z.object({
  ...DriftRuleFilterFields,
  reason: z.string().optional(),
});

// Drift promote rule — elevate severity of matching drifts
export const DriftPromoteSchema = z.object({
  ...DriftRuleFilterFields,
  to: z.enum(['info', 'warning', 'critical']),
  reason: z.string(),
});

// Drift enforce rule — always set matching drifts to critical
export const DriftEnforceSchema = z.object({
  type: z.string().optional(),
  file: z.string().optional(),
  component: z.string().optional(),
  token: z.string().optional(),
  value: z.string().optional(),
  /** When the team made this decision, if they recorded it. Not a filter. */
  date: z.string().optional(),
  reason: z.string(),
});

// Aggregation config for grouping drift signals
export const AggregationConfigSchema = z.object({
  /** Strategy order: value, suggestion, path, entity */
  strategies: z.array(z.enum(['value', 'suggestion', 'path', 'entity'])).default(['value', 'suggestion', 'path', 'entity']),
  /** Minimum signals to form a group */
  minGroupSize: z.number().min(1).default(2),
  /** Path patterns for path-based grouping (e.g., "src/legacy/**") */
  pathPatterns: z.array(z.string()).default([]),
});

// Per-drift-type config
export const DriftTypeConfigSchema = z.object({
  enabled: z.boolean().default(true),
  severity: z.enum(['info', 'warning', 'critical']).optional(),
  minOccurrences: z.number().min(2).optional(),
  matching: z.enum(['exact', 'tight', 'loose']).optional(),
}).passthrough();

// Drift config
export const DriftConfigSchema = z.object({
  /** A bare string is shorthand for a file glob: `- "src/legacy/**"` means `- file: "src/legacy/**"`. */
  ignore: z.array(z.preprocess((rule) => (typeof rule === 'string' ? { file: rule } : rule), DriftIgnoreSchema)).default([]),
  promote: z.array(DriftPromoteSchema).default([]),
  enforce: z.array(DriftEnforceSchema).default([]),
  severity: z.record(z.enum(['info', 'warning', 'critical'])).default({}),
  aggregation: AggregationConfigSchema.default({}),
  types: z.record(DriftTypeConfigSchema).default({}),
  /** Severity threshold for exit code 1 in drift check */
  failOn: z.enum(['info', 'warning', 'critical', 'none']).optional(),
  /** Drift types to exclude from scanning */
  exclude: z.array(z.string()).optional(),
  /**
   * Read the commit that introduced a flagged line: a message like "align
   * icon with label" marks the value as deliberate. Needs full git history;
   * shallow clones skip it. Default true.
   */
  history: z.boolean().optional(),
});

// Claude config
export const ClaudeConfigSchema = z.object({
  enabled: z.boolean().default(false),
  model: z.string().default('claude-sonnet-4-20250514'),
  autoExplain: z
    .object({
      enabled: z.boolean().default(false),
      minSeverity: z.enum(['info', 'warning', 'critical']).default('warning'),
    })
    .optional(),
});

// Project config
export const ProjectConfigSchema = z.object({
  name: z.string(),
  apiEndpoint: z.string().optional(),
});

/**
 * Code-first system definition. These globs identify the code an organization
 * treats as its canonical UI system; everything else is observed as consumer
 * or unmanaged surface area.
 */
export const SystemOwnerSchema = z.object({
  name: z.string(),
  paths: z.array(z.string()).min(1),
});

export const SystemConfigSchema = z.object({
  components: z.array(z.string()).default([]),
  tokens: z.array(z.string()).default([]),
  owners: z.array(SystemOwnerSchema).default([]),
});

// Output config
export const OutputConfigSchema = z.object({
  format: z.enum(['table', 'json', 'markdown']).default('table'),
  colors: z.boolean().default(true),
});

// Health config — CI gating on health score
export const HealthConfigSchema = z.object({
  /** Minimum health score (0-100) — exit code 1 if below */
  failBelow: z.number().min(0).max(100).optional(),
});

// Experimental features config (repeatedPatternDetection is now always-on, kept for backwards compat)
export const ExperimentalConfigSchema = z.object({
  repeatedPatternDetection: z.boolean().optional(),
}).default({});

// Main config schema
export const BuoyConfigSchema = z.object({
  project: ProjectConfigSchema,
  /**
   * Top-level `tokens` block, as the GitHub App reads it. Only css_variables
   * is shared with the CLI; the same .buoy.yaml serves both.
   */
  tokens: z.object({
    css_variables: CssVariablesSchema.optional(),
    cssVariables: CssVariablesSchema.optional(),
  }).passthrough().optional(),
  system: SystemConfigSchema.default({}),
  preset: z.enum(['strict', 'relaxed', 'default']).optional(),
  sources: SourcesConfigSchema.default({}),
  drift: DriftConfigSchema.default({}),
  health: HealthConfigSchema.default({}),
  claude: ClaudeConfigSchema.default({}),
  output: OutputConfigSchema.default({}),
  experimental: ExperimentalConfigSchema.default({}),
});

// Types
export type ComponentSourceConfig = z.infer<typeof ComponentSourceConfigSchema>;
export type ReactConfig = z.infer<typeof ReactConfigSchema>;
export type NextJSConfig = z.infer<typeof NextJSConfigSchema>;
export type VueConfig = z.infer<typeof VueConfigSchema>;
export type SvelteConfig = z.infer<typeof SvelteConfigSchema>;
export type AngularConfig = z.infer<typeof AngularConfigSchema>;
export type WebComponentConfig = z.infer<typeof WebComponentConfigSchema>;
export type TemplateConfig = z.infer<typeof TemplateConfigSchema>;
export type FigmaConfig = z.infer<typeof FigmaConfigSchema>;
export type StorybookConfig = z.infer<typeof StorybookConfigSchema>;
export type TokenConfig = z.infer<typeof TokenConfigSchema>;
export type TailwindConfig = z.infer<typeof TailwindConfigSchema>;
export type SourcesConfig = z.infer<typeof SourcesConfigSchema>;
export type DriftIgnore = z.infer<typeof DriftIgnoreSchema>;
export type DriftPromote = z.infer<typeof DriftPromoteSchema>;
export type DriftEnforce = z.infer<typeof DriftEnforceSchema>;
export type HealthConfig = z.infer<typeof HealthConfigSchema>;
export type AggregationConfig = z.infer<typeof AggregationConfigSchema>;
export type DriftTypeConfig = z.infer<typeof DriftTypeConfigSchema>;
export type DriftConfig = z.infer<typeof DriftConfigSchema>;
export type ClaudeConfig = z.infer<typeof ClaudeConfigSchema>;
export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;
export type SystemOwner = z.infer<typeof SystemOwnerSchema>;
export type SystemConfig = z.infer<typeof SystemConfigSchema>;
export type OutputConfig = z.infer<typeof OutputConfigSchema>;
export type ExperimentalConfig = z.infer<typeof ExperimentalConfigSchema>;
export type BuoyConfig = z.infer<typeof BuoyConfigSchema>;

// Helper to define config (for user-facing config files)
export function defineConfig(config: BuoyConfig): BuoyConfig {
  return BuoyConfigSchema.parse(config);
}
