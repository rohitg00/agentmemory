import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { z } from "zod";
import { input as workspaceInput } from "../src/functions/workspace-schema.js";

type Role = "body" | "query" | "either";
type JsonType = "string" | "number" | "integer" | "boolean" | "array" | "object";

interface Field {
  guarded: Set<JsonType>;
  used: Set<JsonType>;
  enumValues?: string[];
  defaultValue?: string;
  required: boolean;
}

interface Analysis {
  fallback: "body" | "query";
  body: Map<string, Field>;
  query: Map<string, Field>;
  forwardsBody: boolean;
  readsBody: boolean;
  statuses: Set<number>;
  statusTypes: Map<number, Set<string>>;
  plainStatuses: Set<number>;
  contentTypes: Set<string>;
  calls: Set<string>;
  checksAuth: boolean;
  alternatives: Array<Array<{ name: string; schema: Record<string, unknown> }>>;
}

interface Route {
  path: string;
  method: string;
  functionId: string;
  authMiddleware: boolean;
}

const ROUTE_DIRS = ["triggers", "mcp"];
const CONTENT_TYPE = /^(text\/html|text\/event-stream|text\/plain|text\/markdown|application\/x-ndjson)\b/;
const INTEGER_PARSERS = new Set(["parseInt", "parseOptionalInt", "parseOptionalPositiveInt"]);
const NUMBER_PARSERS = new Set(["Number", "parseFloat", "parseOptionalFiniteNumber"]);
const NONBLANK_PARSERS = new Set(["asNonEmptyString"]);
const AUTH_CHECKS = new Set(["checkAuth"]);
const MAX_DEPTH = 4;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return walk(path);
    return path.endsWith(".ts") && !path.endsWith(".d.ts") ? [path] : [];
  });
}

function unwrap(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    if (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression(current)) {
      current = current.expression;
    } else if (ts.isBinaryExpression(current) && (current.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || current.operatorToken.kind === ts.SyntaxKind.BarBarToken)) {
      current = current.left;
    } else {
      return current;
    }
  }
}

function literal(node: ts.Node | undefined): string | undefined {
  return node && ts.isStringLiteralLike(node) ? node.text : undefined;
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  for (const item of object.properties) {
    if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text === name) return item.initializer;
  }
  return undefined;
}

function isFunctionLike(node: ts.Node): node is ts.FunctionLikeDeclaration {
  return ts.isArrowFunction(node) || ts.isFunctionExpression(node) || ts.isFunctionDeclaration(node) || ts.isMethodDeclaration(node);
}

class SourceIndex {
  readonly sources: ts.SourceFile[];
  readonly functions = new Map<string, ts.FunctionLikeDeclaration>();
  readonly constants = new Map<string, ts.Expression>();
  readonly registered = new Map<string, ts.Expression>();

  constructor(srcDir: string) {
    this.sources = walk(srcDir).map((file) =>
      ts.createSourceFile(relative(srcDir, file), readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
    for (const source of this.sources) {
      for (const statement of source.statements) {
        if (ts.isFunctionDeclaration(statement) && statement.name && !this.functions.has(statement.name.text)) {
          this.functions.set(statement.name.text, statement);
        }
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue;
          const initializer = unwrap(declaration.initializer);
          if (isFunctionLike(initializer) && !this.functions.has(declaration.name.text)) this.functions.set(declaration.name.text, initializer);
          if (!this.constants.has(declaration.name.text)) this.constants.set(declaration.name.text, initializer);
        }
      }
    }
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "registerFunction") {
        const [id, handler] = node.arguments;
        const name = id ? literal(id) : undefined;
        if (name && handler && !this.registered.has(name)) this.registered.set(name, handler);
      }
      ts.forEachChild(node, visit);
    };
    for (const source of this.sources) visit(source);
  }

  stringConstant(node: ts.Expression | undefined): string | undefined {
    if (!node) return undefined;
    const value = literal(node);
    if (value !== undefined) return value;
    return ts.isIdentifier(node) ? literal(this.constants.get(node.text)) : undefined;
  }

  private readonly declarations = new Map<ts.SourceFile, Map<string, Array<{ pos: number; value: ts.Expression }>>>();

  localDeclaration(name: string, at: ts.Node): ts.Expression | undefined {
    const source = at.getSourceFile();
    let byName = this.declarations.get(source);
    if (!byName) {
      const collected = new Map<string, Array<{ pos: number; value: ts.Expression }>>();
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
          const list = collected.get(node.name.text) ?? [];
          list.push({ pos: node.pos, value: unwrap(node.initializer) });
          collected.set(node.name.text, list);
        }
        ts.forEachChild(node, visit);
      };
      visit(source);
      this.declarations.set(source, collected);
      byName = collected;
    }
    return byName.get(name)?.filter((entry) => entry.pos <= at.pos).at(-1)?.value;
  }

  stringList(node: ts.Expression | undefined): string[] {
    if (!node) return [];
    const value = unwrap(node);
    if (ts.isArrayLiteralExpression(value)) return value.elements.flatMap((element) => literal(element) ?? []);
    if (ts.isIdentifier(value)) {
      const constant = this.constants.get(value.text);
      return constant && constant !== value ? this.stringList(constant) : [];
    }
    return [];
  }
}

function emptyAnalysis(fallback: "body" | "query"): Analysis {
  return { fallback, body: new Map(), query: new Map(), forwardsBody: false, readsBody: false, statuses: new Set(), statusTypes: new Map(), plainStatuses: new Set(), contentTypes: new Set(), calls: new Set(), checksAuth: false, alternatives: [] };
}

function addField(analysis: Analysis, role: Role, name: string, types: JsonType[] = [], guarded = false, enumValues?: string[], defaultValue?: string): Field | undefined {
  if (!name || name === "length") return undefined;
  const fields = analysis[role === "either" ? analysis.fallback : role];
  const field = fields.get(name) ?? { guarded: new Set<JsonType>(), used: new Set<JsonType>(), required: false };
  for (const type of types) (guarded ? field.guarded : field.used).add(type);
  if (enumValues && enumValues.length > 0 && !field.enumValues) field.enumValues = enumValues;
  if (defaultValue !== undefined && field.defaultValue === undefined) field.defaultValue = defaultValue;
  fields.set(name, field);
  return field;
}

function typeofName(node: ts.Node): JsonType | undefined {
  const name = literal(node);
  return name === "string" || name === "number" || name === "boolean" || name === "object" ? name : undefined;
}

function isArrayCheck(call: ts.Node): boolean {
  return ts.isCallExpression(call) && ts.isPropertyAccessExpression(call.expression) && ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === "Array" && call.expression.name.text === "isArray";
}

function containsIdentifier(node: ts.Node, names: Set<string>): boolean {
  if (ts.isIdentifier(node) && names.has(node.text)) return true;
  return ts.forEachChild(node, (child) => containsIdentifier(child, names) || undefined) ?? false;
}

function parameterTypes(fn: ts.FunctionLikeDeclaration, position: number): JsonType[] {
  const parameter = fn.parameters[position]?.name;
  if (!parameter || !ts.isIdentifier(parameter) || !fn.body) return [];
  const names = new Set([parameter.text]);
  const found = new Set<JsonType>();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && containsIdentifier(node.initializer, names)) names.add(node.name.text);
    if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression) && names.has(node.expression.text) && ts.isBinaryExpression(node.parent)) {
      const type = typeofName(node.parent.left === node ? node.parent.right : node.parent.left);
      if (type) found.add(type);
    }
    if (ts.isCallExpression(node) && isArrayCheck(node) && node.arguments[0] && ts.isIdentifier(node.arguments[0]) && names.has(node.arguments[0].text)) found.add("array");
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return [...found];
}

function enclosingGuardIf(node: ts.Node): ts.IfStatement | undefined {
  for (let child = node, parent = node.parent; parent && !isFunctionLike(parent); child = parent, parent = parent.parent) {
    if (ts.isIfStatement(parent) && parent.expression === child) return parent;
  }
  return undefined;
}

function isGuardCondition(node: ts.Node): boolean {
  return enclosingGuardIf(node) !== undefined;
}

function isRejectionIf(statement: ts.IfStatement | undefined): boolean {
  return Boolean(statement && numericLiterals(statement.thenStatement).some((status) => status >= 400 && status < 500));
}

function isNegated(node: ts.Node): boolean {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent)) current = current.parent;
  return ts.isPrefixUnaryExpression(current.parent) && current.parent.operator === ts.SyntaxKind.ExclamationToken;
}

function inferDefault(access: ts.Node): string | undefined {
  let node: ts.Node = access;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (
    ts.isBinaryExpression(parent) &&
    parent.left === node &&
    (parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken)
  ) {
    return literal(parent.right);
  }
  return undefined;
}

function targetFieldDefaults(fn: ts.FunctionLikeDeclaration): Map<string, string> {
  const defaults = new Map<string, string>();
  const parameter = fn.parameters[0]?.name;
  if (!parameter || !ts.isIdentifier(parameter) || !fn.body) return defaults;
  const visit = (node: ts.Node): void => {
    if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(unwrap(node.expression)) && (unwrap(node.expression) as ts.Identifier).text === parameter.text) {
      const fallback = inferDefault(node);
      if (fallback !== undefined && !defaults.has(node.name.text)) defaults.set(node.name.text, fallback);
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return defaults;
}

function inferEnum(index: SourceIndex, access: ts.Node): string[] | undefined {
  let node: ts.Node = access;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (
    ts.isCallExpression(parent) &&
    parent.arguments[0] === node &&
    ts.isPropertyAccessExpression(parent.expression) &&
    parent.expression.name.text === "includes" &&
    isNegated(parent) &&
    isRejectionIf(enclosingGuardIf(parent))
  ) {
    const values = index.stringList(parent.expression.expression);
    if (values.length > 0) return values;
  }
  return undefined;
}

function inferType(index: SourceIndex, access: ts.Node, role: Role): JsonType[] {
  let node: ts.Node = access;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (ts.isTypeOfExpression(parent) && ts.isBinaryExpression(parent.parent)) {
    const type = typeofName(parent.parent.left === parent ? parent.parent.right : parent.parent.left);
    return type ? [type] : [];
  }
  if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
    if (isArrayCheck(parent)) {
      if (!isNegated(parent) && isRejectionIf(enclosingGuardIf(parent))) return [];
      return ["array"];
    }
    const callee = parent.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    if (INTEGER_PARSERS.has(name)) return ["integer"];
    if (NUMBER_PARSERS.has(name)) return ["number"];
    const target = index.functions.get(name);
    if (target && role === "body") return parameterTypes(target, 0);
  }
  if (ts.isBinaryExpression(parent) && (parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
    const other = parent.left === node ? parent.right : parent.left;
    if (role === "query" && (literal(other) === "true" || literal(other) === "false")) return ["boolean"];
    if (role === "body" && (other.kind === ts.SyntaxKind.TrueKeyword || other.kind === ts.SyntaxKind.FalseKeyword)) return ["boolean"];
  }
  return [];
}

function orTerms(node: ts.Expression): ts.Expression[] {
  const value = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.BarBarToken) return [...orTerms(value.left), ...orTerms(value.right)];
  return [value];
}

function andTerms(node: ts.Expression): ts.Expression[] {
  const value = ts.isParenthesizedExpression(node) ? node.expression : node;
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return [...andTerms(value.left), ...andTerms(value.right)];
  return [value];
}

function isUnconditional(statement: ts.Node): boolean {
  for (let parent = statement.parent; parent; parent = parent.parent) {
    if (isFunctionLike(parent)) return true;
    if (!ts.isBlock(parent) && !ts.isTryStatement(parent)) return false;
  }
  return false;
}

function forOfValues(index: SourceIndex, node: ts.Node, name: string): string[] {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
    const variable = parent.initializer.declarations[0]?.name;
    if (variable && ts.isIdentifier(variable) && variable.text === name) return index.stringList(parent.expression);
  }
  return [];
}

function numericLiterals(node: ts.Node): number[] {
  const out: number[] = [];
  const visit = (child: ts.Node): void => {
    if (ts.isNumericLiteral(child)) {
      const value = Number(child.text);
      if (Number.isInteger(value) && value >= 100 && value <= 599) out.push(value);
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return out;
}

function returnedStatuses(fn: ts.FunctionLikeDeclaration): number[] {
  if (!fn.body) return [];
  if (!ts.isBlock(fn.body)) return numericLiterals(fn.body);
  const out: number[] = [];
  const visit = (node: ts.Node): void => {
    if (node !== fn && isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) out.push(...numericLiterals(node.expression));
    ts.forEachChild(node, visit);
  };
  ts.forEachChild(fn.body, visit);
  return out;
}

function analyze(
  index: SourceIndex,
  root: ts.Node,
  analysis: Analysis,
  roles: Map<string, Role>,
  depth: number,
  seen: Set<ts.Node>,
): void {
  if (seen.has(root) || depth > MAX_DEPTH) return;
  seen.add(root);
  const requestNames = new Set<string>();
  const aliases = new Map(roles);
  const fieldAliases = new Map<string, { role: Role; name: string }>();
  const derivedFields = new Map<string, { role: Role; name: string; nonblank: boolean }>();

  const fieldOf = (expression: ts.Expression): { role: Role; name: string } | undefined => {
    const node = unwrap(expression);
    if (ts.isIdentifier(node)) return fieldAliases.get(node.text);
    if (ts.isPropertyAccessExpression(node)) {
      const role = roleOf(node.expression);
      return role ? { role, name: node.name.text } : undefined;
    }
    if (ts.isElementAccessExpression(node)) {
      const role = roleOf(node.expression);
      const name = literal(node.argumentExpression);
      return role && name !== undefined ? { role, name } : undefined;
    }
    return undefined;
  };

  const recordField = (node: ts.Node, role: Role, name: string): void => {
    const enumValues = inferEnum(index, node);
    const types = inferType(index, node, role);
    if (enumValues && types.length === 0) types.push("string");
    addField(analysis, role, name, types, isGuardCondition(node), enumValues, inferDefault(node));
  };

  const missingField = (term: ts.Expression): { role: Role; name: string; schema: Record<string, unknown> } | undefined => {
    let target: ts.Expression | undefined;
    let schema: Record<string, unknown> = {};
    if (ts.isPrefixUnaryExpression(term) && term.operator === ts.SyntaxKind.ExclamationToken) {
      const operand = unwrap(term.operand);
      target = isArrayCheck(operand) ? (operand as ts.CallExpression).arguments[0] : operand;
    } else if (ts.isBinaryExpression(term) && term.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken) {
      const typeCheck = [term.left, term.right].find((value) => ts.isTypeOfExpression(value));
      if (typeCheck && ts.isTypeOfExpression(typeCheck)) target = typeCheck.expression;
      else if (term.right.kind === ts.SyntaxKind.TrueKeyword) {
        target = term.left;
        schema = { const: true };
      }
    }
    if (!target) return undefined;
    const derived = ts.isIdentifier(unwrap(target)) ? derivedFields.get((unwrap(target) as ts.Identifier).text) : undefined;
    if (derived) return { role: derived.role, name: derived.name, schema: derived.nonblank ? { type: "string", pattern: "\\S" } : {} };
    const field = fieldOf(target);
    return field ? { ...field, schema } : undefined;
  };

  const markRequired = (statement: ts.IfStatement): void => {
    if (depth > 0 || !isUnconditional(statement)) return;
    if (!numericLiterals(statement.thenStatement).some((status) => status >= 400 && status < 500)) return;
    for (const term of orTerms(statement.expression)) {
      const alternatives = andTerms(term).map(missingField);
      if (alternatives.length > 1) {
        if (alternatives.every((alt) => alt && alt.role !== "query")) {
          analysis.alternatives.push(alternatives.map((alt) => ({ name: alt!.name, schema: alt!.schema })));
          for (const alt of alternatives) addField(analysis, alt!.role, alt!.name);
        }
        continue;
      }
      const field = alternatives[0];
      if (field) {
        const entry = addField(analysis, field.role, field.name);
        if (entry) entry.required = true;
      }
    }
  };

  const recordResponse = (object: ts.ObjectLiteralExpression): void => {
    const code = property(object, "status_code");
    if (!code || !ts.isNumericLiteral(code)) return;
    const status = Number(code.text);
    analysis.statuses.add(status);
    const headers = property(object, "headers");
    const type = headers && ts.isObjectLiteralExpression(headers)
      ? headers.properties.flatMap((item) =>
          ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text.toLowerCase() === "content-type"
            ? [literal(item.initializer)?.split(";")[0]]
            : [])[0]
      : undefined;
    if (type) {
      const types = analysis.statusTypes.get(status) ?? new Set<string>();
      types.add(type);
      analysis.statusTypes.set(status, types);
    } else {
      analysis.plainStatuses.add(status);
    }
  };

  const roleOf = (expression: ts.Expression): Role | undefined => {
    const node = unwrap(expression);
    if (ts.isConditionalExpression(node)) {
      const whenTrue = roleOf(node.whenTrue);
      const whenFalse = roleOf(node.whenFalse);
      if (whenTrue && whenFalse && whenTrue !== whenFalse) return "either";
      return whenTrue ?? whenFalse;
    }
    if (ts.isIdentifier(node)) return aliases.get(node.text);
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && ts.isIdentifier(unwrap(node.expression))) {
      const owner = (unwrap(node.expression) as ts.Identifier).text;
      if (!requestNames.has(owner)) return undefined;
      const key = ts.isPropertyAccessExpression(node) ? node.name.text : literal(node.argumentExpression);
      if (key === "body") return "body";
      if (key === "query_params") return "query";
    }
    return undefined;
  };

  const collectStatusInitializer = (value: ts.Expression): void => {
    const node = unwrap(value);
    if (ts.isIdentifier(node)) {
      const declared = index.localDeclaration(node.text, node);
      if (declared) for (const status of numericLiterals(declared)) analysis.statuses.add(status);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const fn = index.functions.get(node.expression.text);
      if (fn) for (const status of returnedStatuses(fn)) analysis.statuses.add(status);
    } else {
      for (const status of numericLiterals(node)) analysis.statuses.add(status);
    }
  };

  const visit = (node: ts.Node): void => {
    if (isFunctionLike(node)) {
      const first = node.parameters[0]?.name;
      if (first && ts.isIdentifier(first) && /req|request/i.test(first.text)) requestNames.add(first.text);
    }
    if (ts.isVariableDeclaration(node) && node.initializer) {
      const role = roleOf(node.initializer);
      if (role && ts.isIdentifier(node.name)) aliases.set(node.name.text, role);
      const field = role ? undefined : fieldOf(node.initializer);
      if (field && ts.isIdentifier(node.name)) fieldAliases.set(node.name.text, field);
      const call = unwrap(node.initializer);
      if (!role && !field && ts.isIdentifier(node.name) && ts.isCallExpression(call) && ts.isIdentifier(call.expression) && call.arguments[0]) {
        const source = fieldOf(call.arguments[0]);
        if (source) derivedFields.set(node.name.text, { ...source, nonblank: NONBLANK_PARSERS.has(call.expression.text) });
      }
      if (role && ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) addField(analysis, role, key.text);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const role = roleOf(node.expression);
      if (role) recordField(node, role, node.name.text);
    }
    if (ts.isElementAccessExpression(node)) {
      const role = roleOf(node.expression);
      if (role) {
        const key = literal(node.argumentExpression);
        if (key !== undefined) recordField(node, role, key);
        else if (ts.isIdentifier(node.argumentExpression)) {
          for (const name of forOfValues(index, node, node.argumentExpression.text)) recordField(node, role, name);
        }
      }
    }
    if (ts.isIdentifier(node) && fieldAliases.has(node.text) && !ts.isVariableDeclaration(node.parent)) {
      const field = fieldAliases.get(node.text)!;
      recordField(node, field.role, field.name);
    }
    if (ts.isIdentifier(node) && !ts.isVariableDeclaration(node.parent)) {
      const constant = index.localDeclaration(node.text, node);
      if (constant && ts.isObjectLiteralExpression(constant) && !seen.has(constant)) {
        seen.add(constant);
        recordResponse(constant);
      }
    }
    if (ts.isIfStatement(node)) markRequired(node);
    if (ts.isObjectLiteralExpression(node)) recordResponse(node);
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === "status_code" && !ts.isNumericLiteral(unwrap(node.initializer))) collectStatusInitializer(node.initializer);
      if (node.name.text === "function_id") {
        const id = index.stringConstant(node.initializer);
        if (id) analysis.calls.add(id);
      }
      if (node.name.text === "payload" && roleOf(node.initializer) === "body") {
        analysis.forwardsBody = true;
        const id = ts.isObjectLiteralExpression(node.parent) ? index.stringConstant(property(node.parent, "function_id")) : undefined;
        const target = id ? index.registered.get(id) : undefined;
        const fn = target ? unwrap(target) : undefined;
        const parameter = fn && isFunctionLike(fn) ? fn.parameters[0]?.name : undefined;
        if (fn && parameter && ts.isIdentifier(parameter)) {
          const calls = new Set(analysis.calls);
          analyze(index, fn, analysis, new Map([[parameter.text, "body" as Role]]), depth + 1, seen);
          analysis.calls = calls;
        }
      } else if (node.name.text === "payload" && ts.isObjectLiteralExpression(unwrap(node.initializer))) {
        const id = ts.isObjectLiteralExpression(node.parent) ? index.stringConstant(property(node.parent, "function_id")) : undefined;
        const target = id ? index.registered.get(id) : undefined;
        const fn = target ? unwrap(target) : undefined;
        if (fn && isFunctionLike(fn)) {
          const defaults = targetFieldDefaults(fn);
          for (const item of (unwrap(node.initializer) as ts.ObjectLiteralExpression).properties) {
            if (ts.isShorthandPropertyAssignment(item)) {
              const source = fieldOf(item.name);
              const fallback = defaults.get(item.name.text);
              if (source && fallback !== undefined) addField(analysis, source.role, source.name, [], false, undefined, fallback);
            } else if (ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name))) {
              const source = fieldOf(item.initializer);
              const fallback = defaults.get(item.name.text);
              if (source && fallback !== undefined) addField(analysis, source.role, source.name, [], false, undefined, fallback);
            }
          }
        }
      }
    }
    if (ts.isStringLiteralLike(node)) {
      const match = CONTENT_TYPE.exec(node.text);
      if (match) analysis.contentTypes.add(match[1]);
    }
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      if (ts.isPropertyAccessExpression(callee) && callee.name.text === "status" && node.arguments[0] && ts.isNumericLiteral(node.arguments[0])) {
        analysis.statuses.add(Number(node.arguments[0].text));
      }
      const name = ts.isIdentifier(callee) ? callee.text : undefined;
      if (name && AUTH_CHECKS.has(name)) analysis.checksAuth = true;
      const target = name ? index.functions.get(name) : undefined;
      if (target && target !== root) {
        const nested = new Map<string, Role>();
        node.arguments.forEach((argument, position) => {
          const role = roleOf(argument);
          if (role === "body" || (role === "either" && analysis.fallback === "body")) analysis.readsBody = true;
          const parameter = target.parameters[position]?.name;
          if (role && parameter && ts.isIdentifier(parameter)) nested.set(parameter.text, role);
          if (role && position === 0) {
            const key = literal(node.arguments[1]);
            if (key !== undefined) addField(analysis, role, key, [], isGuardCondition(node));
          }
        });
        const before = analysis.statuses.size;
        analyze(index, target, analysis, nested, depth + 1, seen);
        if (analysis.statuses.size === before && ts.isReturnStatement(node.parent)) {
          for (const status of returnedStatuses(target)) analysis.statuses.add(status);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
}

function resolveHandler(index: SourceIndex, expression: ts.Expression): ts.Node[] {
  const node = unwrap(expression);
  if (isFunctionLike(node)) return [node];
  if (ts.isIdentifier(node)) {
    const declared = index.localDeclaration(node.text, node);
    return declared ? resolveHandler(index, declared) : [];
  }
  if (ts.isCallExpression(node)) {
    const out: ts.Node[] = [];
    const callee = unwrap(node.expression);
    if (ts.isIdentifier(callee)) {
      const local = index.localDeclaration(callee.text, callee);
      const target = local && isFunctionLike(local) ? local : index.functions.get(callee.text);
      if (target) out.push(target);
    }
    for (const argument of node.arguments) {
      const value = unwrap(argument);
      if (isFunctionLike(value)) out.push(value);
      if (ts.isObjectLiteralExpression(value)) out.push(value);
    }
    return out;
  }
  return [];
}

function collect(index: SourceIndex): { routes: Route[]; handlers: Map<string, ts.Node[]> } {
  const routes = new Map<string, Route>();
  const handlers = new Map<string, ts.Node[]>();
  for (const source of index.sources) {
    const [dir, file, ...nested] = source.fileName.split(/[\\/]/);
    if (!ROUTE_DIRS.includes(dir) || !file || nested.length > 0) continue;
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        const [first, second] = node.arguments;
        if (method === "registerFunction" && first && second) {
          const id = index.stringConstant(first);
          if (id) handlers.set(id, resolveHandler(index, second));
        }
        if (method === "registerTrigger" && first && ts.isObjectLiteralExpression(first) && literal(property(first, "type")) === "http") {
          const config = property(first, "config");
          const functionId = index.stringConstant(property(first, "function_id"));
          if (config && ts.isObjectLiteralExpression(config) && functionId) {
            const path = index.stringConstant(property(config, "api_path"));
            const middleware = index.stringList(property(config, "middleware_function_ids"));
            const methodNode = property(config, "http_method");
            const shorthand = config.properties.some((item) => ts.isShorthandPropertyAssignment(item) && item.name.text === "http_method");
            const methods = shorthand ? forOfValues(index, config, "http_method") : [literal(methodNode) ?? "POST"];
            if (path) {
              for (const httpMethod of methods) {
                routes.set(`${httpMethod} ${path}`, { path, method: httpMethod, functionId, authMiddleware: middleware.includes("middleware::api-auth") });
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return {
    routes: [...routes.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method)),
    handlers,
  };
}

function readmeDescriptions(readme: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const match of readme.matchAll(/^\|\s*`(GET|POST|PUT|PATCH|DELETE)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|\s*$/gm)) {
    out.set(`${match[1]} ${match[2]}`, match[3].replace(/`/g, "").replace(/\s*\(see [^)]*\)/g, ""));
  }
  return out;
}

function operationId(method: string, path: string): string {
  const words = path
    .replace(/^\/agentmemory\/?/, "")
    .split(/[/\-_.]/)
    .filter(Boolean)
    .map((part) => (part.startsWith(":") ? `by-${part.slice(1)}` : part))
    .flatMap((part) => part.split("-"))
    .filter(Boolean);
  const name = words.map((word) => word[0].toUpperCase() + word.slice(1)).join("") || "Root";
  return `${method.toLowerCase()}${name}`;
}

function fieldTypes(field: Field): Set<JsonType> {
  return field.guarded.size > 0 ? field.guarded : field.used;
}

function fieldSchema(field: Field): Record<string, unknown> {
  const types = [...fieldTypes(field)].sort();
  const base: Record<string, unknown> = types.length === 0
    ? {}
    : types.length === 1
      ? types[0] === "array" ? { type: "array", items: {} } : { type: types[0] }
      : { type: types };
  if (!field.enumValues) return base;
  return {
    ...base,
    enum: field.enumValues,
    ...(field.defaultValue !== undefined && field.enumValues.includes(field.defaultValue) ? { default: field.defaultValue } : {}),
  };
}

function queryType(field: Field): JsonType {
  for (const type of ["integer", "number", "boolean"] as const) if (fieldTypes(field).has(type)) return type;
  return "string";
}

function sortedObject<T>(entries: Iterable<[string, T]>): Record<string, T> {
  return Object.fromEntries([...entries].sort(([a], [b]) => a.localeCompare(b)));
}

const ERROR_SCHEMA = {
  type: "object",
  description:
    "Error body. Validation, auth and availability errors return {\"error\": string}. Feature-flag errors add flag, enableHow and docsHref. Some failures return the underlying function result with success: false.",
  properties: {
    error: { type: "string" },
    success: { type: "boolean" },
    flag: { type: "string" },
    enableHow: { type: "string" },
    docsHref: { type: "string" },
  },
  additionalProperties: true,
};

const STATUS_TEXT: Record<number, string> = {
  200: "OK",
  201: "Created",
  202: "Accepted",
  204: "No content",
  302: "Redirect",
  400: "Invalid request",
  401: "Missing or wrong bearer token",
  403: "Origin not allowed, or forbidden",
  404: "Not found",
  405: "Method not allowed",
  409: "Conflict",
  413: "Payload too large",
  415: "Content-Type must be application/json",
  422: "Unprocessable",
  429: "Too many requests",
  500: "Internal error",
  503: "Unavailable or feature disabled",
  504: "Timed out",
};

const MCP_HTTP_FUNCTIONS = new Set(["mcp::http", "mcp::workspace"]);

const JSON_RPC_ERROR_SCHEMA = {
  type: "object",
  description: "JSON-RPC 2.0 error returned by the MCP endpoint for protocol errors (parse errors, invalid messages, unsupported batches, wrong method).",
  properties: {
    jsonrpc: { const: "2.0" },
    id: { type: ["string", "integer", "null"] },
    error: {
      type: "object",
      properties: { code: { type: "integer" }, message: { type: "string" }, data: {} },
      required: ["code", "message"],
    },
  },
  required: ["jsonrpc", "error"],
};

function choiceSchema(choices: Array<Record<string, unknown>>): Record<string, unknown> {
  if (choices.length === 0) return {};
  return choices.length === 1 ? choices[0] : { allOf: choices };
}

function mcpHeaders(index: SourceIndex) {
  const modern = index.stringList(index.constants.get("MODERN_PROTOCOL_VERSIONS"));
  const legacy = index.stringList(index.constants.get("LEGACY_PROTOCOL_VERSIONS"));
  const versionKey = literal(index.constants.get("META_PROTOCOL_VERSION"));
  return [
    {
      name: "MCP-Protocol-Version", in: "header", required: false,
      schema: { type: "string", enum: [...modern, ...legacy] },
      description: `Required for modern requests (${modern.join(", ")}), including server/discover. Must match params._meta["${versionKey}"]. Legacy clients may omit all three MCP headers.`,
    },
    {
      name: "Mcp-Method", in: "header", required: false, schema: { type: "string" },
      description: "Required for modern requests. Must match the JSON-RPC method.",
    },
    {
      name: "Mcp-Name", in: "header", required: false, schema: { type: "string" },
      description: "Modern requests require this header to match params.name for tools/call and prompts/get or params.uri for resources/read. UTF-8 values can use =?base64?...?= encoding.",
    },
  ];
}

function mcpRequestBody(index: SourceIndex): Record<string, unknown> {
  const batchVersion = literal(index.constants.get("BATCH_PROTOCOL_VERSION"));
  const metaVersionKey = literal(index.constants.get("META_PROTOCOL_VERSION"));
  const capabilitiesKey = literal(index.constants.get("META_CLIENT_CAPABILITIES"));
  const message = {
    type: "object",
    description: "JSON-RPC 2.0 message: a request with an id, a notification without one, or a client response.",
    properties: {
      jsonrpc: { const: "2.0" },
      id: { type: ["string", "integer"] },
      method: { type: "string" },
      params: { type: "object" },
      result: {},
      error: { type: "object" },
    },
    required: ["jsonrpc"],
  };
  const batchItem = {
    allOf: [
      message,
      { not: { required: ["method"], properties: { method: { enum: ["initialize", "server/discover"] } } } },
      ...(metaVersionKey
        ? [{ not: { required: ["params"], properties: { params: { required: ["_meta"], properties: { _meta: { required: [metaVersionKey], properties: { [metaVersionKey]: {} } } } } } } }]
        : []),
    ],
    description: "Legacy batch entry. initialize and modern-protocol calls are rejected inside a batch.",
  };
  return {
    required: true,
    description: `One JSON-RPC message. Modern requests with an id must include the matching MCP headers, params._meta["${metaVersionKey}"] and a params._meta["${capabilitiesKey}"] object. A JSON array batch is accepted only when the MCP-Protocol-Version header is absent or ${batchVersion}. A notification such as notifications/initialized gets 202 with an empty body.`,
    content: {
      "application/json": { schema: { oneOf: [message, { type: "array", minItems: 1, items: batchItem }] } },
    },
  };
}

export interface OpenApiSource {
  srcDir: string;
  readme: string;
  version: string;
}

export function buildOpenApi({ srcDir, readme, version }: OpenApiSource): Record<string, unknown> {
  const index = new SourceIndex(srcDir);
  const { routes, handlers } = collect(index);
  const described = readmeDescriptions(readme);
  const paths: Record<string, Record<string, unknown>> = {};

  for (const route of routes) {
    const hasBody = route.method !== "GET";
    const analysis = emptyAnalysis(hasBody ? "body" : "query");
    const seen = new Set<ts.Node>();
    for (const handler of handlers.get(route.functionId) ?? []) analyze(index, handler, analysis, new Map(), 0, seen);
    const workspace = route.functionId === "api::workspace" || route.functionId === "mcp::workspace";
    const secured = workspace || route.authMiddleware || analysis.checksAuth;
    const openPath = route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const pathParams = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);

    const parameters = [
      ...pathParams.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })),
      ...[...analysis.query]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, field]) => ({ name, in: "query", required: field.required, schema: { type: queryType(field) } })),
    ];

    const statuses = new Set([...analysis.statuses].filter((status) => hasBody || status !== 415));
    if (secured) {
      statuses.add(401);
      statuses.add(403);
      if (hasBody) statuses.add(415);
    }
    if (![...statuses].some((s) => s >= 200 && s < 300)) statuses.add(200);

    const isMcp = MCP_HTTP_FUNCTIONS.has(route.functionId);
    if (route.functionId === "api::workspace") {
      for (const status of [200, 201, 400, 404, 409, 410, 413, 503]) statuses.add(status);
    }
    const errorSchema = (status: number) => ({
      "application/json": { schema: { $ref: isMcp && (status === 400 || status === 405) ? "#/components/schemas/JsonRpcError" : "#/components/schemas/Error" } },
    });
    const textContent = (types: Iterable<string>) => Object.fromEntries([...types].sort().map((type) => [type, { schema: { type: "string" } }]));
    const contentFor = (status: number): Record<string, unknown> => {
      const declared = analysis.statusTypes.get(status);
      const plain = !declared || analysis.plainStatuses.has(status);
      if (status >= 400) return { ...textContent(declared ?? []), ...(plain ? errorSchema(status) : {}) };
      if (!plain) return textContent(declared);
      const streamed = analysis.contentTypes.has("text/event-stream");
      return {
        ...textContent(new Set([...(declared ?? []), ...analysis.contentTypes])),
        ...(streamed ? {} : { "application/json": { schema: { description: "JSON result. Its shape follows the function the endpoint calls." } } }),
      };
    };
    const mcpOnlyPost = isMcp && route.method !== "POST";
    if (isMcp && route.method === "POST") {
      parameters.push(...mcpHeaders(index));
      statuses.add(200);
      statuses.add(202);
      statuses.add(400);
    }
    const responses = mcpOnlyPost
      ? sortedObject([401, 403, 405].map((status): [string, unknown] => [String(status), { description: STATUS_TEXT[status], content: errorSchema(status) }]))
      : sortedObject(
          [...statuses].map((status): [string, unknown] => {
            const description = STATUS_TEXT[status] ?? `HTTP ${status}`;
            if ((status >= 300 && status < 400) || status === 204) return [String(status), { description }];
            return [String(status), { description, content: contentFor(status) }];
          }),
        );

    const calls = [...analysis.calls].filter((id) => id.startsWith("mem::")).sort();
    const summary = described.get(`${route.method} ${route.path}`);
    const descriptionParts = [
      summary ? `${summary}.` : `${route.method} ${route.path}.`,
      `Handled by the iii function \`${route.functionId}\`${calls.length ? `, which calls ${calls.map((c) => `\`${c}\``).join(", ")}` : ""}.`,
      workspace ? "Requires a workspace bearer token provisioned for the calling principal."
        : secured ? "Requires the bearer secret." : "Public: no bearer secret is needed.",
    ];
    if (workspace && isMcp && route.method === "POST") {
      descriptionParts.push("Legacy batches accept only read-only tools. A state-changing tool rejects the entire batch with HTTP 400 before execution. Send it as a single request.");
    }
    if (analysis.forwardsBody) descriptionParts.push("The JSON body is forwarded to the function, so it may carry fields beyond the ones listed.");

    const operation: Record<string, unknown> = {
      operationId: operationId(route.method, route.path),
      summary: summary ?? `${route.method} ${route.path}`,
      description: descriptionParts.join(" "),
      tags: [route.path.split("/")[2] ?? "agentmemory"],
    };
    if (parameters.length) operation.parameters = parameters;
    const required = [...analysis.body].filter(([, field]) => field.required).map(([name]) => name).sort();
    const choices = analysis.alternatives.map((group) => ({
      anyOf: group.map((alt) => ({ required: [alt.name], ...(Object.keys(alt.schema).length > 0 ? { properties: { [alt.name]: alt.schema } } : {}) })),
    }));
    if (isMcp) {
      if (route.method === "POST") operation.requestBody = mcpRequestBody(index);
    } else if (route.functionId === "api::workspace") {
      operation.requestBody = {
        required: true,
        content: { "application/json": { schema: z.toJSONSchema(workspaceInput, { io: "input" }) } },
      };
    } else if (hasBody && (analysis.body.size > 0 || analysis.forwardsBody || analysis.readsBody)) {
      operation.requestBody = {
        required: required.length > 0 || choices.length > 0,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: sortedObject([...analysis.body].map(([name, field]): [string, unknown] => [name, fieldSchema(field)])),
              ...(required.length > 0 ? { required } : {}),
              ...choiceSchema(choices),
              additionalProperties: true,
            },
          },
        },
      };
    }
    operation.responses = responses;
    if (workspace) operation.security = [{ workspaceBearerAuth: [] }];
    else if (!secured) operation.security = [];
    paths[openPath] ??= {};
    paths[openPath][route.method.toLowerCase()] = operation;
  }

  return {
    openapi: "3.1.0",
    info: {
      title: "agentmemory REST API",
      version,
      summary: "Local REST API of the agentmemory server.",
      description:
        "agentmemory is self-hosted. This API is served by the agentmemory server you run on your own machine (`npx -y @agentmemory/agentmemory@latest`), on 127.0.0.1:3111 by default. agent-memory.dev does not host it. Change the port with `--port` or `III_REST_PORT`. Writes that carry a body must send `Content-Type: application/json`. This document is generated from the route registrations in the agentmemory source; field lists come from what each handler reads, and the server validates every request.",
      license: { name: "Apache-2.0", identifier: "Apache-2.0" },
    },
    externalDocs: { description: "README API section", url: "https://github.com/rohitg00/agentmemory#api" },
    servers: [{ url: "http://localhost:3111", description: "Your local agentmemory server (self-hosted, default port)" }],
    security: [{ bearerAuth: [] }],
    tags: [...new Set(routes.map((r) => r.path.split("/")[2] ?? "agentmemory"))].sort().map((name) => ({ name, description: `Endpoints under /agentmemory/${name}` })),
    paths: sortedObject(Object.entries(paths)),
    components: {
      securitySchemes: {
        workspaceBearerAuth: {
          type: "http",
          scheme: "bearer",
          description: "Use the workspace token whose SHA-256 hash identifies the calling principal in workspaces.json. The server secret alone does not grant workspace access.",
        },
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "The value of AGENTMEMORY_SECRET. When it is unset, the server generates a secret into ~/.agentmemory/secret on first start.",
        },
      },
      schemas: { Error: ERROR_SCHEMA, JsonRpcError: JSON_RPC_ERROR_SCHEMA },
    },
  };
}

export function renderOpenApi(root: string, readme = readFileSync(join(root, "README.md"), "utf8")): string {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const spec = buildOpenApi({ srcDir: join(root, "src"), readme, version: manifest.version });
  return `${JSON.stringify(spec, null, 2)}\n`;
}
