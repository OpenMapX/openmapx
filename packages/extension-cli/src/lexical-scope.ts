import ts from "typescript";

function isBlockScope(node: ts.Node): boolean {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseBlock(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node) ||
    ts.isFunctionLike(node)
  );
}

/** The scope shadowed by a local declaration, including destructured bindings. */
export function scopeOfDeclaration(declaration: ts.Node): ts.Node | undefined {
  let node: ts.Node = declaration;
  // A parameter, or a binding element inside one, shadows within its function.
  while (
    ts.isBindingElement(node) ||
    ts.isObjectBindingPattern(node) ||
    ts.isArrayBindingPattern(node)
  ) {
    node = node.parent;
  }
  if (ts.isParameter(node)) return node.parent;
  const functionScoped =
    ts.isVariableDeclaration(node) &&
    ts.isVariableDeclarationList(node.parent) &&
    (node.parent.flags & ts.NodeFlags.BlockScoped) === 0;
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (functionScoped ? ts.isFunctionLike(scope) || ts.isSourceFile(scope) : isBlockScope(scope)) {
      return scope;
    }
  }
  return undefined;
}

export function isShadowedAt(node: ts.Node, scopes: ReadonlySet<ts.Node> | undefined): boolean {
  if (!scopes) return false;
  for (let scope: ts.Node | undefined = node.parent; scope; scope = scope.parent) {
    if (scopes.has(scope)) return true;
  }
  return false;
}
