---
name: write-agentmemory-skill
description: The house format and rules for writing or updating an agentmemory skill. Use when adding a new skill, restructuring an existing one, or reviewing a skill contribution for consistency.
user-invocable: false
---

## Quick start

For a new workflow, create `plugin/skills/<name>/SKILL.md` and a small
worked example with a real tool name and valid arguments. Inspect the
connected client's schema and a sanitized response before documenting fields.

## Why

A host can install one skill independently. Keep the task instructions,
generated parameters and recovery instructions usable in that single directory.

## Directory layout

```text
plugin/skills/<name>/
  SKILL.md      (required, under 100 lines)
  REFERENCE.md  (optional, dense facts; auto-generate data tables)
  EXAMPLES.md   (optional, worked transcripts)
  TROUBLESHOOTING.md (generated support file)
```

## SKILL.md rules

- Frontmatter: `name`, `description`, optional `argument-hint`, and `user-invocable`. Set `user-invocable: true` only for skills the user runs as a slash command; reference and knowledge skills are `false`.
- Description is two sentences and the only thing the agent sees when deciding to load the skill. Sentence one states the capability. Sentence two starts "Use when" and lists concrete triggers. Keep it distinct from sibling skills, under 1024 chars, third person.
- Body order: Quick start (one concrete example), Why (the governing principle), Workflow (numbered steps with decision gates), Anti-patterns (a WRONG vs RIGHT callout for the top mistake), Checklist, See also (cross-link siblings), Reference or Troubleshooting pointer.
- Stay under 100 lines. Move dense facts to REFERENCE.md and examples to EXAMPLES.md.
- Keep supporting files inside the skill directory so each skill works when installed separately. Link [TROUBLESHOOTING.md](TROUBLESHOOTING.md); the generator copies shared recovery instructions into each skill root.

## Workflow

1. Choose the correct surface. Personal and workspace MCP tools have separate
   schemas. Check `src/mcp/tools-registry.ts`, `src/mcp/workspace-tools.ts` and
   `src/functions/workspace-schema.ts` for current names and parameters.
2. Write examples using actual request and response field names. Use `text`
   fences for a tool name followed by a JSON argument object and `json` for
   standalone JSON. Mark omitted fields and example IDs clearly.
3. Generate reference tables from source. Edit `scripts/skills/generate.ts`
   for generation rules or the recovery guide in
   `plugin/skills/_shared/` for shared guidance. Leave generated blocks to the generator.
4. When changing tool behavior, [compare the two revisions](EXAMPLES.md).
   Check intended actions, project scope and cases that require no action.
   Review each regression before trying the held-out cases.
5. Run `npm run build`, `npm run skills:gen`, `npm run docs:sync`,
   `npm run skills:check` and `npm test`. Check copied skills in the target
   host, including links to local support files.

## Anti-patterns

WRONG: Link a separately installed skill to a sibling's reference file.

RIGHT: Keep required support files in the skill root and mention related
skills by name.

## Style

No external or competitor product names. No emojis. No em-dashes. No filler. State the thing and stop.

## Checklist

- Description has a "Use when" sentence with real triggers.
- SKILL.md is under 100 lines.
- No time-sensitive claims and no duplicated troubleshooting block.
- Concrete example present; generated facts come from the generator.
- Supporting links resolve within the installed directory.

## See also

Use `agentmemory-mcp-tools` and `agentmemory-workspaces` as examples of the two tool catalogs.

## Troubleshooting

[Check tool access and installation](TROUBLESHOOTING.md).
