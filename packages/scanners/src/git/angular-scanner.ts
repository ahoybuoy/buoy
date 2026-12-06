import { SignalAwareScanner, ScanResult, ScannerConfig } from "../base/index.js";
import type { Component, PropDefinition, HardcodedValue } from "@buoy-design/core";
import { createComponentId } from "@buoy-design/core";
import * as ts from "typescript";
import { readFileSync } from "fs";
import { relative, dirname } from "path";
import {
  createScannerSignalCollector,
  type ScannerSignalCollector,
} from "../signals/scanner-integration.js";
import { elementAt, getHardcodedValueType, groupRepeats, lineAt, valueStart } from "../patterns/index.js";

/** Extended PropDefinition with deprecated field for Angular scanner */
interface ExtendedPropDefinition extends PropDefinition {
  deprecated?: boolean;
}

export interface AngularScannerConfig extends ScannerConfig {
  designSystemPackage?: string;
  /** Path to Angular Material theme file for theme override detection */
  materialTheme?: string;
  /** Whether to analyze NgModules (default: true) */
  analyzeModules?: boolean;
}

/**
 * NgModule information
 */
export interface NgModuleInfo {
  /** Module class name */
  name: string;
  /** Source file path */
  path: string;
  /** Line number where module is defined */
  line: number;
  /** Components declared in this module */
  declarations: string[];
  /** Modules imported by this module */
  imports: string[];
  /** Components/modules exported from this module */
  exports: string[];
  /** Providers in this module */
  providers: string[];
  /** Whether this is a feature module */
  isFeatureModule?: boolean;
}

/**
 * Extended Angular scan result with NgModule analysis
 */
export interface AngularScanResult extends ScanResult<Component> {
  /** NgModules found in the codebase */
  modules: NgModuleInfo[];
  /** Standalone components (Angular 14+) */
  standaloneComponents: Component[];
  /** Module-based components */
  moduleComponents: Component[];
  /** Angular Material theme overrides detected */
  materialOverrides: MaterialOverride[];
}

/**
 * Angular Material theme override
 */
export interface MaterialOverride {
  /** File where override was found */
  file: string;
  /** Line number */
  line: number;
  /** Type of override */
  type: "color" | "typography" | "spacing" | "component-style";
  /** The overridden value */
  value: string;
  /** The CSS property or mixin being overridden */
  property: string;
}

interface AngularSource {
  type: "angular";
  path: string;
  exportName: string;
  selector: string;
  selectors?: string[];
  line: number;
  exportAs?: string;
}

export class AngularComponentScanner extends SignalAwareScanner<
  Component,
  AngularScannerConfig
> {
  /**
   * Default file patterns for Angular components.
   * Includes both standard *.component.ts and any *.ts files to catch
   * Angular Material-style naming (e.g., button.ts, tab.ts)
   */
  private static readonly DEFAULT_PATTERNS = ["**/*.ts"];

  async scan(): Promise<AngularScanResult> {
    // Clear signals from previous scan
    this.clearSignals();

    let baseResult: ScanResult<Component>;

    // Use cache if available
    if (this.config.cache) {
      baseResult = await this.runScanWithCache(
        (file) => this.parseFile(file),
        AngularComponentScanner.DEFAULT_PATTERNS,
      );
    } else {
      baseResult = await this.runScan(
        (file) => this.parseFile(file),
        AngularComponentScanner.DEFAULT_PATTERNS,
      );
    }

    // Post-process: detect and mark compound component groups based on shared selector prefixes
    baseResult.items = this.detectCompoundGroups(baseResult.items);

    // Analyze NgModules
    const modules = this.config.analyzeModules !== false ? await this.analyzeNgModules() : [];

    // Categorize components as standalone or module-based
    const standaloneComponents = baseResult.items.filter(c => c.metadata.tags?.includes("standalone"));
    const moduleComponents = baseResult.items.filter(c => !c.metadata.tags?.includes("standalone"));

    // Analyze Angular Material theme overrides
    const materialOverrides = this.config.materialTheme ? await this.analyzeMaterialTheme() : [];

    return {
      ...baseResult,
      modules,
      standaloneComponents,
      moduleComponents,
      materialOverrides,
    };
  }

  getSourceType(): string {
    return "angular";
  }

  private async parseFile(filePath: string): Promise<Component[]> {
    try {
      const content = readFileSync(filePath, "utf-8");
      const sourceFile = ts.createSourceFile(
        filePath,
        content,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
      );

      const components: Component[] = [];
      const relativePath = relative(this.config.projectRoot, filePath);

      // Create signal collector for this file
      const signalCollector = createScannerSignalCollector('angular', relativePath);

      const visit = (node: ts.Node) => {
        // Find classes with @Component or @Directive decorator
        if (ts.isClassDeclaration(node) && node.name) {
          const decorator = this.findAngularDecorator(node);
          if (decorator) {
            const comp = this.extractComponent(
              node,
              decorator,
              sourceFile,
              relativePath,
              signalCollector,
            );
            if (comp) components.push(comp);
          }
        }

        ts.forEachChild(node, visit);
      };

      ts.forEachChild(sourceFile, visit);

      // Add this file's signals to the aggregator
      this.addSignals(relativePath, signalCollector.getEmitter());

      return components;
    } catch (error) {
      // Log error and return empty array for graceful degradation
      console.warn(`Failed to parse Angular component ${filePath}:`, error instanceof Error ? error.message : error);
      return [];
    }
  }

  /**
   * Find @Component or @Directive decorator on a class
   */
  private findAngularDecorator(
    node: ts.ClassDeclaration,
  ): ts.Decorator | undefined {
    const modifiers = ts.getDecorators(node);
    if (!modifiers) return undefined;

    return modifiers.find((decorator) => {
      if (ts.isCallExpression(decorator.expression)) {
        const expr = decorator.expression.expression;
        return (
          ts.isIdentifier(expr) &&
          (expr.text === "Component" || expr.text === "Directive")
        );
      }
      return false;
    });
  }

  private extractComponent(
    node: ts.ClassDeclaration,
    decorator: ts.Decorator,
    sourceFile: ts.SourceFile,
    relativePath: string,
    signalCollector?: ScannerSignalCollector,
  ): Component | null {
    if (!node.name) return null;

    const name = node.name.getText(sourceFile);
    const { primary: primarySelector, all: allSelectors } = this.extractSelectors(
      decorator,
      sourceFile,
    );
    const exportAs = this.extractExportAs(decorator, sourceFile);
    const line =
      sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line +
      1;

    const source: AngularSource = {
      type: "angular",
      path: relativePath,
      exportName: name,
      selector: primarySelector || name.replace("Component", "").toLowerCase(),
      selectors: allSelectors.length > 1 ? allSelectors : undefined,
      line,
      exportAs,
    };

    // Extract inputs from @Input decorators and class members
    const props = this.extractInputs(node, sourceFile);
    // Extract inputs defined in decorator metadata (inputs: [...])
    const metadataInputs = this.extractDecoratorMetadataInputs(
      decorator,
      sourceFile,
    );
    const outputs = this.extractOutputs(node, sourceFile);
    // Extract outputs defined in decorator metadata (outputs: [...])
    const metadataOutputs = this.extractDecoratorMetadataOutputs(
      decorator,
      sourceFile,
    );
    const modelSignals = this.extractModelSignals(node, sourceFile);
    // Extract signal queries (viewChild, viewChildren, contentChild, contentChildren)
    const signalQueries = this.extractSignalQueries(node, sourceFile);

    // Extract hostDirectives as dependencies
    const hostDirectives = this.extractHostDirectives(decorator, sourceFile);

    // Extract hardcoded values from template
    const hardcodedValues = this.extractHardcodedValuesFromTemplate(decorator, sourceFile, signalCollector);

    const allProps = [...props, ...metadataInputs, ...outputs, ...metadataOutputs, ...modelSignals, ...signalQueries];

    // Emit component definition signal
    signalCollector?.collectComponentDef(name, line, {
      propsCount: allProps.length,
      hasHardcodedValues: hardcodedValues.length > 0,
      dependencyCount: hostDirectives.length,
      selector: primarySelector,
    });

    // Emit component usage signals for host directives (dependencies)
    for (const dep of hostDirectives) {
      signalCollector?.collectComponentUsage(dep, line);
    }

    // Detect standalone components (Angular 14+)
    const isStandalone = this.isStandaloneComponent(decorator, sourceFile);
    const tags: string[] = [];
    if (isStandalone) {
      tags.push("standalone");
    }

    return {
      id: createComponentId(source as any, name),
      name,
      source: source as any,
      props: allProps,
      variants: [],
      tokens: [],
      dependencies: hostDirectives,
      metadata: {
        deprecated: this.hasDeprecatedDecorator(node),
        tags,
        hardcodedValues: hardcodedValues.length > 0 ? hardcodedValues : undefined,
      },
      scannedAt: new Date(),
    };
  }

  /**
   * Extract selectors from decorator metadata.
   * Returns the primary selector and an array of all selectors (if multiple).
   * Multiple selectors are comma-separated, e.g., 'p-iconfield, p-iconField, p-icon-field'
   */
  private extractSelectors(
    decorator: ts.Decorator,
    _sourceFile: ts.SourceFile,
  ): { primary: string | null; all: string[] } {
    if (!ts.isCallExpression(decorator.expression)) {
      return { primary: null, all: [] };
    }

    const args = decorator.expression.arguments;
    if (args.length === 0) return { primary: null, all: [] };

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) {
      return { primary: null, all: [] };
    }

    for (const prop of config.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (
          prop.name.text === "selector" &&
          ts.isStringLiteral(prop.initializer)
        ) {
          const rawSelector = prop.initializer.text;
          // Parse comma-separated selectors, handling whitespace and newlines
          const selectors = rawSelector
            .split(",")
            .map((s) => s.trim())
            .filter((s) => s.length > 0);

          return {
            primary: selectors[0] || null,
            all: selectors,
          };
        }
      }
    }

    return { primary: null, all: [] };
  }

  /**
   * Extract exportAs from decorator metadata
   */
  private extractExportAs(
    decorator: ts.Decorator,
    _sourceFile: ts.SourceFile,
  ): string | undefined {
    if (!ts.isCallExpression(decorator.expression)) return undefined;

    const args = decorator.expression.arguments;
    if (args.length === 0) return undefined;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return undefined;

    for (const prop of config.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (
          prop.name.text === "exportAs" &&
          ts.isStringLiteral(prop.initializer)
        ) {
          return prop.initializer.text;
        }
      }
    }

    return undefined;
  }

  /**
   * Extract inputs defined in decorator metadata: inputs: ['name', { name: 'x', alias: 'y' }]
   */
  private extractDecoratorMetadataInputs(
    decorator: ts.Decorator,
    _sourceFile: ts.SourceFile,
  ): ExtendedPropDefinition[] {
    const inputs: ExtendedPropDefinition[] = [];

    if (!ts.isCallExpression(decorator.expression)) return inputs;

    const args = decorator.expression.arguments;
    if (args.length === 0) return inputs;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return inputs;

    for (const prop of config.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "inputs" &&
        ts.isArrayLiteralExpression(prop.initializer)
      ) {
        for (const element of prop.initializer.elements) {
          // String form: 'inputName'
          if (ts.isStringLiteral(element)) {
            inputs.push({
              name: element.text,
              type: "unknown",
              required: false,
            });
          }
          // Object form: { name: 'inputName', alias: 'aliasName' }
          else if (ts.isObjectLiteralExpression(element)) {
            let inputName: string | undefined;
            let alias: string | undefined;

            for (const objProp of element.properties) {
              if (
                ts.isPropertyAssignment(objProp) &&
                ts.isIdentifier(objProp.name)
              ) {
                if (
                  objProp.name.text === "name" &&
                  ts.isStringLiteral(objProp.initializer)
                ) {
                  inputName = objProp.initializer.text;
                } else if (
                  objProp.name.text === "alias" &&
                  ts.isStringLiteral(objProp.initializer)
                ) {
                  alias = objProp.initializer.text;
                }
              }
            }

            if (inputName) {
              const inputProp: ExtendedPropDefinition = {
                name: inputName,
                type: "unknown",
                required: false,
              };
              if (alias) {
                inputProp.description = `Alias: ${alias}`;
              }
              inputs.push(inputProp);
            }
          }
        }
      }
    }

    return inputs;
  }

  /**
   * Extract outputs defined in decorator metadata: outputs: ['outputName', 'outputName2']
   */
  private extractDecoratorMetadataOutputs(
    decorator: ts.Decorator,
    _sourceFile: ts.SourceFile,
  ): ExtendedPropDefinition[] {
    const outputs: ExtendedPropDefinition[] = [];

    if (!ts.isCallExpression(decorator.expression)) return outputs;

    const args = decorator.expression.arguments;
    if (args.length === 0) return outputs;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return outputs;

    for (const prop of config.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "outputs" &&
        ts.isArrayLiteralExpression(prop.initializer)
      ) {
        for (const element of prop.initializer.elements) {
          // String form: 'outputName' or 'outputName: aliasName'
          if (ts.isStringLiteral(element)) {
            const outputText = element.text;
            // Handle aliased outputs: 'internalName: externalAlias'
            const colonIndex = outputText.indexOf(":");
            let outputName: string;
            let alias: string | undefined;

            if (colonIndex > -1) {
              outputName = outputText.substring(0, colonIndex).trim();
              alias = outputText.substring(colonIndex + 1).trim();
            } else {
              outputName = outputText.trim();
            }

            const outputProp: ExtendedPropDefinition = {
              name: outputName,
              type: "EventEmitter",
              required: false,
              description: alias ? `Output event (alias: ${alias})` : "Output event",
            };
            outputs.push(outputProp);
          }
          // Object form: { name: 'outputName', alias: 'aliasName' }
          else if (ts.isObjectLiteralExpression(element)) {
            let outputName: string | undefined;
            let alias: string | undefined;

            for (const objProp of element.properties) {
              if (
                ts.isPropertyAssignment(objProp) &&
                ts.isIdentifier(objProp.name)
              ) {
                if (
                  objProp.name.text === "name" &&
                  ts.isStringLiteral(objProp.initializer)
                ) {
                  outputName = objProp.initializer.text;
                } else if (
                  objProp.name.text === "alias" &&
                  ts.isStringLiteral(objProp.initializer)
                ) {
                  alias = objProp.initializer.text;
                }
              }
            }

            if (outputName) {
              const outputProp: ExtendedPropDefinition = {
                name: outputName,
                type: "EventEmitter",
                required: false,
                description: alias ? `Output event (alias: ${alias})` : "Output event",
              };
              outputs.push(outputProp);
            }
          }
        }
      }
    }

    return outputs;
  }

  /**
   * Extract hostDirectives from decorator metadata as dependencies
   */
  private extractHostDirectives(
    decorator: ts.Decorator,
    _sourceFile: ts.SourceFile,
  ): string[] {
    const dependencies: string[] = [];

    if (!ts.isCallExpression(decorator.expression)) return dependencies;

    const args = decorator.expression.arguments;
    if (args.length === 0) return dependencies;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return dependencies;

    for (const prop of config.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        ts.isIdentifier(prop.name) &&
        prop.name.text === "hostDirectives" &&
        ts.isArrayLiteralExpression(prop.initializer)
      ) {
        for (const element of prop.initializer.elements) {
          // Simple reference: Bind
          if (ts.isIdentifier(element)) {
            dependencies.push(element.text);
          }
          // Complex form: { directive: SomeDirective, inputs: [...], outputs: [...] }
          else if (ts.isObjectLiteralExpression(element)) {
            for (const objProp of element.properties) {
              if (
                ts.isPropertyAssignment(objProp) &&
                ts.isIdentifier(objProp.name) &&
                objProp.name.text === "directive" &&
                ts.isIdentifier(objProp.initializer)
              ) {
                dependencies.push(objProp.initializer.text);
              }
            }
          }
        }
      }
    }

    return dependencies;
  }

  /**
   * Extract input decorator options like alias, transform, required
   */
  private extractInputDecoratorOptions(
    decorator: ts.Decorator,
    sourceFile: ts.SourceFile,
  ): {
    alias?: string;
    required?: boolean;
    transform?: string;
  } {
    if (!ts.isCallExpression(decorator.expression)) {
      return {};
    }

    const args = decorator.expression.arguments;
    if (args.length === 0) return {};

    const firstArg = args[0];

    // @Input('alias') - string argument
    if (firstArg && ts.isStringLiteral(firstArg)) {
      return { alias: firstArg.text };
    }

    // @Input({ transform: booleanAttribute, required: true }) - object argument
    if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
      const result: { alias?: string; required?: boolean; transform?: string } =
        {};

      for (const prop of firstArg.properties) {
        if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
          const propName = prop.name.text;

          if (propName === "alias" && ts.isStringLiteral(prop.initializer)) {
            result.alias = prop.initializer.text;
          } else if (propName === "required") {
            result.required =
              prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
          } else if (propName === "transform") {
            if (ts.isIdentifier(prop.initializer)) {
              result.transform = prop.initializer.getText(sourceFile);
            } else if (ts.isArrowFunction(prop.initializer)) {
              // For arrow functions, try to detect booleanAttribute/numberAttribute calls
              const inferredTransform = this.inferTransformFromArrowFunction(
                prop.initializer,
                sourceFile,
              );
              if (inferredTransform) {
                result.transform = inferredTransform;
              }
            }
          }
        }
      }

      return result;
    }

    return {};
  }

  /**
   * Check if a property member has @deprecated JSDoc tag
   */
  private hasDeprecatedJSDoc(node: ts.Node): boolean {
    const jsDocs = ts.getJSDocTags(node);
    return jsDocs.some((tag) => tag.tagName.text === "deprecated");
  }

  private extractInputs(
    node: ts.ClassDeclaration,
    sourceFile: ts.SourceFile,
  ): ExtendedPropDefinition[] {
    const inputs: ExtendedPropDefinition[] = [];

    for (const member of node.members) {
      // Handle property declarations with @Input decorator
      if (ts.isPropertyDeclaration(member)) {
        if (!member.name || !ts.isIdentifier(member.name)) continue;

        const decorators = ts.getDecorators(member);
        if (!decorators) continue;

        const inputDecorator = decorators.find((d) => {
          if (ts.isCallExpression(d.expression)) {
            const expr = d.expression.expression;
            return ts.isIdentifier(expr) && expr.text === "Input";
          }
          if (ts.isIdentifier(d.expression)) {
            return d.expression.text === "Input";
          }
          return false;
        });

        if (inputDecorator) {
          const propName = member.name.getText(sourceFile);
          const options = this.extractInputDecoratorOptions(
            inputDecorator,
            sourceFile,
          );
          const hasDefault = !!member.initializer;
          const isDeprecated = this.hasDeprecatedJSDoc(member);

          // Determine type - use transform type if available
          let propType = member.type
            ? member.type.getText(sourceFile)
            : "unknown";

          if (options.transform === "booleanAttribute") {
            propType = "boolean";
          } else if (options.transform === "numberAttribute") {
            propType = "number";
          }

          const prop: ExtendedPropDefinition = {
            name: propName,
            type: propType,
            required:
              options.required ?? (!hasDefault && !member.questionToken),
            defaultValue: member.initializer?.getText(sourceFile),
          };

          // Add alias info to description if present
          if (options.alias) {
            prop.description = `Alias: ${options.alias}`;
          }

          // Mark deprecated props
          if (isDeprecated) {
            prop.deprecated = true;
          }

          inputs.push(prop);
        }
      }

      // Handle getter/setter inputs (Angular Material pattern)
      if (ts.isGetAccessor(member)) {
        if (!member.name || !ts.isIdentifier(member.name)) continue;

        const decorators = ts.getDecorators(member);
        if (!decorators) continue;

        const inputDecorator = decorators.find((d) => {
          if (ts.isCallExpression(d.expression)) {
            const expr = d.expression.expression;
            return ts.isIdentifier(expr) && expr.text === "Input";
          }
          if (ts.isIdentifier(d.expression)) {
            return d.expression.text === "Input";
          }
          return false;
        });

        if (inputDecorator) {
          const propName = member.name.getText(sourceFile);
          const options = this.extractInputDecoratorOptions(
            inputDecorator,
            sourceFile,
          );

          // Get type from getter return type
          const propType = member.type
            ? member.type.getText(sourceFile)
            : "unknown";

          const prop: ExtendedPropDefinition = {
            name: propName,
            type: propType,
            required: options.required ?? false,
          };

          if (options.alias) {
            prop.description = `Alias: ${options.alias}`;
          }

          if (this.hasDeprecatedJSDoc(member)) {
            prop.deprecated = true;
          }

          inputs.push(prop);
        }
      }
    }

    // Check for input() signal syntax (Angular 17+)
    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      if (!member.name || !ts.isIdentifier(member.name)) continue;

      if (member.initializer && ts.isCallExpression(member.initializer)) {
        const callExpr = member.initializer.expression;

        // input<T>() or input(defaultValue) or input(defaultValue, { options })
        if (ts.isIdentifier(callExpr) && callExpr.text === "input") {
          const propName = member.name.getText(sourceFile);
          const args = member.initializer.arguments;

          // Extract signal input options (transform, alias)
          const signalOptions = this.extractSignalInputOptions(
            args,
            sourceFile,
          );

          // Determine type from explicit type annotation on member, type args, or transform
          let signalType: string;
          if (signalOptions.transform === "booleanAttribute") {
            signalType = "boolean";
          } else if (signalOptions.transform === "numberAttribute") {
            signalType = "number";
          } else if (member.type) {
            // Check for InputSignal<T> or InputSignalWithTransform<T, U> type annotations
            const typeText = member.type.getText(sourceFile);
            if (typeText.startsWith("InputSignalWithTransform<")) {
              // Extract first type param from InputSignalWithTransform<T, U>
              const match = typeText.match(/InputSignalWithTransform<([^,>]+)/);
              signalType = match?.[1] ? `Signal<${match[1].trim()}>` : "Signal";
            } else if (typeText.startsWith("InputSignal<")) {
              // Extract type param from InputSignal<T>
              const match = typeText.match(/InputSignal<(.+)>/);
              signalType = match?.[1] ? `Signal<${match[1].trim()}>` : "Signal";
            } else {
              signalType = typeText;
            }
          } else {
            const typeArgs = member.initializer.typeArguments;
            const firstTypeArg = typeArgs?.[0];
            signalType = firstTypeArg
              ? `Signal<${firstTypeArg.getText(sourceFile)}>`
              : "Signal";
          }

          // Get default value (first non-options argument)
          const hasDefault = args.length > 0;
          const defaultArg = args[0];
          const isDefaultArgOptions =
            defaultArg && ts.isObjectLiteralExpression(defaultArg);

          const prop: ExtendedPropDefinition = {
            name: propName,
            type: signalType,
            required: false,
            defaultValue:
              hasDefault && defaultArg && !isDefaultArgOptions
                ? defaultArg.getText(sourceFile)
                : undefined,
          };

          // Add alias info if present
          if (signalOptions.alias) {
            prop.description = `Alias: ${signalOptions.alias}`;
          }

          inputs.push(prop);
        }

        // input.required<T>() or input.required<T>({ options })
        if (
          ts.isPropertyAccessExpression(callExpr) &&
          ts.isIdentifier(callExpr.expression) &&
          callExpr.expression.text === "input" &&
          callExpr.name.text === "required"
        ) {
          const propName = member.name.getText(sourceFile);
          const args = member.initializer.arguments;

          // Extract signal input options (alias)
          const signalOptions = this.extractSignalInputOptions(
            args,
            sourceFile,
          );

          // Determine type
          let signalType: string;
          if (member.type) {
            const typeText = member.type.getText(sourceFile);
            if (typeText.startsWith("InputSignal<")) {
              const match = typeText.match(/InputSignal<(.+)>/);
              signalType = match?.[1] ? `Signal<${match[1].trim()}>` : "Signal";
            } else {
              signalType = typeText;
            }
          } else {
            const typeArgs = member.initializer.typeArguments;
            const firstTypeArg = typeArgs?.[0];
            signalType = firstTypeArg
              ? `Signal<${firstTypeArg.getText(sourceFile)}>`
              : "Signal";
          }

          const prop: ExtendedPropDefinition = {
            name: propName,
            type: signalType,
            required: true,
          };

          // Add alias info if present
          if (signalOptions.alias) {
            prop.description = `Alias: ${signalOptions.alias}`;
          }

          inputs.push(prop);
        }
      }
    }

    return inputs;
  }

  /**
   * Extract options from signal input() calls like input(default, { alias, transform })
   */
  private extractSignalInputOptions(
    args: ts.NodeArray<ts.Expression>,
    sourceFile: ts.SourceFile,
  ): { alias?: string; transform?: string } {
    const result: { alias?: string; transform?: string } = {};

    // Options can be in the second argument (input(default, { options }))
    // or the first argument if no default (input({ options }))
    for (const arg of args) {
      if (ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
            const propName = prop.name.text;

            if (propName === "alias" && ts.isStringLiteral(prop.initializer)) {
              result.alias = prop.initializer.text;
            } else if (propName === "transform") {
              if (ts.isIdentifier(prop.initializer)) {
                result.transform = prop.initializer.getText(sourceFile);
              } else if (ts.isArrowFunction(prop.initializer)) {
                // For arrow functions, try to detect booleanAttribute/numberAttribute calls
                const inferredTransform = this.inferTransformFromArrowFunction(
                  prop.initializer,
                  sourceFile,
                );
                if (inferredTransform) {
                  result.transform = inferredTransform;
                }
              }
            }
          }
        }
      }
    }

    return result;
  }

  /**
   * Analyze an arrow function to detect if it calls booleanAttribute or numberAttribute
   * Returns the inferred transform type if found
   */
  private inferTransformFromArrowFunction(
    arrow: ts.ArrowFunction,
    _sourceFile: ts.SourceFile,
  ): string | undefined {
    let foundTransform: string | undefined;

    const visit = (node: ts.Node) => {
      // Look for call expressions to booleanAttribute or numberAttribute
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        if (ts.isIdentifier(expr)) {
          if (expr.text === "booleanAttribute") {
            foundTransform = "booleanAttribute";
          } else if (expr.text === "numberAttribute") {
            foundTransform = "numberAttribute";
          }
        }
      }

      if (!foundTransform) {
        ts.forEachChild(node, visit);
      }
    };

    visit(arrow.body);
    return foundTransform;
  }

  private extractOutputs(
    node: ts.ClassDeclaration,
    sourceFile: ts.SourceFile,
  ): PropDefinition[] {
    const outputs: PropDefinition[] = [];

    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      if (!member.name || !ts.isIdentifier(member.name)) continue;

      const decorators = ts.getDecorators(member);
      if (!decorators) continue;

      // Find @Output decorator and extract alias if present
      const outputDecorator = decorators.find((d) => {
        if (ts.isCallExpression(d.expression)) {
          const expr = d.expression.expression;
          return ts.isIdentifier(expr) && expr.text === "Output";
        }
        if (ts.isIdentifier(d.expression)) {
          return d.expression.text === "Output";
        }
        return false;
      });

      if (outputDecorator) {
        const propName = member.name.getText(sourceFile);
        const alias = this.extractOutputDecoratorAlias(outputDecorator);

        outputs.push({
          name: propName,
          type: "EventEmitter",
          required: false,
          description: alias ? `Output event (alias: ${alias})` : "Output event",
        });
      }
    }

    // Check for output() signal syntax (Angular 17+)
    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      if (!member.name || !ts.isIdentifier(member.name)) continue;

      if (member.initializer && ts.isCallExpression(member.initializer)) {
        const callExpr = member.initializer.expression;
        if (ts.isIdentifier(callExpr) && callExpr.text === "output") {
          const propName = member.name.getText(sourceFile);

          // Check for OutputEmitterRef type annotation
          let outputType = "OutputSignal";
          if (member.type) {
            const typeText = member.type.getText(sourceFile);
            if (typeText.startsWith("OutputEmitterRef<")) {
              outputType = "OutputEmitterRef";
            }
          }

          outputs.push({
            name: propName,
            type: outputType,
            required: false,
          });
        }
      }
    }

    return outputs;
  }

  /**
   * Extract alias from @Output decorator: @Output('aliasName')
   */
  private extractOutputDecoratorAlias(decorator: ts.Decorator): string | undefined {
    if (!ts.isCallExpression(decorator.expression)) {
      return undefined;
    }

    const args = decorator.expression.arguments;
    if (args.length === 0) return undefined;

    const firstArg = args[0];

    // @Output('alias') - string argument
    if (firstArg && ts.isStringLiteral(firstArg)) {
      return firstArg.text;
    }

    return undefined;
  }

  /**
   * Extract model() signals for two-way binding (Angular 17+)
   */
  private extractModelSignals(
    node: ts.ClassDeclaration,
    sourceFile: ts.SourceFile,
  ): PropDefinition[] {
    const models: PropDefinition[] = [];

    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      if (!member.name || !ts.isIdentifier(member.name)) continue;

      if (member.initializer && ts.isCallExpression(member.initializer)) {
        const callExpr = member.initializer.expression;

        // model<T>() - optional model with default
        if (ts.isIdentifier(callExpr) && callExpr.text === "model") {
          const propName = member.name.getText(sourceFile);
          const typeArgs = member.initializer.typeArguments;
          const firstTypeArg = typeArgs?.[0];
          const signalType = firstTypeArg
            ? `ModelSignal<${firstTypeArg.getText(sourceFile)}>`
            : "ModelSignal";

          const args = member.initializer.arguments;
          const hasDefault = args.length > 0;
          const defaultArg = args[0];

          models.push({
            name: propName,
            type: signalType,
            required: false,
            defaultValue:
              hasDefault && defaultArg
                ? defaultArg.getText(sourceFile)
                : undefined,
          });
        }

        // model.required<T>() - required model
        if (
          ts.isPropertyAccessExpression(callExpr) &&
          ts.isIdentifier(callExpr.expression) &&
          callExpr.expression.text === "model" &&
          callExpr.name.text === "required"
        ) {
          const propName = member.name.getText(sourceFile);
          const typeArgs = member.initializer.typeArguments;
          const firstTypeArg = typeArgs?.[0];
          const signalType = firstTypeArg
            ? `ModelSignal<${firstTypeArg.getText(sourceFile)}>`
            : "ModelSignal";

          models.push({
            name: propName,
            type: signalType,
            required: true,
          });
        }
      }
    }

    return models;
  }

  /**
   * Extract Angular 17+ signal queries: viewChild, viewChildren, contentChild, contentChildren
   */
  private extractSignalQueries(
    node: ts.ClassDeclaration,
    sourceFile: ts.SourceFile,
  ): PropDefinition[] {
    const queries: PropDefinition[] = [];

    for (const member of node.members) {
      if (!ts.isPropertyDeclaration(member)) continue;
      if (!member.name || !ts.isIdentifier(member.name)) continue;

      if (member.initializer && ts.isCallExpression(member.initializer)) {
        const propName = member.name.getText(sourceFile);
        const callExpr = member.initializer.expression;

        // viewChild() or contentChild()
        if (ts.isIdentifier(callExpr)) {
          const funcName = callExpr.text;
          if (funcName === "viewChild" || funcName === "contentChild") {
            const queryType = this.getSignalQueryType(member, sourceFile, false);
            queries.push({
              name: propName,
              type: queryType,
              required: false,
              description: `${funcName} query`,
            });
          } else if (funcName === "viewChildren" || funcName === "contentChildren") {
            const queryType = this.getSignalQueryType(member, sourceFile, true);
            queries.push({
              name: propName,
              type: queryType,
              required: false,
              description: `${funcName} query`,
            });
          }
        }

        // viewChild.required() or contentChild.required()
        if (
          ts.isPropertyAccessExpression(callExpr) &&
          ts.isIdentifier(callExpr.expression) &&
          callExpr.name.text === "required"
        ) {
          const baseName = callExpr.expression.text;
          if (baseName === "viewChild" || baseName === "contentChild") {
            const queryType = this.getSignalQueryType(member, sourceFile, false);
            queries.push({
              name: propName,
              type: queryType,
              required: true,
              description: `${baseName}.required query`,
            });
          }
        }
      }
    }

    return queries;
  }

  /**
   * Determine the type for a signal query based on type annotations or type arguments
   */
  private getSignalQueryType(
    member: ts.PropertyDeclaration,
    sourceFile: ts.SourceFile,
    isMultiple: boolean,
  ): string {
    // Check for explicit type annotation
    if (member.type) {
      const typeText = member.type.getText(sourceFile);
      // If it's already a Signal type, use it
      if (typeText.includes("Signal")) {
        return typeText;
      }
    }

    // Check for type arguments on the call expression
    if (member.initializer && ts.isCallExpression(member.initializer)) {
      const typeArgs = member.initializer.typeArguments;
      if (typeArgs && typeArgs.length > 0) {
        const firstTypeArg = typeArgs[0];
        if (firstTypeArg) {
          const innerType = firstTypeArg.getText(sourceFile);
          if (isMultiple) {
            return `Signal<readonly ${innerType}[]>`;
          }
          return `Signal<${innerType} | undefined>`;
        }
      }
    }

    // Default signal type
    return isMultiple ? "Signal<readonly unknown[]>" : "Signal<unknown | undefined>";
  }

  private hasDeprecatedDecorator(node: ts.ClassDeclaration): boolean {
    const jsDocs = ts.getJSDocTags(node);
    return jsDocs.some((tag) => tag.tagName.text === "deprecated");
  }

  /**
   * Extract hardcoded color and spacing values from Angular template.
   * Detects patterns like:
   * - style="color: #FF0000"
   * - [style]="{ color: '#FF0000' }"
   * - [ngStyle]="{ 'background-color': '#FF0000' }"
   */
  private extractHardcodedValuesFromTemplate(
    decorator: ts.Decorator,
    sourceFile: ts.SourceFile,
    signalCollector?: ScannerSignalCollector,
  ): HardcodedValue[] {
    const hardcoded: HardcodedValue[] = [];

    // Extract template string from decorator
    let templateContent: string | null = null;
    // The .ts file line the inline template starts on, for each write's line.
    let templateLine = 1;

    if (ts.isCallExpression(decorator.expression)) {
      const args = decorator.expression.arguments;
      const firstArg = args[0];
      if (firstArg && ts.isObjectLiteralExpression(firstArg)) {
        for (const prop of firstArg.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === "template" &&
            ts.isStringLiteral(prop.initializer)
          ) {
            templateContent = prop.initializer.text;
            templateLine = sourceFile.getLineAndCharacterOfPosition(prop.initializer.getStart(sourceFile)).line + 1;
            break;
          }
        }
      }
    }

    if (!templateContent) return hardcoded;
    const template = templateContent;
    const lineOf = (at: number) => lineAt(template, at, templateLine);

    // Pattern 1: Inline style attribute: style="color: #FF0000; padding: 16px"
    const inlineStyleRegex = /(?<![:\w-])style\s*=\s*"([^"]+)"/g;
    let match;
    while ((match = inlineStyleRegex.exec(templateContent)) !== null) {
      const styleContent = match[1];
      const element = elementAt(template, match.index);
      if (styleContent) {
        // Parse CSS properties
        const propertyRegex = /([a-z-]+)\s*:\s*([^;]+)/g;
        let propMatch;
        while ((propMatch = propertyRegex.exec(styleContent)) !== null) {
          const [, property, value] = propMatch;
          if (property && value) {
            const trimmedValue = value.trim();
            const hardcodedType = getHardcodedValueType(property, trimmedValue);
            if (hardcodedType) {
              const line = lineOf(match.index + match[0].indexOf(styleContent) + propMatch.index + valueStart(propMatch[0], value));
              hardcoded.push({
                type: hardcodedType,
                value: trimmedValue,
                property,
                location: `line ${line}`,
                elements: [element],
              });
              // Emit signal for hardcoded value
              signalCollector?.collectFromValue(trimmedValue, property, line);
            }
          }
        }
      }
    }

    // Pattern 2: Angular style binding: [style]="{ color: '#FF0000', padding: '16px' }"
    const styleBindingRegex = /\[style\]\s*=\s*"?\{([^}]+)\}"?/g;
    while ((match = styleBindingRegex.exec(templateContent)) !== null) {
      const bindingContent = match[1];
      const element = elementAt(template, match.index);
      if (bindingContent) {
        // Parse object properties: color: '#FF0000', padding: '16px'
        const propRegex = /([a-zA-Z-]+)\s*:\s*['"]([^'"]+)['"]/g;
        let propMatch;
        while ((propMatch = propRegex.exec(bindingContent)) !== null) {
          const [, property, value] = propMatch;
          if (property && value) {
            const hardcodedType = getHardcodedValueType(property, value);
            if (hardcodedType) {
              const line = lineOf(match.index + match[0].indexOf(bindingContent) + propMatch.index + valueStart(propMatch[0], value));
              hardcoded.push({
                type: hardcodedType,
                value,
                property,
                location: `line ${line}`,
                elements: [element],
              });
              // Emit signal for hardcoded value
              signalCollector?.collectFromValue(value, property, line);
            }
          }
        }
      }
    }

    // Pattern 3: Angular ngStyle directive: [ngStyle]="{ 'background-color': '#FF0000' }"
    const ngStyleRegex = /\[ngStyle\]\s*=\s*"?\{([^}]+)\}"?/g;
    while ((match = ngStyleRegex.exec(templateContent)) !== null) {
      const bindingContent = match[1];
      const element = elementAt(template, match.index);
      if (bindingContent) {
        // Parse object properties: 'background-color': '#FF0000'
        const propRegex = /['"]([a-zA-Z-]+)['"]\s*:\s*['"]([^'"]+)['"]/g;
        let propMatch;
        while ((propMatch = propRegex.exec(bindingContent)) !== null) {
          const [, property, value] = propMatch;
          if (property && value) {
            const hardcodedType = getHardcodedValueType(property, value);
            if (hardcodedType) {
              const line = lineOf(match.index + match[0].indexOf(bindingContent) + propMatch.index + valueStart(propMatch[0], value));
              hardcoded.push({
                type: hardcodedType,
                value,
                property,
                location: `line ${line}`,
                elements: [element],
              });
              // Emit signal for hardcoded value
              signalCollector?.collectFromValue(value, property, line);
            }
          }
        }
      }
    }

    // One record per property and value, with every element and place.
    return groupRepeats(hardcoded);
  }

  /**
   * Detect compound component groups based on shared selector prefixes or same-file grouping.
   * Angular compound patterns:
   * 1. Shared selector prefix: mat-form-field, mat-label, mat-hint → group under "mat-form-field"
   * 2. Components in same file with shared name prefix (like React)
   * 3. Components in same directory with shared name prefix (like Svelte)
   */
  private detectCompoundGroups(components: Component[]): Component[] {
    // First, try selector-based grouping (most common in Angular design systems)
    this.detectCompoundGroupsBySelector(components);

    // Then, try file-based grouping for components not yet grouped
    this.detectCompoundGroupsByFile(components);

    // Finally, try directory-based grouping for remaining ungrouped components
    this.detectCompoundGroupsByDirectory(components);

    return components;
  }

  /**
   * Detect compound groups based on shared selector prefixes.
   * e.g., mat-form-field, mat-label, mat-hint → group under "mat-form-field"
   */
  private detectCompoundGroupsBySelector(components: Component[]): void {
    // Extract selectors from Angular components
    const componentsBySelector = new Map<string, Component>();
    const selectors: string[] = [];

    for (const comp of components) {
      // Check for Angular source by presence of 'selector' property
      const angularSource = comp.source as { type?: string; selector?: string };
      if (!angularSource.selector) continue;
      if (angularSource.selector) {
        // Handle multiple selectors (first one is primary)
        const primarySelector = angularSource.selector.split(",")[0]?.trim();
        if (primarySelector) {
          componentsBySelector.set(primarySelector, comp);
          selectors.push(primarySelector);
        }
      }
    }

    // Find selector prefix groups (e.g., mat-form-field, mat-label, mat-hint)
    const selectorRoots = this.findSelectorRoots(selectors);

    for (const root of selectorRoots) {
      const groupMembers: Component[] = [];
      let rootComponent: Component | undefined;

      for (const [selector, comp] of componentsBySelector) {
        if (selector === root || selector.startsWith(root + "-")) {
          groupMembers.push(comp);
          if (selector === root) {
            rootComponent = comp;
          }
        }
      }

      // Only create a group if there are at least 2 members
      if (groupMembers.length >= 2) {
        // Convert selector root to component name format (e.g., mat-form-field → MatFormField)
        const groupName = this.selectorToComponentName(root);

        for (const member of groupMembers) {
          member.metadata.compoundGroup = groupName;
          if (member === rootComponent) {
            member.metadata.isCompoundRoot = true;
          }
        }
      }
    }
  }

  /**
   * Find potential selector roots from a list of selectors.
   * A root is a selector that is a prefix of at least one other selector.
   * e.g., ["mat-form-field", "mat-label", "mat-hint"] → ["mat"]
   * But we prefer longer prefixes: ["p-dropdown", "p-dropdown-item"] → ["p-dropdown"]
   */
  private findSelectorRoots(selectors: string[]): string[] {
    const roots: string[] = [];
    const sortedSelectors = [...selectors].sort((a, b) => a.length - b.length);

    for (const selector of sortedSelectors) {
      // Check if this selector is a prefix of any other selector (with dash separator)
      const hasSubComponents = sortedSelectors.some(
        (other) =>
          other !== selector &&
          other.startsWith(selector + "-"),
      );

      if (hasSubComponents) {
        // Don't add if it's already a sub-component of an existing root
        const isSubOfExisting = roots.some(
          (root) => selector.startsWith(root + "-"),
        );
        if (!isSubOfExisting) {
          roots.push(selector);
        }
      }
    }

    return roots;
  }

  /**
   * Convert a selector to a component name (PascalCase).
   * e.g., "mat-form-field" → "MatFormField"
   */
  private selectorToComponentName(selector: string): string {
    return selector
      .split("-")
      .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
      .join("");
  }

  /**
   * Detect compound groups for components in the same file (like React).
   */
  private detectCompoundGroupsByFile(components: Component[]): void {
    // Group components by source file
    const byFile = new Map<string, Component[]>();
    for (const comp of components) {
      // Check for Angular source by presence of 'selector' property
      const angularSource = comp.source as { selector?: string; path?: string };
      if (!angularSource.selector) continue;
      // Skip if already grouped
      if (comp.metadata.compoundGroup) continue;

      const filePath = angularSource.path;
      if (!filePath) continue;
      if (!byFile.has(filePath)) {
        byFile.set(filePath, []);
      }
      byFile.get(filePath)!.push(comp);
    }

    // For each file, detect shared prefix groups
    for (const [_filePath, fileComponents] of byFile) {
      if (fileComponents.length < 2) continue;

      const names = fileComponents.map((c) => c.name);
      const potentialRoots = this.findCompoundRoots(names);

      for (const root of potentialRoots) {
        const groupMembers = fileComponents.filter(
          (c) => c.name === root || c.name.startsWith(root),
        );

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
  }

  /**
   * Detect compound groups for components in the same directory (like Svelte).
   */
  private detectCompoundGroupsByDirectory(components: Component[]): void {
    // Group components by directory
    const byDirectory = new Map<string, Component[]>();
    for (const comp of components) {
      // Check for Angular source by presence of 'selector' property
      const angularSource = comp.source as { selector?: string; path?: string };
      if (!angularSource.selector) continue;
      // Skip if already grouped
      if (comp.metadata.compoundGroup) continue;

      const filePath = angularSource.path;
      if (!filePath) continue;
      const dirPath = dirname(filePath);
      if (!byDirectory.has(dirPath)) {
        byDirectory.set(dirPath, []);
      }
      byDirectory.get(dirPath)!.push(comp);
    }

    // For each directory, detect shared prefix groups
    for (const [_dirPath, dirComponents] of byDirectory) {
      if (dirComponents.length < 2) continue;

      const names = dirComponents.map((c) => c.name);
      const potentialRoots = this.findCompoundRoots(names);

      for (const root of potentialRoots) {
        const groupMembers = dirComponents.filter(
          (c) => c.name === root || c.name.startsWith(root),
        );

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

  /**
   * Analyze NgModules in the codebase
   */
  private async analyzeNgModules(): Promise<NgModuleInfo[]> {
    const modules: NgModuleInfo[] = [];

    // Get all TypeScript files that might contain NgModules
    const { glob } = await import("glob");
    const files = (await glob("**/*.module.ts", {
      cwd: this.config.projectRoot,
      ignore: ["**/node_modules/**", "**/dist/**"],
      absolute: true,
    })).sort();

    for (const filePath of files) {
      try {
        const content = readFileSync(filePath, "utf-8");
        const sourceFile = ts.createSourceFile(
          filePath,
          content,
          ts.ScriptTarget.Latest,
          true,
          ts.ScriptKind.TS,
        );
        const relativePath = relative(this.config.projectRoot, filePath);

        const visit = (node: ts.Node) => {
          if (ts.isClassDeclaration(node) && node.name) {
            const ngModuleDecorator = this.findNgModuleDecorator(node);
            if (ngModuleDecorator) {
              const moduleInfo = this.extractNgModuleInfo(
                node,
                ngModuleDecorator,
                sourceFile,
                relativePath,
              );
              if (moduleInfo) {
                modules.push(moduleInfo);
              }
            }
          }
          ts.forEachChild(node, visit);
        };

        ts.forEachChild(sourceFile, visit);
      } catch {
        // Continue on error
      }
    }

    return modules;
  }

  /**
   * Find @NgModule decorator on a class
   */
  private findNgModuleDecorator(node: ts.ClassDeclaration): ts.Decorator | undefined {
    const modifiers = ts.getDecorators(node);
    if (!modifiers) return undefined;

    return modifiers.find((decorator) => {
      if (ts.isCallExpression(decorator.expression)) {
        const expr = decorator.expression.expression;
        return ts.isIdentifier(expr) && expr.text === "NgModule";
      }
      return false;
    });
  }

  /**
   * Extract NgModule information from decorator
   */
  private extractNgModuleInfo(
    node: ts.ClassDeclaration,
    decorator: ts.Decorator,
    sourceFile: ts.SourceFile,
    relativePath: string,
  ): NgModuleInfo | null {
    if (!node.name) return null;

    const name = node.name.getText(sourceFile);
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;

    const moduleInfo: NgModuleInfo = {
      name,
      path: relativePath,
      line,
      declarations: [],
      imports: [],
      exports: [],
      providers: [],
    };

    if (!ts.isCallExpression(decorator.expression)) return moduleInfo;

    const args = decorator.expression.arguments;
    if (args.length === 0) return moduleInfo;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return moduleInfo;

    for (const prop of config.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        const propName = prop.name.text;

        if (ts.isArrayLiteralExpression(prop.initializer)) {
          const items = this.extractArrayIdentifiers(prop.initializer, sourceFile);

          switch (propName) {
            case "declarations":
              moduleInfo.declarations = items;
              break;
            case "imports":
              moduleInfo.imports = items;
              break;
            case "exports":
              moduleInfo.exports = items;
              break;
            case "providers":
              moduleInfo.providers = items;
              break;
          }
        }
      }
    }

    // Determine if this is a feature module (has declarations but isn't AppModule or CoreModule)
    moduleInfo.isFeatureModule =
      moduleInfo.declarations.length > 0 &&
      !name.includes("App") &&
      !name.includes("Core") &&
      !name.includes("Shared");

    return moduleInfo;
  }

  /**
   * Extract identifiers from an array literal expression
   */
  private extractArrayIdentifiers(array: ts.ArrayLiteralExpression, sourceFile: ts.SourceFile): string[] {
    const identifiers: string[] = [];

    for (const element of array.elements) {
      if (ts.isIdentifier(element)) {
        identifiers.push(element.getText(sourceFile));
      } else if (ts.isSpreadElement(element)) {
        // Handle spread elements like ...sharedComponents
        if (ts.isIdentifier(element.expression)) {
          identifiers.push(`...${element.expression.getText(sourceFile)}`);
        }
      } else if (ts.isCallExpression(element)) {
        // Handle calls like CommonModule.forRoot()
        const callText = element.getText(sourceFile);
        identifiers.push(callText);
      }
    }

    return identifiers;
  }

  /**
   * Analyze Angular Material theme file for overrides
   */
  private async analyzeMaterialTheme(): Promise<MaterialOverride[]> {
    const overrides: MaterialOverride[] = [];

    if (!this.config.materialTheme) return overrides;

    try {
      const { join } = await import("path");
      const themePath = join(this.config.projectRoot, this.config.materialTheme);
      const content = readFileSync(themePath, "utf-8");
      const relativePath = this.config.materialTheme;

      // Detect Material component style overrides
      // Pattern: .mat-* selectors with custom styles
      let lineNum = 1;

      const lines = content.split("\n");

      for (let i = 0; i < lines.length; i++) {
        const line = lines[i] || "";
        lineNum = i + 1;

        // Check for mat-* class overrides
        if (line.includes(".mat-")) {
          const matMatch = line.match(/\.mat-([\w-]+)/);
          if (matMatch) {
            overrides.push({
              file: relativePath,
              line: lineNum,
              type: "component-style",
              value: matMatch[0],
              property: "selector",
            });
          }
        }

        // Check for theme color overrides
        // Pattern: color: #xxx or background: #xxx outside of theme definition
        const colorMatch = line.match(/(color|background(?:-color)?)\s*:\s*(#[0-9a-fA-F]{3,8}|rgb\([^)]+\))/);
        if (colorMatch && !line.includes("mat.") && !line.includes("$mat-")) {
          overrides.push({
            file: relativePath,
            line: lineNum,
            type: "color",
            value: colorMatch[2]!,
            property: colorMatch[1]!,
          });
        }

        // Check for spacing overrides
        const spacingMatch = line.match(/(padding|margin)[\w-]*\s*:\s*(\d+(?:\.\d+)?(?:px|rem|em))/);
        if (spacingMatch && !line.includes("$")) {
          overrides.push({
            file: relativePath,
            line: lineNum,
            type: "spacing",
            value: spacingMatch[2]!,
            property: spacingMatch[1]!,
          });
        }

        // Check for typography overrides
        const typographyMatch = line.match(/(font-size|font-weight|line-height)\s*:\s*([^;]+)/);
        if (typographyMatch && !line.includes("$") && !line.includes("mat.")) {
          overrides.push({
            file: relativePath,
            line: lineNum,
            type: "typography",
            value: typographyMatch[2]!.trim(),
            property: typographyMatch[1]!,
          });
        }
      }
    } catch {
      // Theme file not found or unreadable
    }

    return overrides;
  }

  /**
   * Check if a component is standalone (Angular 14+)
   */
  private isStandaloneComponent(decorator: ts.Decorator, _sourceFile: ts.SourceFile): boolean {
    if (!ts.isCallExpression(decorator.expression)) return false;

    const args = decorator.expression.arguments;
    if (args.length === 0) return false;

    const config = args[0];
    if (!config || !ts.isObjectLiteralExpression(config)) return false;

    for (const prop of config.properties) {
      if (ts.isPropertyAssignment(prop) && ts.isIdentifier(prop.name)) {
        if (prop.name.text === "standalone") {
          return prop.initializer.kind === ts.SyntaxKind.TrueKeyword;
        }
      }
    }

    return false;
  }
}
