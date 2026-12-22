// Base
export { Scanner, type ScannerConfig, type ScanResult, type ScanError, type ScanStats } from './base/index.js';

// Style extractors
export * from './extractors/index.js';

// Git/local scanners
export { ReactComponentScanner, type ReactScannerConfig } from './git/index.js';
export { VueComponentScanner, type VueScannerConfig } from './git/index.js';
export { SvelteComponentScanner, type SvelteScannerConfig } from './git/index.js';
export { AngularComponentScanner, type AngularScannerConfig } from './git/index.js';
export { WebComponentScanner, type WebComponentScannerConfig } from './git/index.js';
export { TokenScanner, type TokenScannerConfig } from './git/index.js';
export { templateTypeForFile } from './git/index.js';

// Figma scanner
export { FigmaClient, FigmaComponentScanner, type FigmaScannerConfig } from './figma/index.js';

// Storybook scanner
export { StorybookScanner, type StorybookScannerConfig } from './storybook/index.js';

// Tailwind scanner
export { TailwindScanner, TailwindConfigParser, ArbitraryValueDetector, rewriteArbitraryClassWithVar, exactTailwindClass, classValue } from './tailwind/index.js';
export type { ClassValue } from './tailwind/index.js';
export type { TailwindScannerConfig, TailwindScanResult, TailwindTheme, ArbitraryValue, SemanticToken } from './tailwind/index.js';

// CSS analyzer
export { CssScanner, analyzeCss, mergeAnalyses } from './css/index.js';
export type { CssScannerOptions, CssScanResult, CssAnalysis, ColorValue, SpacingValue, FontValue } from './css/index.js';

// Plugin adapter
export { createPluginFromScanner } from './plugin-adapter.js';

// Cache (Incremental Scanning)
export { ScanCache, withCache, withOptionalCache, type ScanCacheData, type FileCacheEntry, type CacheCheckResult, type CacheOptions, type WithCacheOptions, type WithCacheResult, CACHE_VERSION } from './cache/index.js';

// Design System Library Detection
export {
  detectDesignSystemLibraries,
  DESIGN_SYSTEM_LIBRARIES,
  type DesignSystemLibrary,
  type LibraryDetectionResult,
} from './design-systems/index.js';

// Signals (Pattern Mining Engine)
export {
  // Types
  type RawSignal,
  type SignalType,
  type SignalContext,
  type SourceLocation,
  type FileType,
  type Framework,
  type Scope,
  RawSignalSchema,
  SignalTypeSchema,
  createSignalId,
  // Emitter
  type SignalEmitter,
  createSignalEmitter,
  // Aggregator
  type SignalAggregator,
  type SignalStats,
  createSignalAggregator,
  // Extractors (value-level)
  extractColorSignals,
  extractSpacingSignals,
  extractFontSizeSignals,
  extractFontFamilySignals,
  extractFontWeightSignals,
  extractRadiusSignals,
  extractShadowSignals,
  extractZIndexSignals,
  // Extractors (file-level)
  extractBreakpointSignals,
  extractSizingSignals,
  extractInlineStyleSignals,
  extractArbitraryValueSignals,
  // Extractors (new: opacity, motion, border, typography extensions)
  extractOpacitySignals,
  extractDurationSignals,
  extractEasingSignals,
  extractTransitionShorthandSignals,
  extractBorderWidthSignals,
  extractLineHeightSignals,
  extractLetterSpacingSignals,
  // JSX/TSX literal values through the AST (ternaries, &&/||, templates, cn())
  literalValues,
  collectJsxDeclaredValues,
  collectArbitraryClasses,
  type LiteralValue,
  type JsxDeclaredValue,
  type ArbitraryClassMatch,
} from './signals/index.js';
