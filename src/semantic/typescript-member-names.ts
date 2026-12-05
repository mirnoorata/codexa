import ts from "typescript";

/**
 * Collect every name that a property access `x.name` can carry while still
 * resolving, through the type checker, to a declaration the TypeScript
 * semantic assist records as a repository symbol.
 *
 * Resolving `x.name` with `getSymbolAtLocation` forces the checker to type
 * the whole receiver expression (overload resolution, inference, narrowing),
 * which dominated indexing time. Almost all property accesses name library
 * or structural members (`.length`, `.push`, `.join`) that can never map to
 * a recorded declaration, so the semantic pass skips names outside this set.
 *
 * The set must be a superset of the reachable names, never a guess. A
 * property symbol either shares its name with its declaration, or is an
 * alias whose exported name differs from its target. Both sides are covered:
 *
 * - declaration kinds the assist records (functions, classes, interfaces,
 *   type aliases, enums, methods, function-valued object properties, named
 *   function expressions) regardless of export status;
 * - variables only where a property access can reach them: exported,
 *   ambient or namespace members, and script-scope `var` globals;
 * - alias names that rename a target: export specifiers (both sides),
 *   `export * as name`, `import name = ...`, `default`, and in JavaScript
 *   files the CommonJS forms the TypeScript binder marks as aliases:
 *   `module.exports` itself and `exports.name = target` /
 *   `module.exports.name = target` assignments.
 *
 * Other object-literal and `this.x =` members are plain properties: their
 * name equals the declaration name, and the assist only records them when
 * they are function-valued, which the first rule already covers.
 */
export function resolvablePropertyAccessNames(
  sourceFiles: readonly ts.SourceFile[],
  includeFile: (sourceFile: ts.SourceFile) => boolean
): Set<string> {
  const names = new Set<string>(["default"]);
  const add = (name: ts.Node | undefined) => {
    const text = name ? declarationNameText(name) : undefined;
    if (text) {
      names.add(text);
    }
  };
  for (const sourceFile of sourceFiles) {
    if (!includeFile(sourceFile)) {
      continue;
    }
    const javascript = isJavaScriptFile(sourceFile.fileName);
    const scriptScope = !ts.isExternalModule(sourceFile);
    if (javascript) {
      // `module.exports` resolves through the CommonJS `export=` alias to its
      // assigned target, e.g. `module.exports = users` reaches `const users`.
      names.add("exports");
    }
    const visit = (node: ts.Node): void => {
      if (
        ts.isFunctionDeclaration(node) ||
        ts.isClassDeclaration(node) ||
        ts.isInterfaceDeclaration(node) ||
        ts.isTypeAliasDeclaration(node) ||
        ts.isEnumDeclaration(node) ||
        ts.isFunctionExpression(node) ||
        ts.isMethodDeclaration(node) ||
        ts.isMethodSignature(node) ||
        ts.isImportEqualsDeclaration(node) ||
        ts.isNamespaceExport(node)
      ) {
        add(node.name);
      } else if (ts.isPropertyAssignment(node)) {
        if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) {
          add(node.name);
        }
      } else if (ts.isVariableDeclaration(node)) {
        if (ts.isIdentifier(node.name) && variableReachableByProperty(node, scriptScope)) {
          add(node.name);
        }
      } else if (ts.isExportSpecifier(node)) {
        add(node.name);
        add(node.propertyName);
      } else if (javascript && ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        if (ts.isPropertyAccessExpression(node.left) && isCommonJsExportsTarget(node.left.expression)) {
          add(node.left.name);
        } else if (ts.isElementAccessExpression(node.left) && isCommonJsExportsTarget(node.left.expression)) {
          add(node.left.argumentExpression);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
  }
  return names;
}

function declarationNameText(name: ts.Node): string | undefined {
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteralLike(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  if (ts.isComputedPropertyName(name)) {
    const expression = name.expression;
    return ts.isStringLiteralLike(expression) || ts.isNumericLiteral(expression) ? expression.text : undefined;
  }
  return undefined;
}

function variableReachableByProperty(declaration: ts.VariableDeclaration, scriptScope: boolean): boolean {
  const list = declaration.parent;
  const statement = list?.parent;
  if (!statement || !ts.isVariableStatement(statement)) {
    // Loop and catch bindings: only a script-scope `var` becomes a global.
    return scriptScope && !!list && (list.flags & ts.NodeFlags.BlockScoped) === 0;
  }
  if (
    statement.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword || modifier.kind === ts.SyntaxKind.DeclareKeyword
    )
  ) {
    return true;
  }
  for (let ancestor: ts.Node | undefined = statement.parent; ancestor; ancestor = ancestor.parent) {
    if (ts.isModuleDeclaration(ancestor)) {
      return true;
    }
  }
  if (!scriptScope) {
    return false;
  }
  if (statement.parent === declaration.getSourceFile()) {
    return true;
  }
  // A script-scope `var` inside a block (`if (...) { var x }`) is still a global.
  return (list.flags & ts.NodeFlags.BlockScoped) === 0 && !insideFunction(statement);
}

function insideFunction(node: ts.Node): boolean {
  for (let ancestor = node.parent; ancestor && !ts.isSourceFile(ancestor); ancestor = ancestor.parent) {
    if (ts.isFunctionLike(ancestor) || ts.isClassStaticBlockDeclaration(ancestor)) {
      return true;
    }
  }
  return false;
}

function isCommonJsExportsTarget(expression: ts.Expression): boolean {
  if (ts.isIdentifier(expression)) {
    return expression.text === "exports";
  }
  return (
    ts.isPropertyAccessExpression(expression) &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === "module" &&
    expression.name.text === "exports"
  );
}

function isJavaScriptFile(fileName: string): boolean {
  return /\.[cm]?jsx?$/iu.test(fileName);
}
