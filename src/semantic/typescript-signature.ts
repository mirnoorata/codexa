import { createHash } from "node:crypto";
import path from "node:path";
import ts from "typescript";

/**
 * What another file can observe of a source file through the type checker,
 * hashed. Incremental semantic indexing reanalyzes the importers of a changed
 * file only when this signature changes, so it must over-approximate: two
 * texts with equal signatures must resolve every external reference the same
 * way.
 *
 * The signature is the file's syntax tree: each node's kind and tokens,
 * without whitespace and comments, with function bodies blanked where the
 * body cannot influence a type: functions, methods, arrows and getters with
 * an explicit return type, plus setters (TypeScript only). An edit inside
 * such a body, or to comments and formatting, leaves the signature unchanged.
 * Node kinds keep line breaks that change the parse, such as one after
 * `return` or before `++`, which the tokens alone would hide. Comments before
 * the first token stay when they hold directives or pragmas (`/// <reference>`,
 * `@jsxImportSource`), which the compiler reads. Constructors stay, because
 * under `noImplicitAny` their assignments infer property types. JavaScript
 * files keep their full text, because JSDoc comments and constructor
 * assignments define types there.
 */
export function semanticSignature(sourceFile: ts.SourceFile): string {
  if (isJavaScriptFile(sourceFile.fileName)) {
    return hash(sourceFile.text);
  }
  const text = sourceFile.text;
  const tokens: string[] = (ts.getLeadingCommentRanges(text, 0) ?? [])
    .map((range) => text.slice(range.pos, range.end))
    .filter((comment) => /^\/\/\/\s*<|@[A-Za-z]/u.test(comment));
  const scanner = ts.createScanner(sourceFile.languageVersion, true, sourceFile.languageVariant, text);
  // Between a node's children lie only punctuation, keywords and trivia:
  // literals, template pieces, regular expressions and JSX text are nodes, so
  // a plain scan here never misreads them as comments.
  const scanGap = (start: number, end: number): void => {
    if (start >= end) return;
    scanner.setText(text, start, end - start);
    for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
      tokens.push(scanner.getTokenText());
    }
  };
  const visit = (node: ts.Node): void => {
    tokens.push(`\u0001${node.kind}`);
    let cursor = node.pos;
    let leaf = true;
    ts.forEachChild(node, (child) => {
      leaf = false;
      scanGap(cursor, child.pos);
      if (child === typeIndependentBody(node)) {
        tokens.push("{}");
      } else {
        visit(child);
      }
      cursor = child.end;
    });
    if (leaf) {
      tokens.push(text.slice(node.getStart(sourceFile), node.end));
    } else {
      scanGap(cursor, node.end);
    }
    tokens.push("\u0002");
  };
  visit(sourceFile);
  return hash(tokens.join(" "));
}

export interface DeclarationLocators {
  byNode: Map<ts.Node, string>;
  byLocator: Map<string, ts.Node>;
}

/**
 * Position-independent keys for the declarations the signature covers:
 * `describe` names a declaration (qualified name and kind), and the key adds
 * its ordinal among equally named declarations in source order. Declarations
 * inside bodies the signature ignores get no key, so a body edit can never
 * shift another declaration's key.
 */
export function declarationLocators(sourceFile: ts.SourceFile, describe: (node: ts.Node) => string | undefined): DeclarationLocators {
  const byNode = new Map<ts.Node, string>();
  const byLocator = new Map<string, ts.Node>();
  const ordinals = new Map<string, number>();
  const javascript = isJavaScriptFile(sourceFile.fileName);
  const visit = (node: ts.Node): void => {
    const name = describe(node);
    if (name !== undefined) {
      const ordinal = ordinals.get(name) ?? 0;
      ordinals.set(name, ordinal + 1);
      const locator = `${name}\0${ordinal}`;
      byNode.set(node, locator);
      byLocator.set(locator, node);
    }
    if (!javascript && typeIndependentBody(node)) {
      // Visit everything but the ignored body.
      ts.forEachChild(node, (child) => {
        if (child !== typeIndependentBody(node)) visit(child);
      });
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { byNode, byLocator };
}

function typeIndependentBody(node: ts.Node): ts.Node | undefined {
  if (ts.isSetAccessorDeclaration(node)) {
    return node.body;
  }
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node)) &&
    node.type
  ) {
    return node.body;
  }
  return undefined;
}

interface InternalSourceFile {
  commonJsModuleIndicator?: unknown;
}

/**
 * True when the file can change what other files resolve without being
 * imported: global scripts (no module syntax), `declare global` blocks,
 * module augmentations, UMD `export as namespace` globals, and triple-slash
 * directives, which pull files or type packages into the whole program. Such
 * files are part of every partial program, and a signature change that
 * reaches one forces a full semantic pass.
 */
export function affectsGlobalScope(sourceFile: ts.SourceFile): boolean {
  // CommonJS JavaScript is module-scoped for the checker even without ES syntax.
  const isModule = ts.isExternalModule(sourceFile) || Boolean((sourceFile as unknown as InternalSourceFile).commonJsModuleIndicator);
  if (!isModule) {
    return true;
  }
  if (sourceFile.referencedFiles.length > 0 || sourceFile.typeReferenceDirectives.length > 0 || sourceFile.libReferenceDirectives.length > 0) {
    return true;
  }
  return sourceFile.statements.some(
    (statement) =>
      ts.isNamespaceExportDeclaration(statement) ||
      (ts.isModuleDeclaration(statement) && (ts.isStringLiteral(statement.name) || (statement.flags & ts.NodeFlags.GlobalAugmentation) !== 0))
  );
}

/**
 * Repository files this file's analysis may depend on directly: module
 * imports (static, dynamic, `require`, import types), triple-slash path
 * references, and JSDoc `import("…")` types. Over-approximation is safe; a
 * missed dependency is not, so the analyzed file's resolved targets are
 * merged in by the caller as well.
 */
export function directDependencies(
  sourceFile: ts.SourceFile,
  resolveModule: (specifier: string, containingFile: string) => string | undefined,
  repoPathFor: (absolutePath: string) => string | undefined
): string[] {
  const info = ts.preProcessFile(sourceFile.text, true, true);
  const dependencies = new Set<string>();
  const specifiers = new Set(info.importedFiles.map((file) => file.fileName));
  for (const match of sourceFile.text.matchAll(/import\(\s*["'`]([^"'`]+)["'`]\s*\)/gu)) {
    specifiers.add(match[1]);
  }
  for (const specifier of specifiers) {
    const resolved = resolveModule(specifier, sourceFile.fileName);
    if (resolved) {
      dependencies.add(resolved);
    }
  }
  for (const reference of info.referencedFiles) {
    const resolved = repoPathFor(path.resolve(path.dirname(sourceFile.fileName), reference.fileName));
    if (resolved) {
      dependencies.add(resolved);
    }
  }
  return [...dependencies].sort();
}

function isJavaScriptFile(fileName: string): boolean {
  return /\.[cm]?jsx?$/iu.test(fileName);
}

function hash(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}
