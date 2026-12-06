import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";

type Role = "body" | "query" | "either";
type JsonType = "string" | "number" | "integer" | "boolean" | "array" | "object";

interface Field {
  types: Set<JsonType>;
}

interface Analysis {
  fallback: "body" | "query";
  body: Map<string, Field>;
  query: Map<string, Field>;
  forwardsBody: boolean;
  readsBody: boolean;
  statuses: Set<number>;
  contentTypes: Set<string>;
  calls: Set<string>;
  checksAuth: boolean;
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
  }

  stringConstant(node: ts.Expression | undefined): string | undefined {
    if (!node) return undefined;
    const value = literal(node);
    if (value !== undefined) return value;
    return ts.isIdentifier(node) ? literal(this.constants.get(node.text)) : undefined;
  }

  localDeclaration(name: string, at: ts.Node): ts.Expression | undefined {
    let found: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (node.pos > at.pos) return;
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) found = unwrap(node.initializer);
      ts.forEachChild(node, visit);
    };
    visit(at.getSourceFile());
    return found;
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
  return { fallback, body: new Map(), query: new Map(), forwardsBody: false, readsBody: false, statuses: new Set(), contentTypes: new Set(), calls: new Set(), checksAuth: false };
}

function addField(analysis: Analysis, role: Role, name: string, type?: JsonType): void {
  if (!name || name === "length") return;
  const fields = analysis[role === "either" ? analysis.fallback : role];
  const field = fields.get(name) ?? { types: new Set<JsonType>() };
  if (type) field.types.add(type);
  fields.set(name, field);
}

function parameterType(fn: ts.FunctionLikeDeclaration, position: number): JsonType | undefined {
  const parameter = fn.parameters[position]?.name;
  if (!parameter || !ts.isIdentifier(parameter) || !fn.body) return undefined;
  let found: JsonType | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isTypeOfExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === parameter.text && ts.isBinaryExpression(node.parent)) {
      const other = node.parent.left === node ? node.parent.right : node.parent.left;
      const name = literal(other);
      if (name === "string" || name === "number" || name === "boolean") found = name;
    }
    ts.forEachChild(node, visit);
  };
  visit(fn.body);
  return found;
}

function inferType(index: SourceIndex, access: ts.Node, role: Role): JsonType | undefined {
  let node: ts.Node = access;
  while (ts.isParenthesizedExpression(node.parent) || ts.isNonNullExpression(node.parent) || ts.isAsExpression(node.parent)) node = node.parent;
  const parent = node.parent;
  if (ts.isTypeOfExpression(parent) && ts.isBinaryExpression(parent.parent)) {
    const other = parent.parent.left === parent ? parent.parent.right : parent.parent.left;
    const name = literal(other);
    if (name === "string" || name === "number" || name === "boolean" || name === "object") return name;
  }
  if (ts.isCallExpression(parent) && parent.arguments[0] === node) {
    const callee = parent.expression;
    const name = ts.isIdentifier(callee) ? callee.text : ts.isPropertyAccessExpression(callee) ? callee.name.text : "";
    if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === "Array" && name === "isArray") return "array";
    if (INTEGER_PARSERS.has(name)) return "integer";
    if (NUMBER_PARSERS.has(name)) return "number";
    const target = index.functions.get(name);
    if (target && role === "body") return parameterType(target, 0);
  }
  if (ts.isBinaryExpression(parent) && (parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || parent.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken)) {
    const other = parent.left === node ? parent.right : parent.left;
    if (role === "query" && (literal(other) === "true" || literal(other) === "false")) return "boolean";
    if (role === "body" && (other.kind === ts.SyntaxKind.TrueKeyword || other.kind === ts.SyntaxKind.FalseKeyword)) return "boolean";
  }
  return undefined;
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
    if (ts.isNumericLiteral(node)) {
      analysis.statuses.add(Number(node.text));
    } else if (ts.isIdentifier(node)) {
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
      if (role && ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) {
          const key = element.propertyName ?? element.name;
          if (ts.isIdentifier(key) || ts.isStringLiteralLike(key)) addField(analysis, role, key.text);
        }
      }
    }
    if (ts.isPropertyAccessExpression(node)) {
      const role = roleOf(node.expression);
      if (role) addField(analysis, role, node.name.text, inferType(index, node, role));
    }
    if (ts.isElementAccessExpression(node)) {
      const role = roleOf(node.expression);
      if (role) {
        const key = literal(node.argumentExpression);
        if (key !== undefined) addField(analysis, role, key, inferType(index, node, role));
        else if (ts.isIdentifier(node.argumentExpression)) {
          for (const name of forOfValues(index, node, node.argumentExpression.text)) addField(analysis, role, name, inferType(index, node, role));
        }
      }
    }
    if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name)) {
      if (node.name.text === "status_code") collectStatusInitializer(node.initializer);
      if (node.name.text === "function_id") {
        const id = index.stringConstant(node.initializer);
        if (id) analysis.calls.add(id);
      }
      if (node.name.text === "payload" && roleOf(node.initializer) === "body") analysis.forwardsBody = true;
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
            if (key !== undefined) addField(analysis, role, key);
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

function fieldSchema(field: Field): Record<string, unknown> {
  const types = [...field.types].sort();
  if (types.length === 0) return {};
  if (types.length === 1) return types[0] === "array" ? { type: "array", items: {} } : { type: types[0] };
  return { type: types };
}

function queryType(field: Field): JsonType {
  for (const type of ["integer", "number", "boolean"] as const) if (field.types.has(type)) return type;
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
    const secured = route.authMiddleware || analysis.checksAuth;
    const openPath = route.path.replace(/:([A-Za-z0-9_]+)/g, "{$1}");
    const pathParams = [...route.path.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]);

    const parameters = [
      ...pathParams.map((name) => ({ name, in: "path", required: true, schema: { type: "string" } })),
      ...[...analysis.query]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([name, field]) => ({ name, in: "query", required: false, schema: { type: queryType(field) } })),
    ];

    const statuses = new Set([...analysis.statuses].filter((status) => hasBody || status !== 415));
    if (secured) {
      statuses.add(401);
      statuses.add(403);
      if (hasBody) statuses.add(415);
    }
    if (![...statuses].some((s) => s >= 200 && s < 300)) statuses.add(200);

    const successContent: Record<string, unknown> = {};
    for (const type of [...analysis.contentTypes].sort()) {
      successContent[type] = { schema: { type: "string" } };
    }
    if (!analysis.contentTypes.has("text/event-stream")) {
      successContent["application/json"] = {
        schema: { description: "JSON result. Its shape follows the function the endpoint calls." },
      };
    }

    const responses = sortedObject(
      [...statuses].map((status): [string, unknown] => {
        const description = STATUS_TEXT[status] ?? `HTTP ${status}`;
        if (status >= 400) return [String(status), { description, content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } }];
        if (status >= 300 || status === 204) return [String(status), { description }];
        return [String(status), { description, content: successContent }];
      }),
    );

    const calls = [...analysis.calls].filter((id) => id.startsWith("mem::")).sort();
    const summary = described.get(`${route.method} ${route.path}`);
    const descriptionParts = [
      summary ? `${summary}.` : `${route.method} ${route.path}.`,
      `Handled by the iii function \`${route.functionId}\`${calls.length ? `, which calls ${calls.map((c) => `\`${c}\``).join(", ")}` : ""}.`,
      secured ? "Requires the bearer secret." : "Public: no bearer secret is needed.",
    ];
    if (analysis.forwardsBody) descriptionParts.push("The JSON body is forwarded to the function, so it may carry fields beyond the ones listed.");

    const operation: Record<string, unknown> = {
      operationId: operationId(route.method, route.path),
      summary: summary ?? `${route.method} ${route.path}`,
      description: descriptionParts.join(" "),
      tags: [route.path.split("/")[2] ?? "agentmemory"],
    };
    if (parameters.length) operation.parameters = parameters;
    if (hasBody && (analysis.body.size > 0 || analysis.forwardsBody || analysis.readsBody)) {
      operation.requestBody = {
        required: false,
        content: {
          "application/json": {
            schema: {
              type: "object",
              properties: sortedObject([...analysis.body].map(([name, field]): [string, unknown] => [name, fieldSchema(field)])),
              additionalProperties: true,
            },
          },
        },
      };
    }
    operation.responses = responses;
    if (!secured) operation.security = [];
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
        bearerAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "The value of AGENTMEMORY_SECRET. When it is unset, the server generates a secret into ~/.agentmemory/secret on first start.",
        },
      },
      schemas: { Error: ERROR_SCHEMA },
    },
  };
}

export function renderOpenApi(root: string): string {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string };
  const spec = buildOpenApi({ srcDir: join(root, "src"), readme: readFileSync(join(root, "README.md"), "utf8"), version: manifest.version });
  return `${JSON.stringify(spec, null, 2)}\n`;
}
