import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import "tsx/esm";

const { getAllTools } = await import("../../src/mcp/tools-registry.ts");
const read = path => readFileSync(new URL("../../" + path, import.meta.url), "utf8");

// Inspect declarations without starting the CLI or connecting to a worker.
function declarations(path, names) {
  const found = {};
  function visit(node) {
    if ((ts.isVariableDeclaration(node) || ts.isTypeAliasDeclaration(node)) && names.includes(node.name.text)) {
      const name = node.name.text;
      assert(!found[name], `Ambiguous ${name} in ${path}`);
      found[name] = ts.isTypeAliasDeclaration(node) ? node.type : node.initializer;
    }
    ts.forEachChild(node, visit);
  }
  visit(ts.createSourceFile(path, read(path), ts.ScriptTarget.Latest));
  for (const name of names) assert(found[name], `Missing ${name} in ${path}`);
  return found;
}

function fields(array, key) {
  return array.elements.map(item => {
    const value = item.properties.find(p => p.name?.text === key)?.initializer;
    assert(value && ts.isStringLiteralLike(value), `Expected literal ${key}`);
    return value.text;
  });
}

export function promptDefinitions() {
  function literal(node) {
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isArrayLiteralExpression(node)) return node.elements.map(literal);
    if (ts.isObjectLiteralExpression(node)) {
      return Object.fromEntries(node.properties.map(p => [p.name.text, literal(p.initializer)]));
    }
    assert(node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword,
      "Expected static MCP prompt metadata");
    return node.kind === ts.SyntaxKind.TrueKeyword;
  }
  return literal(declarations("src/mcp/server.ts", ["MCP_PROMPTS"]).MCP_PROMPTS);
}

export function inventory() {
  const { paths } = JSON.parse(read("website/public/openapi.json"));
  const { commands } = declarations("src/cli.ts", ["commands"]);
  const { HookType } = declarations("src/types.ts", ["HookType"]);
  const { MCP_PROMPTS, MCP_RESOURCES } = declarations("src/mcp/server.ts", ["MCP_PROMPTS", "MCP_RESOURCES"]);
  const expected = {
    routes: Object.entries(paths).flatMap(([path, spec]) => Object.keys(spec)
      .filter(method => /^(get|post|put|delete|patch|head|options|trace)$/.test(method))
      .map(method => `${method.toUpperCase()} ${path}`)),
    tools: getAllTools().map(tool => tool.name),
    workspaceTools: getAllTools("workspace").map(tool => tool.name),
    hooks: HookType.types.map(type => type.literal?.text),
    commands: commands.properties.map(property => property.name?.text),
    prompts: fields(MCP_PROMPTS, "name"),
    resources: fields(MCP_RESOURCES, "uri"),
  };
  for (const [surface, keys] of Object.entries(expected)) {
    assert(keys.length && keys.every(key => typeof key === "string" && key.length), `Invalid ${surface} inventory`);
    assert.equal(new Set(keys).size, keys.length, `Duplicate ${surface} entry`);
    keys.sort();
  }
  return expected;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(inventory(), null, 2));
}
