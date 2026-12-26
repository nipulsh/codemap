import * as ts from 'typescript';
import { basename, extname } from 'node:path';
import { hashContent } from '../utils/hash';
import { looksLikeComponent } from './extractSymbols';

/**
 * Declaration kinds stored in the symbol index. A superset of the graph's
 * symbol kinds: the graph decides what to show, the index stores everything.
 */
export type DeclarationKind =
  | 'Function'
  | 'Component'
  | 'Class'
  | 'Method'
  | 'Interface'
  | 'Enum'
  | 'Object'
  | 'TypeAlias'
  | 'Variable';

export interface Declaration {
  /** Simple name (`getUser`). */
  name: string;
  /** Name within the file (`UserService.getUser`); unique per file + kind. */
  qualifiedName: string;
  kind: DeclarationKind;
  parameters: string[];
  /** 1-based. */
  line: number;
  exported: boolean;
  /** This declaration is the module's default export. */
  defaultExport?: boolean;
  /** Hash of the declaration's tokens: ignores whitespace and comments. */
  hash: string;
}

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.FunctionExpression
  | ts.ArrowFunction
  | ts.MethodDeclaration
  | ts.ConstructorDeclaration
  | ts.AccessorDeclaration;

function lineOf(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  const mods = ts.canHaveModifiers(node) ? ts.getModifiers(node) : undefined;
  return !!mods?.some((m) => m.kind === kind);
}

/** Token-stream hash: whitespace and comments are trivia, so they never count. */
export function declarationHash(sf: ts.SourceFile, node: ts.Node): string {
  const parts: string[] = [];
  const walk = (n: ts.Node): void => {
    const children = n.getChildren(sf);
    if (children.length === 0) {
      if (n.kind === ts.SyntaxKind.EndOfFileToken) {
        return;
      }
      const text = n.getText(sf);
      parts.push(n.kind === ts.SyntaxKind.JsxText ? text.replace(/\s+/g, ' ').trim() : text);
      return;
    }
    for (const c of children) {
      walk(c);
    }
  };
  walk(node);
  return hashContent(parts.join('\u0001'));
}

function parameterList(sf: ts.SourceFile, fn: FunctionLike | undefined): string[] {
  if (!fn) {
    return [];
  }
  return fn.parameters.map((p) => {
    const name = p.name.getText(sf).replace(/\s+/g, ' ');
    if (p.dotDotDotToken) {
      return `...${name}`;
    }
    return p.questionToken || p.initializer ? `${name}?` : name;
  });
}

function isFunctionExpr(node: ts.Node | undefined): node is ts.ArrowFunction | ts.FunctionExpression {
  return !!node && (ts.isArrowFunction(node) || ts.isFunctionExpression(node));
}

function memberName(name: ts.PropertyName | undefined): string | undefined {
  if (!name) {
    return undefined;
  }
  if (ts.isIdentifier(name) || ts.isPrivateIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return undefined;
}

/** `exports.x` / `module.exports.x` → `x`; `module.exports` → `''`. */
function commonJsTarget(expr: ts.Expression): string | undefined {
  if (!ts.isPropertyAccessExpression(expr)) {
    return undefined;
  }
  const obj = expr.expression;
  const prop = expr.name.text;
  if (ts.isIdentifier(obj) && obj.text === 'module' && prop === 'exports') {
    return '';
  }
  if (ts.isIdentifier(obj) && obj.text === 'exports') {
    return prop;
  }
  if (
    ts.isPropertyAccessExpression(obj) &&
    ts.isIdentifier(obj.expression) &&
    obj.expression.text === 'module' &&
    obj.name.text === 'exports'
  ) {
    return prop;
  }
  return undefined;
}

/**
 * Every top-level declaration in a file, plus class methods and object-literal
 * function members, for the persistent symbol index.
 */
export function extractDeclarations(sf: ts.SourceFile): Declaration[] {
  const fileBase = basename(sf.fileName, extname(sf.fileName));
  const out: Declaration[] = [];
  const keys = new Map<string, number>();
  const exportedLocals = new Set<string>();
  const defaultLocals = new Set<string>();

  const push = (
    d: Omit<Declaration, 'hash' | 'line'>,
    node: ts.Node,
    hasBody = true,
  ): void => {
    const key = `${d.kind}:${d.qualifiedName}`;
    const existing = keys.get(key);
    const full: Declaration = { ...d, line: lineOf(sf, node), hash: declarationHash(sf, node) };
    if (existing !== undefined) {
      // Overloads: the implementation (with a body) wins over signatures.
      if (hasBody) {
        out[existing] = { ...full, exported: full.exported || out[existing].exported };
      }
      return;
    }
    keys.set(key, out.length);
    out.push(full);
  };

  const functionKind = (name: string, node: ts.Node): DeclarationKind =>
    looksLikeComponent(name, node, sf) ? 'Component' : 'Function';

  const pushObjectMembers = (owner: string, obj: ts.ObjectLiteralExpression, exported: boolean, qualify: boolean): void => {
    for (const prop of obj.properties) {
      let name: string | undefined;
      let fn: FunctionLike | undefined;
      if (ts.isMethodDeclaration(prop) || ts.isGetAccessorDeclaration(prop) || ts.isSetAccessorDeclaration(prop)) {
        name = memberName(prop.name);
        fn = prop;
      } else if (ts.isPropertyAssignment(prop) && isFunctionExpr(prop.initializer)) {
        name = memberName(prop.name);
        fn = prop.initializer;
      } else if (ts.isShorthandPropertyAssignment(prop) && !qualify) {
        exportedLocals.add(prop.name.text);
      }
      if (!name || !fn) {
        continue;
      }
      push(
        {
          name,
          qualifiedName: qualify ? `${owner}.${name}` : name,
          kind: qualify ? 'Method' : 'Function',
          parameters: parameterList(sf, fn),
          exported,
        },
        prop,
      );
    }
  };

  const pushClass = (cls: ts.ClassDeclaration | ts.ClassExpression, name: string, exported: boolean, isDefault: boolean): void => {
    push(
      {
        name,
        qualifiedName: name,
        kind: looksLikeComponent(name, cls, sf) ? 'Component' : 'Class',
        parameters: [],
        exported,
        ...(isDefault ? { defaultExport: true } : {}),
      },
      cls,
    );
    for (const member of cls.members) {
      let mName: string | undefined;
      let fn: FunctionLike | undefined;
      let hasBody = true;
      if (ts.isConstructorDeclaration(member)) {
        mName = 'constructor';
        fn = member;
        hasBody = !!member.body;
      } else if (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) {
        mName = memberName(member.name);
        fn = member;
        hasBody = !!member.body;
      } else if (ts.isPropertyDeclaration(member) && isFunctionExpr(member.initializer)) {
        mName = memberName(member.name);
        fn = member.initializer;
      }
      if (!mName || !fn) {
        continue;
      }
      push(
        {
          name: mName,
          qualifiedName: `${name}.${mName}`,
          kind: 'Method',
          parameters: parameterList(sf, fn),
          exported,
        },
        member,
        hasBody,
      );
    }
  };

  /** A value assigned as an export (CJS or `export default <expr>`). */
  const pushExportedValue = (value: ts.Expression, name: string, isDefault: boolean, node: ts.Node): void => {
    const def = isDefault ? { defaultExport: true } : {};
    if (isFunctionExpr(value)) {
      const fnName = ts.isFunctionExpression(value) && value.name ? value.name.text : name;
      push({ name: fnName, qualifiedName: fnName, kind: functionKind(fnName, value), parameters: parameterList(sf, value), exported: true, ...def }, node);
    } else if (ts.isClassExpression(value)) {
      pushClass(value, value.name?.text ?? name, true, isDefault);
    } else if (ts.isObjectLiteralExpression(value)) {
      push({ name, qualifiedName: name, kind: 'Object', parameters: [], exported: true, ...def }, node);
      pushObjectMembers(name, value, true, true);
    } else if (ts.isIdentifier(value)) {
      exportedLocals.add(value.text);
      if (isDefault) {
        defaultLocals.add(value.text);
      }
    } else {
      push({ name, qualifiedName: name, kind: 'Variable', parameters: [], exported: true, ...def }, node);
    }
  };

  for (const stmt of sf.statements) {
    const exported = hasModifier(stmt, ts.SyntaxKind.ExportKeyword);
    const isDefault = hasModifier(stmt, ts.SyntaxKind.DefaultKeyword);

    if (ts.isFunctionDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? fileBase : undefined);
      if (name) {
        push(
          { name, qualifiedName: name, kind: functionKind(name, stmt), parameters: parameterList(sf, stmt), exported, ...(isDefault ? { defaultExport: true } : {}) },
          stmt,
          !!stmt.body,
        );
      }
    } else if (ts.isClassDeclaration(stmt)) {
      const name = stmt.name?.text ?? (isDefault ? fileBase : undefined);
      if (name) {
        pushClass(stmt, name, exported, isDefault);
      }
    } else if (ts.isInterfaceDeclaration(stmt)) {
      push({ name: stmt.name.text, qualifiedName: stmt.name.text, kind: 'Interface', parameters: [], exported }, stmt);
    } else if (ts.isEnumDeclaration(stmt)) {
      push({ name: stmt.name.text, qualifiedName: stmt.name.text, kind: 'Enum', parameters: [], exported }, stmt);
    } else if (ts.isTypeAliasDeclaration(stmt)) {
      push({ name: stmt.name.text, qualifiedName: stmt.name.text, kind: 'TypeAlias', parameters: [], exported }, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name)) {
          continue;
        }
        const name = decl.name.text;
        const init = decl.initializer;
        if (isFunctionExpr(init)) {
          push({ name, qualifiedName: name, kind: functionKind(name, decl), parameters: parameterList(sf, init), exported }, decl);
        } else if (init && ts.isCallExpression(init) && /^[A-Z]/.test(name) && /memo|forwardRef|styled/.test(init.expression.getText(sf))) {
          const inner = init.arguments.find(isFunctionExpr);
          push({ name, qualifiedName: name, kind: 'Component', parameters: parameterList(sf, inner), exported }, decl);
        } else if (init && ts.isObjectLiteralExpression(init)) {
          push({ name, qualifiedName: name, kind: 'Object', parameters: [], exported }, decl);
          pushObjectMembers(name, init, exported, true);
        } else {
          push({ name, qualifiedName: name, kind: 'Variable', parameters: [], exported }, decl);
        }
      }
    } else if (ts.isExportAssignment(stmt) && !stmt.isExportEquals) {
      pushExportedValue(stmt.expression, fileBase, true, stmt);
    } else if (ts.isExportAssignment(stmt) && stmt.isExportEquals) {
      pushExportedValue(stmt.expression, fileBase, true, stmt);
    } else if (ts.isExportDeclaration(stmt) && !stmt.moduleSpecifier && stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
      for (const el of stmt.exportClause.elements) {
        const local = (el.propertyName ?? el.name).text;
        exportedLocals.add(local);
        if (el.name.text === 'default') {
          defaultLocals.add(local);
        }
      }
    } else if (
      ts.isExpressionStatement(stmt) &&
      ts.isBinaryExpression(stmt.expression) &&
      stmt.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const target = commonJsTarget(stmt.expression.left);
      if (target === undefined) {
        continue;
      }
      const value = stmt.expression.right;
      if (target === '') {
        // module.exports = …
        if (ts.isObjectLiteralExpression(value)) {
          pushObjectMembers(fileBase, value, true, false);
        } else {
          pushExportedValue(value, fileBase, true, stmt);
        }
      } else {
        pushExportedValue(value, target, false, stmt);
      }
    }
  }

  for (const d of out) {
    if (d.qualifiedName === d.name && exportedLocals.has(d.name)) {
      d.exported = true;
    }
    if (d.qualifiedName === d.name && defaultLocals.has(d.name)) {
      d.defaultExport = true;
    }
  }
  // Methods inherit their owner's final export flag (e.g. `export { Store }`).
  const ownerExported = new Map(out.filter((d) => d.kind !== 'Method').map((d) => [d.qualifiedName, d.exported]));
  for (const d of out) {
    if (d.kind === 'Method') {
      const owner = d.qualifiedName.slice(0, d.qualifiedName.lastIndexOf('.'));
      if (ownerExported.get(owner)) {
        d.exported = true;
      }
    }
  }
  return out;
}
