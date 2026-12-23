import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

function property(object: ts.ObjectLiteralExpression, name: string): ts.Expression | undefined {
  const field = object.properties.find((item): item is ts.PropertyAssignment =>
    ts.isPropertyAssignment(item) && (ts.isIdentifier(item.name) || ts.isStringLiteralLike(item.name)) && item.name.text === name);
  return field?.initializer;
}

function literal(value: ts.Node | undefined): string | undefined {
  return value && ts.isStringLiteralLike(value) ? value.text : undefined;
}

function stringConstants(sources: ts.SourceFile[]): Map<string, string> {
  const constants = new Map<string, string>();
  for (const source of sources) {
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      for (const declaration of statement.declarationList.declarations) {
        const value = literal(declaration.initializer);
        if (ts.isIdentifier(declaration.name) && value !== undefined) constants.set(declaration.name.text, value);
      }
    }
  }
  return constants;
}

function loopValues(node: ts.Node, name: string): string[] {
  for (let parent = node.parent; parent; parent = parent.parent) {
    if (!ts.isForOfStatement(parent) || !ts.isVariableDeclarationList(parent.initializer)) continue;
    const variable = parent.initializer.declarations[0]?.name;
    if (!variable || !ts.isIdentifier(variable) || variable.text !== name) continue;
    const list = ts.isAsExpression(parent.expression) ? parent.expression.expression : parent.expression;
    if (!ts.isArrayLiteralExpression(list)) return [];
    return list.elements.flatMap((element) => literal(element) ?? []);
  }
  return [];
}

function methods(config: ts.ObjectLiteralExpression): string[] {
  const shorthand = config.properties.find((item): item is ts.ShorthandPropertyAssignment =>
    ts.isShorthandPropertyAssignment(item) && item.name.text === "http_method");
  if (shorthand) return loopValues(config, "http_method");
  return [literal(property(config, "http_method")) ?? "POST"];
}

export function collectRestEndpoints(...texts: string[]): { path: string; method: string }[] {
  const rows = new Map<string, { path: string; method: string }>();
  const sources = texts.map((text, index) => ts.createSourceFile(`source-${index}.ts`, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS));
  const constants = stringConstants(sources);
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "registerTrigger") {
      const registration = node.arguments[0];
      if (registration && ts.isObjectLiteralExpression(registration) && literal(property(registration, "type")) === "http") {
        const config = property(registration, "config");
        if (config && ts.isObjectLiteralExpression(config)) {
          const value = property(config, "api_path");
          const path = literal(value) ?? (value && ts.isIdentifier(value) ? constants.get(value.text) : undefined);
          if (path) for (const method of methods(config)) rows.set(`${method} ${path}`, { path, method });
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  for (const source of sources) visit(source);
  return [...rows.values()].sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

export function collectRestEndpointsInDirectory(directory: string): { path: string; method: string }[] {
  return collectRestEndpoints(...readdirSync(directory)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => readFileSync(join(directory, file), "utf8")));
}
