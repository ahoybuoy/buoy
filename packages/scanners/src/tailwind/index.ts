export { TailwindScanner, type TailwindScannerConfig, type TailwindScanResult, type SemanticToken, type ApplyDirectiveUsage } from './scanner.js';
export { TailwindConfigParser, type TailwindTheme, type ParsedTailwindConfig } from './config-parser.js';
export { ArbitraryValueDetector, rewriteArbitraryClassWithVar, type ArbitraryValue, type ArbitraryDetectorConfig, type ArbitraryValueJudge, type TailwindDesignToken } from './arbitrary-detector.js';

export { exactTailwindClass, classValue, type ClassValue, themeColorMap, themeSizeMap, normalizeHexColor as normalizeTailwindHex } from './exact-class.js';
