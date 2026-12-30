import { SignalAwareScanner, ScanResult, ScannerConfig } from "../base/index.js";
import type {
  Component,
  PropDefinition,
  ReactSource,
  HardcodedValue,
} from "@buoy-design/core";
import { createComponentId } from "@buoy-design/core";
import * as ts from "typescript";
import { literalValues, type LiteralValue } from "../signals/extractors/jsx-values.js";
import { readFile } from "fs/promises";
import { relative } from "path";
import {
  createScannerSignalCollector,
  type ScannerSignalCollector,
} from "../signals/scanner-integration.js";
import { groupRepeats } from "../patterns/index.js";

// Patterns for detecting hardcoded values
const COLOR_PATTERNS = [
  /^#[0-9a-fA-F]{3,8}$/, // Hex colors
  /^rgb\s*\(/i, // rgb()
  /^rgba\s*\(/i, // rgba()
  /^hsl\s*\(/i, // hsl()
  /^hsla\s*\(/i, // hsla()
];

// Pattern for buoy-ignore comments
const BUOY_IGNORE_PATTERN = /buoy-ignore|buoy-disable/i;
/** Whether a source file contains any ignore comment, checked once per file. */
const FILES_WITH_IGNORE = new WeakMap<ts.SourceFile, boolean>();

// Known third-party UI primitive library patterns
const PRIMITIVE_LIBRARY_PATTERNS = [
  /^@radix-ui\/react-/,      // @radix-ui/react-dialog, @radix-ui/react-popover, etc.
  /^@ark-ui\//,              // @ark-ui/react, @ark-ui/solid
  /^@headlessui\//,          // @headlessui/react
  /^@floating-ui\//,         // @floating-ui/react
  /^@reach\//,               // @reach/dialog, etc.
  /^react-aria-components$/, // React Aria
  /^@react-aria\//,          // @react-aria/*
  /^@kobalte\//,             // Kobalte (SolidJS but similar pattern)
];

const SPACING_PATTERNS = [
  /^\d+(\.\d+)?(px|rem|em|vh|vw|%)$/, // Numeric with units
];

const FONT_SIZE_PATTERNS = [
  /^\d+(\.\d+)?(px|rem|em|pt)$/, // Font sizes
];

// Style properties that commonly contain design tokens
const STYLE_PROPERTIES: Record<string, HardcodedValue["type"]> = {
  color: "color",
  backgroundColor: "color",
  background: "color",
  borderColor: "color",
  fill: "color",
  stroke: "color",
  padding: "spacing",
  paddingTop: "spacing",
  paddingRight: "spacing",
  paddingBottom: "spacing",
  paddingLeft: "spacing",
  margin: "spacing",
  marginTop: "spacing",
  marginRight: "spacing",
  marginBottom: "spacing",
  marginLeft: "spacing",
  gap: "spacing",
  width: "spacing",
  height: "spacing",
  top: "spacing",
  right: "spacing",
  bottom: "spacing",
  left: "spacing",
  fontSize: "fontSize",
  fontFamily: "fontFamily",
  boxShadow: "shadow",
  textShadow: "shadow",
  border: "border",
  borderWidth: "border",
  borderRadius: "border",
  outline: "border",
};

/** Mantine / Chakra style-prop shorthands written as JSX attributes. */
const STYLE_PROP_ALIASES: Record<string, HardcodedValue["type"]> = {
  c: "color",
  bg: "color",
  bd: "border",
  p: "spacing",
  px: "spacing",
  py: "spacing",
  pt: "spacing",
  pr: "spacing",
  pb: "spacing",
  pl: "spacing",
  m: "spacing",
  mx: "spacing",
  my: "spacing",
  mt: "spacing",
  mr: "spacing",
  mb: "spacing",
  ml: "spacing",
  gap: "spacing",
  fz: "fontSize",
  radius: "border",
  rounded: "border",
};

export interface ReactScannerConfig extends ScannerConfig {
  designSystemPackage?: string;
  componentPatterns?: string[];
  /** Whether to analyze React hooks (default: true) */
  analyzeHooks?: boolean;
}

/**
 * Information about React hook usage
 */
export interface HookUsageInfo {
  /** Name of the hook */
  name: string;
  /** Whether this is a custom hook */
  isCustomHook: boolean;
  /** Number of times this hook is used */
  count: number;
  /** Lines where the hook is used */
  lines: number[];
}

/**
 * React-specific component info
 */
export interface ReactComponentInfo {
  /** Is wrapped in React.memo */
  isMemoized: boolean;
  /** Uses forwardRef */
  usesForwardRef: boolean;
  /** Is lazy loaded (React.lazy) */
  isLazy: boolean;
  /** Hooks used in this component */
  hooks: HookUsageInfo[];
  /** CSS-in-JS library detected (if any) */
  cssInJs?: "styled-components" | "emotion" | "vanilla-extract" | "stitches";
}

/**
 * Extended React scan result with hook analysis
 */
export interface ReactScanResult extends ScanResult<Component> {
  /** Components using React.memo */
  memoizedComponents: Component[];
  /** Components using forwardRef */
  forwardRefComponents: Component[];
  /** Lazy-loaded components */
  lazyComponents: Component[];
  /** All custom hooks found in the codebase */
  customHooks: string[];
  /** Hook usage statistics */
  hookStats: {
    total: number;
    byType: Record<string, number>;
  };
}

export class ReactComponentScanner extends SignalAwareScanner<
  Component,
  ReactScannerConfig
> {
  /** Default file patterns for React components */
  private static readonly DEFAULT_PATTERNS = ["**/*.tsx", "**/*.jsx", "**/*.ts", "**/*.js"];

  async scan(): Promise<ReactScanResult> {
    // Clear signals from previous scan
    this.clearSignals();

    // Use cache if available
    let baseResult: ScanResult<Component>;
    if (this.config.cache) {
      baseResult = await this.runScanWithCache(
        (file) => this.parseFile(file),
        ReactComponentScanner.DEFAULT_PATTERNS,
      );
    } else {
      baseResult = await this.runScan(
        (file) => this.parseFile(file),
        ReactComponentScanner.DEFAULT_PATTERNS,
      );
    }

    // Post-process: detect and mark compound component groups based on shared prefixes
    baseResult.items = this.detectCompoundGroups(baseResult.items);

    // Build React-specific result
    const memoizedComponents = baseResult.items.filter(c =>
      c.metadata.tags?.includes("react-memo")
    );
    const forwardRefComponents = baseResult.items.filter(c =>
      c.metadata.tags?.includes("forward-ref")
    );
    const lazyComponents = baseResult.items.filter(c =>
      c.metadata.tags?.includes("react-lazy")
    );

    // Collect custom hooks
    const customHooks = new Set<string>();
    const hookCounts: Record<string, number> = {};

    for (const comp of baseResult.items) {
      const hooksTag = comp.metadata.tags?.find(t => t.startsWith("hooks:"));
      if (hooksTag) {
        const hooks = hooksTag.replace("hooks:", "").split(",");
        for (const hook of hooks) {
          hookCounts[hook] = (hookCounts[hook] || 0) + 1;
          if (hook.startsWith("use") && !this.isBuiltInHook(hook)) {
            customHooks.add(hook);
          }
        }
      }
    }

    return {
      ...baseResult,
      memoizedComponents,
      forwardRefComponents,
      lazyComponents,
      customHooks: Array.from(customHooks),
      hookStats: {
        total: Object.values(hookCounts).reduce((sum, c) => sum + c, 0),
        byType: hookCounts,
      },
    };
  }

  /**
   * Check if a hook is a built-in React hook
   */
  private isBuiltInHook(name: string): boolean {
    const builtInHooks = [
      "useState", "useEffect", "useContext", "useReducer", "useCallback",
      "useMemo", "useRef", "useImperativeHandle", "useLayoutEffect",
      "useDebugValue", "useDeferredValue", "useTransition", "useId",
      "useSyncExternalStore", "useInsertionEffect",
    ];
    return builtInHooks.includes(name);
  }

  /**
   * Detect compound component groups based on shared prefixes from the same file.
   * e.g., Select, SelectTrigger, SelectContent from select.tsx → group under "Select"
   */
  private detectCompoundGroups(components: Component[]): Component[] {
    // Group components by source file
    const byFile = new Map<string, Component[]>();
    for (const comp of components) {
      if (comp.source.type !== "react") continue;
      const filePath = comp.source.path;
      if (!byFile.has(filePath)) {
        byFile.set(filePath, []);
      }
      byFile.get(filePath)!.push(comp);
    }

    // For each file, detect shared prefix groups
    for (const [_filePath, fileComponents] of byFile) {
      if (fileComponents.length < 2) continue;

      // Skip if already has compound component tags (processed by Object.assign or namespace detection)
      const hasExistingCompound = fileComponents.some(
        (c) =>
          c.metadata.tags?.includes("compound-component") ||
          c.metadata.tags?.includes("compound-component-namespace"),
      );
      if (hasExistingCompound) continue;

      // Find potential root components (shortest names that are prefixes of others)
      const names = fileComponents.map((c) => c.name);
      const potentialRoots = this.findCompoundRoots(names);

      // Mark components with their compound group
      for (const root of potentialRoots) {
        const groupMembers = fileComponents.filter(
          (c) => c.name === root || c.name.startsWith(root),
        );

        // Only create a group if there are at least 2 members (root + 1 sub-component)
        if (groupMembers.length >= 2) {
          for (const member of groupMembers) {
            member.metadata.compoundGroup = root;
            if (member.name === root) {
              member.metadata.isCompoundRoot = true;
            }
          }
        }
      }
    }

    return components;
  }

  /**
   * Find potential compound component roots from a list of names.
   * A root is a name that is a prefix of at least one other name.
   * e.g., ["Select", "SelectTrigger", "SelectContent"] → ["Select"]
   */
  private findCompoundRoots(names: string[]): string[] {
    const roots: string[] = [];
    const sortedNames = [...names].sort((a, b) => a.length - b.length);

    for (const name of sortedNames) {
      // Check if this name is a prefix of any other name
      const hasSubComponents = sortedNames.some(
        (other) =>
          other !== name &&
          other.startsWith(name) &&
          // Ensure it's a proper prefix (next char is uppercase = new word)
          other.length > name.length &&
          /^[A-Z]/.test(other[name.length]!),
      );

      if (hasSubComponents) {
        // Don't add if it's already a sub-component of an existing root
        const isSubOfExisting = roots.some(
          (root) => name.startsWith(root) && name.length > root.length,
        );
        if (!isSubOfExisting) {
          roots.push(name);
        }
      }
    }

    return roots;
  }

  getSourceType(): string {
    return "react";
  }

  /**
   * Check if a name is a hook or factory function pattern that should NOT be counted as a component.
   *
   * Filters:
   * - Hooks: useEffect, useMyCustomHook, UseMyHook (any use* pattern)
   * - Factory functions: createContext, createButton, makeStyles, makeComponent
   * - HOC factories: withAuth, withRouter (when they don't return JSX directly)
   */
  private isHookOrFactoryName(name: string): boolean {
    // Hook patterns: use[A-Z]* (standard React hook convention)
    // Also catch UseMyHook (capitalized) which violates convention but exists
    if (/^use[A-Z]/i.test(name)) {
      return true;
    }

    // Factory function patterns (case-insensitive for first letter)
    // Catches: createButton, CreateButton, makeCard, MakeCard
    if (/^create[A-Z]/i.test(name)) {
      return true;
    }
    if (/^make[A-Z]/i.test(name)) {
      return true;
    }

    // Common non-component exports that look like components
    if (/^get[A-Z]/i.test(name) && !name.endsWith('Component')) {
      return true;
    }

    return false;
  }

  /**
   * Check if a node is at module scope (direct child of SourceFile)
   * This prevents detecting inner components defined inside factory functions
   */
  private isAtModuleScope(node: ts.Node): boolean {
    let current = node.parent;
    while (current) {
      // If we hit a function (arrow, expression, or declaration), we're not at module scope
      if (
        ts.isFunctionDeclaration(current) ||
        ts.isFunctionExpression(current) ||
        ts.isArrowFunction(current) ||
        ts.isMethodDeclaration(current)
      ) {
        return false;
      }
      // If we hit the source file directly, we're at module scope
      if (ts.isSourceFile(current)) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  private async parseFile(filePath: string): Promise<Component[]> {
    const content = await readFile(filePath, "utf-8");
    // Determine script kind based on file extension
    // Use JSX for .js files too since they may contain JSX (common in older React codebases)
    let scriptKind: ts.ScriptKind;
    if (filePath.endsWith(".tsx")) {
      scriptKind = ts.ScriptKind.TSX;
    } else if (filePath.endsWith(".jsx") || filePath.endsWith(".js")) {
      scriptKind = ts.ScriptKind.JSX;
    } else {
      scriptKind = ts.ScriptKind.TS;
    }

    const sourceFile = ts.createSourceFile(
      filePath,
      content,
      ts.ScriptTarget.Latest,
      true,
      scriptKind,
    );

    const components: Component[] = [];
    const relativePath = relative(this.config.projectRoot, filePath);

    // Create signal collector for this file
    const signalCollector = createScannerSignalCollector('react', relativePath);

    // Track compound component namespaces: { "Menu": ["Button", "Item"] }
    const compoundComponents: Map<string, Set<string>> = new Map();
    // Track component references for resolving Object.assign
    const componentNames: Set<string> = new Set();
    // Track namespace imports from known primitive libraries: { "DialogPrimitive": "@radix-ui/react-dialog" }
    const primitiveNamespaces: Map<string, string> = new Map();

    // First pass: collect primitive namespace imports
    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && statement.moduleSpecifier) {
        const moduleSpecifier = (statement.moduleSpecifier as ts.StringLiteral).text;

        // Check if this is a known primitive library
        const isPrimitiveLibrary = PRIMITIVE_LIBRARY_PATTERNS.some(pattern => pattern.test(moduleSpecifier));
        if (!isPrimitiveLibrary) continue;

        const importClause = statement.importClause;
        if (!importClause) continue;

        // Check for namespace import: import * as DialogPrimitive from "@radix-ui/react-dialog"
        if (importClause.namedBindings && ts.isNamespaceImport(importClause.namedBindings)) {
          const namespaceName = importClause.namedBindings.name.getText(sourceFile);
          primitiveNamespaces.set(namespaceName, moduleSpecifier);
        }
      }
    }

    const visit = (node: ts.Node) => {
      // Function declarations: function Button() {}
      // Only detect at module scope to avoid inner components in factories
      if (ts.isFunctionDeclaration(node) && node.name) {
        if (this.isAtModuleScope(node) && this.isReactComponent(node, sourceFile)) {
          const comp = this.extractFunctionComponent(
            node,
            sourceFile,
            relativePath,
            signalCollector,
          );
          if (comp) {
            components.push(comp);
            componentNames.add(comp.name);
          }
        }
      }

      // Variable declarations: const Button = () => {} or const Button = function() {}
      // Only detect at module scope to avoid inner components in factories
      if (ts.isVariableStatement(node) && this.isAtModuleScope(node)) {
        for (const decl of node.declarationList.declarations) {
          if (ts.isIdentifier(decl.name) && decl.initializer) {

            // Check for Object.assign(Component, { ... }) pattern
            const compoundInfo = this.extractCompoundComponentFromObjectAssign(
              decl,
              sourceFile,
              relativePath,
            );
            if (compoundInfo) {
              // Add the namespace component
              components.push(compoundInfo.namespaceComponent);
              componentNames.add(compoundInfo.namespaceComponent.name);
              // Emit signal for namespace component
              signalCollector.collectComponentDef(
                compoundInfo.namespaceComponent.name,
                compoundInfo.namespaceComponent.source.type === 'react'
                  ? compoundInfo.namespaceComponent.source.line || 1
                  : 1,
                { isCompoundNamespace: true },
              );
              // Track sub-components for this namespace
              if (!compoundComponents.has(compoundInfo.namespaceComponent.name)) {
                compoundComponents.set(compoundInfo.namespaceComponent.name, new Set());
              }
              for (const subName of compoundInfo.subComponentNames) {
                compoundComponents.get(compoundInfo.namespaceComponent.name)!.add(subName);
              }
            } else if (this.isReactComponentExpression(decl.initializer, sourceFile, primitiveNamespaces)) {
              const comp = this.extractVariableComponent(
                decl,
                sourceFile,
                relativePath,
                signalCollector,
              );
              if (comp) {
                components.push(comp);
                componentNames.add(comp.name);
              }
            }
          }
        }
      }

      // Namespace export: export * as Accordion from "./namespace"
      // This creates compound component namespaces like Accordion.Root, Accordion.Item
      if (ts.isExportDeclaration(node) && node.exportClause) {
        // Check for namespace export: export * as X from "..."
        if (ts.isNamespaceExport(node.exportClause)) {
          const namespaceName = node.exportClause.name.getText(sourceFile);
          // Only process if uppercase (component naming convention)
          if (/^[A-Z]/.test(namespaceName)) {
            const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
            const source: ReactSource = {
              type: "react",
              path: relativePath,
              exportName: namespaceName,
              line,
            };

            // Create namespace component
            const namespaceComponent: Component = {
              id: createComponentId(source, namespaceName),
              name: namespaceName,
              source,
              props: [],
              variants: [],
              tokens: [],
              dependencies: [],
              metadata: {
                tags: ["compound-component-namespace", "namespace-export"],
              },
              scannedAt: new Date(),
            };
            components.push(namespaceComponent);
            componentNames.add(namespaceName);

            // Emit signal for namespace component
            signalCollector.collectComponentDef(namespaceName, line, {
              isCompoundNamespace: true,
              isNamespaceExport: true,
            });
          }
        }
      }

      // Property assignment: Dialog.Title = DialogTitle
      if (ts.isExpressionStatement(node)) {
        const expr = node.expression;
        if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          const left = expr.left;
          // Check for Component.SubComponent pattern
          if (ts.isPropertyAccessExpression(left)) {
            const objName = left.expression.getText(sourceFile);
            const propName = left.name.getText(sourceFile);

            // Only process if the property name starts with uppercase (sub-component)
            if (/^[A-Z]/.test(propName)) {
              if (!compoundComponents.has(objName)) {
                compoundComponents.set(objName, new Set());
              }
              compoundComponents.get(objName)!.add(propName);
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    ts.forEachChild(sourceFile, visit);

    // Post-process: Add compound sub-components with namespace prefix
    for (const [namespace, subNames] of compoundComponents) {
      for (const subName of subNames) {
        const compoundName = `${namespace}.${subName}`;

        // Find the original component to get its metadata
        const originalComponent = components.find((c) => c.name === subName);

        // Get line from original component's source if it's a React source
        let line = 1;
        if (originalComponent && originalComponent.source.type === "react") {
          line = originalComponent.source.line || 1;
        }
        const source: ReactSource = {
          type: "react",
          path: relativePath,
          exportName: compoundName,
          line,
        };

        // Menu.Item renders Item's own code: its hardcoded values are Item's
        // and are counted there, not again under the alias.
        const { hardcodedValues: _countedOnOriginal, ...originalMetadata } = originalComponent?.metadata || {};
        components.push({
          id: createComponentId(source, compoundName),
          name: compoundName,
          source,
          props: originalComponent?.props || [],
          variants: [],
          tokens: [],
          dependencies: originalComponent?.dependencies || [],
          metadata: {
            tags: ["compound-component"],
            ...originalMetadata,
          },
          scannedAt: new Date(),
        });

        // Emit compound component signal
        signalCollector.collectComponentDef(compoundName, line, {
          isCompound: true,
          namespace,
        });
      }
    }

    // Status maps (`const DOT = { online: '#16a34a' }`) sit outside the
    // component body; attach their colours to the component that reads them.
    this.attachModuleColorMaps(components, sourceFile, signalCollector);

    // Add this file's signals to the aggregator
    this.addSignals(relativePath, signalCollector.getEmitter());

    return components;
  }

  private attachModuleColorMaps(
    components: Component[],
    sourceFile: ts.SourceFile,
    signalCollector?: ScannerSignalCollector,
  ): void {
    const maps = new Map<string, HardcodedValue[]>();
    for (const statement of sourceFile.statements) {
      if (!ts.isVariableStatement(statement) || this.hasIgnoreComment(statement, sourceFile)) continue;
      for (const decl of statement.declarationList.declarations) {
        const literal = decl.initializer ? objectLiteral(decl.initializer) : null;
        if (!ts.isIdentifier(decl.name) || !literal) continue;
        const values: HardcodedValue[] = [];
        for (const prop of literal.properties) {
          if (!ts.isPropertyAssignment(prop) || this.hasIgnoreComment(prop, sourceFile)) continue;
          for (const lit of literalValues(prop.initializer, sourceFile)) {
            if (!this.isHardcodedColor(lit.value)) continue;
            values.push({
              type: "color",
              value: lit.value,
              property: prop.name.getText(sourceFile),
              location: `line ${lit.line}`,
            });
          }
        }
        if (values.length > 0) maps.set(decl.name.text, values);
      }
    }
    if (maps.size === 0) return;
    const used = new Set<string>();
    for (const component of components) {
      const node = componentNode(sourceFile, component.name);
      if (!node || this.hasIgnoreComment(node, sourceFile)) continue;
      const extra: HardcodedValue[] = [];
      for (const [name, values] of maps) {
        if (!referencesIdentifier(node, name)) continue;
        used.add(name);
        extra.push(...values.map((value) => ({ ...value })));
      }
      if (extra.length === 0) continue;
      component.metadata.hardcodedValues = groupRepeats([...(component.metadata.hardcodedValues ?? []), ...extra]);
    }
    // Emit only after a component that is not ignored actually reads the map.
    for (const name of used) {
      for (const value of maps.get(name) ?? []) {
        const line = Number(/(\d+)/.exec(value.location)?.[1] ?? 1);
        signalCollector?.collectFromValue(value.value, "color", line);
      }
    }
  }

  /**
   * Extract compound component from Object.assign(Component, { ... }) pattern
   */
  private extractCompoundComponentFromObjectAssign(
    node: ts.VariableDeclaration,
    sourceFile: ts.SourceFile,
    relativePath: string,
  ): { namespaceComponent: Component; subComponentNames: string[] } | null {
    if (!ts.isIdentifier(node.name)) return null;
    if (!node.initializer) return null;

    // Check for Object.assign call
    if (!ts.isCallExpression(node.initializer)) return null;

    const callExpr = node.initializer;
    const callee = callExpr.expression;

    // Check if it's Object.assign
    if (!ts.isPropertyAccessExpression(callee)) return null;
    if (callee.expression.getText(sourceFile) !== "Object") return null;
    if (callee.name.getText(sourceFile) !== "assign") return null;

    // Need at least 2 arguments: base component and object with sub-components
    if (callExpr.arguments.length < 2) return null;

    const namespaceName = node.name.getText(sourceFile);

    // Check for uppercase first letter
    if (!/^[A-Z]/.test(namespaceName)) return null;

    // Get sub-component names from the object literal (second argument)
    const subComponentNames: string[] = [];
    const secondArg = callExpr.arguments[1] as ts.Expression | undefined;

    if (secondArg && ts.isObjectLiteralExpression(secondArg)) {
      for (const prop of secondArg.properties) {
        if (ts.isPropertyAssignment(prop) || ts.isShorthandPropertyAssignment(prop)) {
          if (prop.name) {
            const propName = prop.name.getText(sourceFile);
            if (propName && /^[A-Z]/.test(propName)) {
              subComponentNames.push(propName);
            }
          }
        }
      }
    }

    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const source: ReactSource = {
      type: "react",
      path: relativePath,
      exportName: namespaceName,
      line,
    };

    const namespaceComponent: Component = {
      id: createComponentId(source, namespaceName),
      name: namespaceName,
      source,
      props: [],
      variants: [],
      tokens: [],
      dependencies: [],
      metadata: {
        tags: ["compound-component-namespace"],
      },
      scannedAt: new Date(),
    };

    return { namespaceComponent, subComponentNames };
  }

  private isReactComponent(
    node: ts.FunctionDeclaration,
    sourceFile: ts.SourceFile,
  ): boolean {
    // Check if function name starts with uppercase (React convention)
    if (!node.name) return false;
    const name = node.name.getText(sourceFile);
    if (!/^[A-Z]/.test(name)) return false;

    // Check if it returns JSX
    if (this.returnsJsx(node)) {
      return true;
    }

    // Check if it has a React-related return type (for .ts files without JSX)
    if (node.type) {
      const returnType = node.type.getText(sourceFile);
      if (
        returnType.includes("ReactNode") ||
        returnType.includes("ReactElement") ||
        returnType.includes("JSX.Element") ||
        returnType.includes("React.FC") ||
        returnType.includes("React.FunctionComponent")
      ) {
        return true;
      }
    }

    return false;
  }

  private isReactComponentExpression(
    node: ts.Expression,
    sourceFile: ts.SourceFile,
    primitiveNamespaces?: Map<string, string>,
  ): boolean {
    // Handle type assertions: const X = forwardRef(...) as SomeType
    // Unwrap the AsExpression to check the inner expression
    if (ts.isAsExpression(node)) {
      return this.isReactComponentExpression(node.expression, sourceFile, primitiveNamespaces);
    }

    // Handle parenthesized expressions: const X = (forwardRef(...))
    if (ts.isParenthesizedExpression(node)) {
      return this.isReactComponentExpression(node.expression, sourceFile, primitiveNamespaces);
    }

    // Handle PropertyAccessExpression for primitive namespace re-exports:
    // e.g., export const Dialog = DialogPrimitive.Root
    // where DialogPrimitive is a namespace import from @radix-ui/react-dialog
    if (ts.isPropertyAccessExpression(node) && primitiveNamespaces) {
      const objectText = node.expression.getText(sourceFile);
      const propertyName = node.name.getText(sourceFile);

      // Check if the object is a known primitive namespace
      if (primitiveNamespaces.has(objectText)) {
        // Only count as component if property starts with uppercase (React component convention)
        if (/^[A-Z]/.test(propertyName)) {
          return true;
        }
      }
    }

    // Arrow function or function expression
    if (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) {
      // Check for JSX first
      if (this.returnsJsx(node)) {
        return true;
      }
      // Check for React-related return type (for .ts files without JSX)
      if (node.type) {
        const returnType = node.type.getText(sourceFile);
        if (
          returnType.includes("ReactNode") ||
          returnType.includes("ReactElement") ||
          returnType.includes("JSX.Element") ||
          returnType.includes("React.FC") ||
          returnType.includes("React.FunctionComponent")
        ) {
          return true;
        }
      }
      return false;
    }

    // Call expressions: forwardRef, memo, factory patterns, etc.
    if (ts.isCallExpression(node)) {
      const callText = node.expression.getText(sourceFile);

      // React.forwardRef or React.memo
      if (
        callText.includes("forwardRef") ||
        callText.includes("memo") ||
        callText.includes("React.forwardRef") ||
        callText.includes("React.memo")
      ) {
        return true;
      }

      // Mantine: polymorphicFactory<T>() pattern and factory<T>() pattern
      if (callText.includes("polymorphicFactory") || callText === "factory") {
        return true;
      }

      // Chakra UI: createRecipeContext() and createSlotRecipeContext() patterns
      // Also check for withContext, withProvider, and withRootProvider patterns commonly used with these
      if (
        callText.includes("createRecipeContext") ||
        callText.includes("createSlotRecipeContext") ||
        callText.includes("withContext") ||
        callText.includes("withProvider") ||
        callText.includes("withRootProvider")
      ) {
        return true;
      }

      // Chakra UI: chakra() styled component factory pattern
      // e.g., export const Center = chakra("div", { ... })
      if (callText === "chakra") {
        return true;
      }

      // shadcn/ui: cva() class-variance-authority pattern
      if (callText === "cva") {
        return true;
      }

      // React.lazy() for code splitting
      if (callText === "lazy" || callText === "React.lazy") {
        return true;
      }

      // styled-components and emotion patterns: styled(), styled.div, etc.
      if (
        callText === "styled" ||
        callText.startsWith("styled.") ||
        callText.includes("styled(")
      ) {
        return true;
      }

      // Generic component creation patterns
      if (
        callText.includes("createComponent") ||
        callText.includes("createStyledComponent") ||
        callText.includes("createBox") ||
        callText.includes("createIcon")
      ) {
        return true;
      }

      // Radix UI and Ark UI patterns
      if (
        callText.includes("Primitive.") ||
        callText.includes("ark.") ||
        callText.includes("Ark.")
      ) {
        return true;
      }
    }

    return false;
  }

  private returnsJsx(
    node: ts.FunctionDeclaration | ts.ArrowFunction | ts.FunctionExpression,
  ): boolean {
    let hasJsx = false;

    const checkNode = (n: ts.Node) => {
      if (
        ts.isJsxElement(n) ||
        ts.isJsxSelfClosingElement(n) ||
        ts.isJsxFragment(n)
      ) {
        hasJsx = true;
        return;
      }
      ts.forEachChild(n, checkNode);
    };

    if (node.body) {
      checkNode(node.body);
    }

    return hasJsx;
  }

  private extractFunctionComponent(
    node: ts.FunctionDeclaration,
    sourceFile: ts.SourceFile,
    relativePath: string,
    signalCollector: ScannerSignalCollector,
  ): Component | null {
    if (!node.name) return null;

    const name = node.name.getText(sourceFile);

    // Filter out hooks and factory functions
    if (this.isHookOrFactoryName(name)) return null;

    const props = this.extractProps(node.parameters, sourceFile);
    const line =
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1;

    const source: ReactSource = {
      type: "react",
      path: relativePath,
      exportName: name,
      line,
    };

    const hardcodedValues = this.extractHardcodedValues(node, sourceFile, signalCollector);
    const dependencies = this.extractDependencies(node, sourceFile, signalCollector);

    // Emit component definition signal
    signalCollector.collectComponentDef(name, line, {
      propsCount: props.length,
      hasHardcodedValues: hardcodedValues.length > 0,
      dependencyCount: dependencies.length,
    });

    return {
      id: createComponentId(source, name),
      name,
      source,
      props,
      variants: [],
      tokens: [],
      dependencies,
      metadata: {
        deprecated: this.hasDeprecatedTag(node, sourceFile),
        tags: this.extractTags(node, sourceFile),
        hardcodedValues:
          hardcodedValues.length > 0 ? hardcodedValues : undefined,
      },
      scannedAt: new Date(),
    };
  }

  private extractVariableComponent(
    node: ts.VariableDeclaration,
    sourceFile: ts.SourceFile,
    relativePath: string,
    signalCollector: ScannerSignalCollector,
  ): Component | null {
    if (!ts.isIdentifier(node.name)) return null;

    const name = node.name.getText(sourceFile);

    // Check for uppercase first letter
    if (!/^[A-Z]/.test(name)) return null;

    // Filter out hooks and factory functions (even with uppercase first letter)
    if (this.isHookOrFactoryName(name)) return null;

    const line =
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1;

    const source: ReactSource = {
      type: "react",
      path: relativePath,
      exportName: name,
      line,
    };

    let props: PropDefinition[] = [];
    const init = node.initializer;

    if (init && (ts.isArrowFunction(init) || ts.isFunctionExpression(init))) {
      props = this.extractProps(init.parameters, sourceFile);
    }

    const hardcodedValues = this.extractHardcodedValues(node, sourceFile, signalCollector);
    // Arrow/function-expression components render children too (was always []).
    const dependencies = this.extractDependencies(node, sourceFile, signalCollector);

    // Emit component definition signal
    signalCollector.collectComponentDef(name, line, {
      propsCount: props.length,
      hasHardcodedValues: hardcodedValues.length > 0,
    });

    return {
      id: createComponentId(source, name),
      name,
      source,
      props,
      variants: [],
      tokens: [],
      dependencies,
      metadata: {
        tags: [],
        hardcodedValues:
          hardcodedValues.length > 0 ? hardcodedValues : undefined,
      },
      scannedAt: new Date(),
    };
  }

  private extractProps(
    parameters: ts.NodeArray<ts.ParameterDeclaration>,
    sourceFile: ts.SourceFile,
  ): PropDefinition[] {
    const props: PropDefinition[] = [];

    // Usually the first parameter is props
    const propsParam = parameters[0];
    if (!propsParam) return props;

    // Check for destructured props or typed props
    const typeNode = propsParam.type;

    if (typeNode && ts.isTypeLiteralNode(typeNode)) {
      for (const member of typeNode.members) {
        if (ts.isPropertySignature(member) && member.name) {
          props.push({
            name: member.name.getText(sourceFile),
            type: member.type ? member.type.getText(sourceFile) : "unknown",
            required: !member.questionToken,
          });
        }
      }
    } else if (typeNode && ts.isTypeReferenceNode(typeNode)) {
      // Reference to an interface/type - we just note the type name
      props.push({
        name: "props",
        type: typeNode.getText(sourceFile),
        required: true,
      });
    }

    // Handle destructured props: ({ onClick, disabled })
    if (ts.isObjectBindingPattern(propsParam.name)) {
      for (const element of propsParam.name.elements) {
        if (ts.isBindingElement(element) && ts.isIdentifier(element.name)) {
          props.push({
            name: element.name.getText(sourceFile),
            type: "unknown",
            required: !element.initializer,
            defaultValue: element.initializer
              ? element.initializer.getText(sourceFile)
              : undefined,
          });
        }
      }
    }

    return props;
  }

  private extractDependencies(
    node: ts.Node,
    sourceFile: ts.SourceFile,
    signalCollector?: ScannerSignalCollector,
  ): string[] {
    const deps: Set<string> = new Set();

    const visit = (n: ts.Node) => {
      // Find JSX elements that reference other components
      if (ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) {
        const tagName = n.tagName.getText(sourceFile);
        // Only include PascalCase names (components, not HTML elements)
        if (/^[A-Z]/.test(tagName)) {
          deps.add(tagName);
          // Emit component usage signal
          if (signalCollector) {
            const line = sourceFile.getLineAndCharacterOfPosition(n.getStart(sourceFile)).line + 1;
            signalCollector.collectComponentUsage(tagName, line);
          }
        }
      }
      ts.forEachChild(n, visit);
    };

    visit(node);
    return Array.from(deps);
  }

  private hasDeprecatedTag(node: ts.Node, sourceFile: ts.SourceFile): boolean {
    const jsDocs = ts.getJSDocTags(node);
    return jsDocs.some(
      (tag) => tag.tagName.getText(sourceFile) === "deprecated",
    );
  }

  private extractTags(node: ts.Node, sourceFile: ts.SourceFile): string[] {
    const tags: string[] = [];
    const jsDocs = ts.getJSDocTags(node);

    for (const tag of jsDocs) {
      const tagName = tag.tagName.getText(sourceFile);
      if (tagName !== "param" && tagName !== "returns" && tagName !== "type") {
        tags.push(tagName);
      }
    }

    // Detect hooks used in the component
    if (this.config.analyzeHooks !== false) {
      const hooks = this.detectHooksInNode(node, sourceFile);
      if (hooks.length > 0) {
        tags.push(`hooks:${hooks.join(",")}`);
      }
    }

    // Detect React patterns (memo, forwardRef, lazy)
    const patterns = this.detectReactPatterns(node, sourceFile);
    tags.push(...patterns);

    return tags;
  }

  /**
   * Detect hooks used in a component body
   */
  private detectHooksInNode(node: ts.Node, sourceFile: ts.SourceFile): string[] {
    const hooks: Set<string> = new Set();

    const visit = (n: ts.Node) => {
      if (ts.isCallExpression(n)) {
        const callText = n.expression.getText(sourceFile);

        // Direct hook calls: useState(), useEffect(), etc.
        if (/^use[A-Z]/.test(callText)) {
          hooks.add(callText);
        }

        // React.useState(), React.useEffect(), etc.
        if (ts.isPropertyAccessExpression(n.expression)) {
          const propName = n.expression.name.getText(sourceFile);
          if (/^use[A-Z]/.test(propName)) {
            hooks.add(propName);
          }
        }
      }

      ts.forEachChild(n, visit);
    };

    // Only traverse the body of the function, not the entire node
    const body = this.getFunctionBody(node);
    if (body) {
      ts.forEachChild(body, visit);
    }

    return Array.from(hooks).sort();
  }

  /**
   * Get the function body from a node
   */
  private getFunctionBody(node: ts.Node): ts.Node | null {
    if (ts.isFunctionDeclaration(node) && node.body) {
      return node.body;
    }
    if (ts.isArrowFunction(node)) {
      return node.body;
    }
    if (ts.isFunctionExpression(node) && node.body) {
      return node.body;
    }
    // For variable declarations, get the initializer
    if (ts.isVariableDeclaration(node) && node.initializer) {
      if (ts.isArrowFunction(node.initializer)) {
        return node.initializer.body;
      }
      if (ts.isFunctionExpression(node.initializer) && node.initializer.body) {
        return node.initializer.body;
      }
    }
    return null;
  }

  /**
   * Detect React patterns like memo, forwardRef, lazy
   */
  private detectReactPatterns(node: ts.Node, sourceFile: ts.SourceFile): string[] {
    const patterns: string[] = [];

    // For variable declarations, check the initializer
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const initText = node.initializer.getText(sourceFile);

      // React.memo or memo()
      if (/(?:React\.)?memo\s*\(/.test(initText)) {
        patterns.push("react-memo");
      }

      // React.forwardRef or forwardRef()
      if (/(?:React\.)?forwardRef\s*\(/.test(initText)) {
        patterns.push("forward-ref");
      }

      // React.lazy or lazy()
      if (/(?:React\.)?lazy\s*\(/.test(initText)) {
        patterns.push("react-lazy");
      }

      // styled-components
      if (/styled\s*\(|styled\.\w+/.test(initText)) {
        patterns.push("styled-component");
      }

      // Emotion
      if (/css\s*`|styled\s*\(/.test(initText) && /@emotion/.test(sourceFile.getFullText())) {
        patterns.push("emotion");
      }
    }

    return patterns;
  }

  /**
   * Check if a node has a buoy-ignore comment on the same line or preceding line
   */
  private hasIgnoreComment(node: ts.Node, sourceFile: ts.SourceFile): boolean {
    const fullText = sourceFile.getFullText();
    // Called for every AST node: never split the whole file here (that was
    // O(nodes x file size) and dominated scans of large repos).
    let fileHasIgnore = FILES_WITH_IGNORE.get(sourceFile);
    if (fileHasIgnore === undefined) {
      fileHasIgnore = BUOY_IGNORE_PATTERN.test(fullText);
      FILES_WITH_IGNORE.set(sourceFile, fileHasIgnore);
    }
    if (!fileHasIgnore) return false;

    const nodeStart = node.getStart(sourceFile);
    const lineNumber = sourceFile.getLineAndCharacterOfPosition(nodeStart).line;
    const lineStarts = sourceFile.getLineStarts();
    const lineText = (line: number): string =>
      line < 0 || line >= lineStarts.length
        ? ''
        : fullText.slice(lineStarts[line], lineStarts[line + 1] ?? fullText.length);
    const currentLine = lineText(lineNumber);
    const previousLine = lineText(lineNumber - 1);

    // Check for buoy-ignore comment
    return BUOY_IGNORE_PATTERN.test(currentLine) || BUOY_IGNORE_PATTERN.test(previousLine);
  }

  private extractHardcodedValues(
    node: ts.Node,
    sourceFile: ts.SourceFile,
    signalCollector?: ScannerSignalCollector,
  ): HardcodedValue[] {
    const hardcoded: HardcodedValue[] = [];

    const visit = (n: ts.Node) => {
      // Skip if node has buoy-ignore comment
      if (this.hasIgnoreComment(n, sourceFile)) {
        return;
      }

      // Check JSX attributes for style prop
      if (ts.isJsxAttribute(n)) {
        const attrName = n.name.getText(sourceFile);

        // The element the attribute sits on: style={{...}} and color="..."
        // on the same element are one visual pair; siblings are not.
        const elementId = `el@${n.parent.parent.getStart(sourceFile)}`;

        // style={{ color: '#fff', padding: '8px' }}
        if (attrName === "style" && n.initializer) {
          const styleValues = this.extractStyleObjectValues(
            n.initializer,
            sourceFile,
            signalCollector,
            elementId,
          );
          hardcoded.push(...styleValues);
        }

        // Direct color/size props like color="#fff" or size={16}. Short
        // Mantine/Chakra aliases (c, p, fz, radius) apply only in files that
        // import those libraries, so a custom `p` prop is left alone.
        const styleSystem = /@mantine\/|@chakra-ui\//.test(sourceFile.text);
        const shortAlias = STYLE_PROP_ALIASES[attrName];
        const aliasType = shortAlias && (attrName === "bg" || styleSystem) ? shortAlias : undefined;
        let handledAlias = false;
        if (
          aliasType ||
          ["color", "backgroundColor", "fill", "stroke"].includes(attrName)
        ) {
          handledAlias = true;
          const valueType = aliasType ?? "color";
          const signalProperty = SIGNAL_PROPERTY[attrName] ?? attrName;
          for (const lit of this.getJsxAttributeValues(n, sourceFile)) {
            const value = lit.numeric && valueType !== "color" ? `${lit.value}px` : lit.value;
            if (valueType !== "color" && isZeroLength(value)) continue;
            // `bd="1px solid #fafaf8"` is a border shorthand: the colour sits
            // inside the string, the same way `border` does in a style object.
            if (valueType === "border" && !isWholeColor(value) && !this.isHardcodedSpacing(value)) {
              for (const color of colorsInValue(value)) {
                hardcoded.push({
                  type: "color",
                  value: color,
                  property: attrName,
                  location: `line ${lit.line}`,
                  elements: [elementId],
                });
                signalCollector?.collectFromValue(color, signalProperty, lit.line);
              }
              continue;
            }
            if (valueType === "color") {
              if (!this.isHardcodedColor(value)) continue;
            } else if (valueType === "border") {
              if (!this.isHardcodedSpacing(value) && !this.isHardcodedColor(value)) continue;
            } else if (!this.isHardcodedSpacing(value)) {
              continue;
            }
            hardcoded.push({
              type: valueType === "border" && this.isHardcodedSpacing(value) ? "border" : valueType === "border" ? "color" : valueType,
              value,
              property: attrName,
              location: `line ${lit.line}`,
              elements: [elementId],
            });
            signalCollector?.collectFromValue(value, signalProperty, lit.line);
          }
        }

        // Size props. Skip names the alias branch already recorded.
        if (
          !handledAlias &&
          ["size", "width", "height", "padding", "margin", "gap"].includes(
            attrName,
          )
        ) {
          for (const lit of this.getJsxAttributeValues(n, sourceFile)) {
            const value = lit.numeric ? `${lit.value}px` : lit.value;
            if (!this.isHardcodedSpacing(value)) continue;
            hardcoded.push({
              type: "spacing",
              value,
              property: attrName,
              location: `line ${lit.line}`,
            });
            signalCollector?.collectFromValue(value, attrName, lit.line);
          }
        }
      }

      ts.forEachChild(n, visit);
    };

    visit(node);

    // One record per property and value, with every element and place
    // (two <span style={{color: "#123456"}}> are two hardcoded values).
    return groupRepeats(hardcoded);
  }

  private extractStyleObjectValues(
    initializer: ts.JsxAttributeValue,
    sourceFile: ts.SourceFile,
    signalCollector?: ScannerSignalCollector,
    elementId?: string,
  ): HardcodedValue[] {
    const values: HardcodedValue[] = [];

    const processObject = (obj: ts.ObjectLiteralExpression) => {
      for (const prop of obj.properties) {
        if (ts.isPropertyAssignment(prop) && prop.name) {
          const propName = prop.name.getText(sourceFile);
          const valueType = STYLE_PROPERTIES[propName];

          if (valueType && prop.initializer) {
            // Every value the expression can take: ternary and &&/|| branches, template parts.
            for (const lit of literalValues(prop.initializer, sourceFile)) {
              const value = lit.numeric && (valueType === "spacing" || valueType === "fontSize" || valueType === "border")
                ? `${lit.value}px`
                : lit.value;
              if (valueType !== "color" && valueType !== "shadow" && isZeroLength(value)) continue;
              // Shorthand values (`2px solid #fafaf8`) carry a colour the
              // whole-string check would miss.
              if ((valueType === "border" || valueType === "shadow") && !isWholeColor(value)) {
                for (const color of colorsInValue(value)) {
                  values.push({
                    type: "color",
                    value: color,
                    property: propName,
                    location: `line ${lit.line}`,
                    ...(elementId ? { elements: [elementId] } : {}),
                  });
                  signalCollector?.collectFromValue(color, propName, lit.line);
                }
              }
              if (valueType === "border" && /radius/i.test(propName)) {
                if (!this.isHardcodedSpacing(value)) continue;
                values.push({
                  type: "border",
                  value,
                  property: propName,
                  location: `line ${lit.line}`,
                  ...(elementId ? { elements: [elementId] } : {}),
                });
                signalCollector?.collectFromValue(value, propName, lit.line);
                continue;
              }
              if (!this.isHardcodedValue(value, valueType)) continue;
              values.push({
                type: valueType,
                value,
                property: propName,
                location: `line ${lit.line}`,
                ...(elementId ? { elements: [elementId] } : {}),
              });
              signalCollector?.collectFromValue(value, propName, lit.line);
            }
          }
        }
      }
    };

    // style={{ ... }}
    if (ts.isJsxExpression(initializer) && initializer.expression) {
      if (ts.isObjectLiteralExpression(initializer.expression)) {
        processObject(initializer.expression);
      }
    }

    return values;
  }

  private getJsxAttributeValues(
    attr: ts.JsxAttribute,
    sourceFile: ts.SourceFile,
  ): LiteralValue[] {
    if (!attr.initializer) return [];

    // color="red" or color="#fff"
    if (ts.isStringLiteral(attr.initializer)) {
      const line = sourceFile.getLineAndCharacterOfPosition(attr.initializer.getStart(sourceFile)).line + 1;
      return [{ value: attr.initializer.text, line, numeric: false }];
    }

    // color={...}, including color={isError ? '#dc2626' : '#16a34a'}
    if (ts.isJsxExpression(attr.initializer) && attr.initializer.expression) {
      return literalValues(attr.initializer.expression, sourceFile);
    }

    return [];
  }

  private isHardcodedValue(
    value: string,
    type: HardcodedValue["type"],
  ): boolean {
    // Skip CSS variables and token references
    if (
      value.includes("var(--") ||
      value.includes("theme.") ||
      value.includes("tokens.")
    ) {
      return false;
    }

    switch (type) {
      case "color":
        return this.isHardcodedColor(value);
      case "spacing":
      case "fontSize":
        return this.isHardcodedSpacing(value);
      case "fontFamily":
        // Font families are often hardcoded, only flag if it's a system font
        return !value.includes("var(--") && !value.includes("inherit");
      default:
        return false;
    }
  }

  private isHardcodedColor(value: string): boolean {
    // Skip CSS variables and token references
    if (
      value.includes("var(--") ||
      value.includes("theme.") ||
      value.includes("tokens.")
    ) {
      return false;
    }
    // Skip named colors that might be intentional (inherit, transparent, currentColor)
    if (
      ["inherit", "transparent", "currentColor", "initial", "unset"].includes(
        value,
      )
    ) {
      return false;
    }
    return COLOR_PATTERNS.some((p) => p.test(value));
  }

  private isHardcodedSpacing(value: string): boolean {
    // Skip CSS variables and token references
    if (
      value.includes("var(--") ||
      value.includes("theme.") ||
      value.includes("tokens.")
    ) {
      return false;
    }
    // Skip common non-token values
    if (["auto", "inherit", "0", "100%", "50%"].includes(value)) {
      return false;
    }
    return (
      SPACING_PATTERNS.some((p) => p.test(value)) ||
      FONT_SIZE_PATTERNS.some((p) => p.test(value))
    );
  }
}

const SIGNAL_PROPERTY: Record<string, string> = {
  c: "color",
  bg: "backgroundColor",
  bd: "border",
  fz: "fontSize",
  radius: "borderRadius",
  rounded: "borderRadius",
  p: "padding",
  px: "padding",
  py: "padding",
  pt: "paddingTop",
  pr: "paddingRight",
  pb: "paddingBottom",
  pl: "paddingLeft",
  m: "margin",
  mx: "margin",
  my: "margin",
  mt: "marginTop",
  mr: "marginRight",
  mb: "marginBottom",
  ml: "marginLeft",
};

function isZeroLength(value: string): boolean {
  return /^-?0(?:\.0+)?(?:px|rem|em)?$/.test(value.trim());
}

function isWholeColor(value: string): boolean {
  return /^(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\)|hsla?\([^)]*\)|oklch\([^)]*\))$/i.test(value.trim());
}

/** Hex / functional colours written inside a shorthand (`2px solid #fff`). */
function colorsInValue(value: string): string[] {
  if (isWholeColor(value)) return [];
  // A token reference, including its fallback (`var(--border, #fff)`), is not
  // a hardcoded colour. Nested functions such as `rgba(var(--rgb), 0.1)` are
  // not colours either.
  const colors: string[] = [];
  // Judge colour functions on the original text. Stripping `var(...)` first
  // turns `rgba(var(--shadow-rgb), 0.1)` into `rgba( , 0.1)`.
  const withoutTokens = stripCalls(value, /^(?:var|url)$/i);
  const fn = /\b(?:rgba?|hsla?|oklch)\(/gi;
  let found: RegExpExecArray | null;
  // Search the original text so `rgba(var(--rgb), 0.1)` still contains `var`.
  // Skip a colour that sits inside a `var()` fallback or a `url()`.
  while ((found = fn.exec(value)) !== null) {
    const end = closingParen(value, found.index + found[0].length - 1);
    if (end < 0) continue;
    const call = value.slice(found.index, end + 1);
    if (/\bvar\s*\(/i.test(call) || insideTokenCall(value, found.index)) {
      fn.lastIndex = end + 1;
      continue;
    }
    colors.push(call);
    fn.lastIndex = end + 1;
  }
  const hex = /#[0-9a-fA-F]{3,8}\b/g;
  for (const match of withoutTokens.matchAll(hex)) colors.push(match[0]!);
  return colors;
}

function insideTokenCall(value: string, index: number): boolean {
  const opener = /\b(?:var|url)\s*\(/gi;
  let found: RegExpExecArray | null;
  while ((found = opener.exec(value)) !== null) {
    const open = found.index + found[0].length - 1;
    const end = closingParen(value, open);
    if (end < 0) return false;
    if (index > open && index < end) return true;
    opener.lastIndex = end + 1;
  }
  return false;
}

function stripCalls(value: string, names: RegExp): string {
  let out = "";
  for (let i = 0; i < value.length; i++) {
    const rest = value.slice(i);
    const call = /^([a-z-]+)\(/i.exec(rest);
    if (call && names.test(call[1]!)) {
      const end = closingParen(value, i + call[0].length - 1);
      if (end < 0) break;
      out += " ";
      i = end;
      continue;
    }
    out += value[i];
  }
  return out;
}

function closingParen(value: string, open: number): number {
  let depth = 0;
  for (let i = open; i < value.length; i++) {
    if (value[i] === "(") depth++;
    else if (value[i] === ")") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function componentNode(sourceFile: ts.SourceFile, name: string): ts.Node | undefined {
  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === name) return statement;
    if (ts.isVariableStatement(statement)) {
      for (const decl of statement.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === name) return statement;
      }
    }
  }
  return undefined;
}

function objectLiteral(expression: ts.Expression): ts.ObjectLiteralExpression | null {
  let current: ts.Expression = expression;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isTypeAssertionExpression(current)
  ) {
    current = current.expression;
  }
  return ts.isObjectLiteralExpression(current) ? current : null;
}

function referencesIdentifier(node: ts.Node, name: string): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isIdentifier(n) && n.text === name && isValueReference(n) && !shadowedInside(n, node) && usedAsStyle(n, node)) found = true;
    ts.forEachChild(n, visit);
  };
  visit(node);
  return found;
}

/** A parameter or local `const DOT` hides the module map of the same name. */
function shadowedInside(id: ts.Identifier, boundary: ts.Node): boolean {
  let current: ts.Node | undefined = id.parent;
  while (current) {
    if (declaresBinding(current, id.text)) return true;
    if (current === boundary) return false;
    current = current.parent;
  }
  return false;
}

function declaresBinding(node: ts.Node, name: string): boolean {
  if (ts.isFunctionLike(node)) {
    return node.parameters.some((parameter) => bindingHas(parameter.name, name));
  }
  if (ts.isBlock(node) || ts.isSourceFile(node) || ts.isModuleBlock(node)) {
    return node.statements.some((statement) =>
      ts.isVariableStatement(statement) && statement.declarationList.declarations.some((decl) => bindingHas(decl.name, name)),
    );
  }
  return false;
}

function bindingHas(binding: ts.BindingName, name: string): boolean {
  if (ts.isIdentifier(binding)) return binding.text === name;
  return binding.elements.some((element) => !ts.isOmittedExpression(element) && bindingHas(element.name, name));
}

const STYLE_USE = new Set([
  "style", "sx", "color", "background", "backgroundColor", "borderColor", "fill", "stroke",
  "c", "bg", "bd", "border", "outline", "boxShadow",
]);

/** Map colours count only when they style something, not when they are rendered as text. */
function usedAsStyle(id: ts.Identifier, boundary: ts.Node): boolean {
  let current: ts.Node | undefined = id.parent;
  while (current && current !== boundary) {
    if (ts.isJsxAttribute(current) && ts.isIdentifier(current.name) && STYLE_USE.has(current.name.text)) return true;
    current = current.parent;
  }
  return false;
}

/** True when `name` is read as a value, not written as a prop, property, or binding. */
function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
  if (ts.isParameter(parent) && parent.name === node) return false;
  if (ts.isJsxAttribute(parent) && parent.name === node) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return false;
  if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
  if (ts.isPropertySignature(parent) && parent.name === node) return false;
  if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
  if (ts.isBindingElement(parent) && parent.name === node) return false;
  if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
  return true;
}
