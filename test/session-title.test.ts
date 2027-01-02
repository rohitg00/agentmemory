import { ownWordsFirst } from "../src/capture/editor-notes.js";
import { buildSyntheticCompression, syntheticNarrative } from "../src/functions/compress-synthetic.js";
import { describe, expect, it, vi } from "vitest";
import { registerObserveFunction } from "../src/functions/observe.js";
import { registerRememberFunction } from "../src/functions/remember.js";
import { givenTitle, isTypedPromptOf, nameOlderSessions, nameSession, nextFirstPrompt, promptPreview, promptTitle as title, sessionTitle, takeFromPrompt, titleFromPrompt } from "../src/functions/session-title.js";
import { withKeyedLock } from "../src/state/keyed-mutex.js";
import { KV } from "../src/state/schema.js";
import type { StateKV } from "../src/state/kv.js";
import { registerApiTriggers } from "../src/triggers/api.js";
import { registerEventTriggers } from "../src/triggers/events.js";
import type { CompressedObservation, RawObservation, Session, SessionSummary } from "../src/types.js";
import { mockKV, mockSdk } from "./helpers/mocks.js";

vi.mock("../src/logger.js", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const session = (over: Partial<Session> = {}): Session => ({
  id: "s1",
  project: "app",
  cwd: "/src/app",
  startedAt: "2026-12-19T10:00:00.000Z",
  status: "completed",
  observationCount: 1,
  ...over,
});

describe("a title from a prompt", () => {
  it("keeps what the person typed and drops what their tools added", () => {
    expect(title("[Image #7] <pasted_content id=\"ac76\">\nstack trace\n</pasted_content id=\"ac76\"> why does login fail?")).toBe("why does login fail?");
    expect(title("<user_query>\nfix the parser bug\n</user_query>")).toBe("fix the parser bug");
    expect(title("# Fix the login redirect. Then write a test for it.")).toBe("Fix the login redirect");
  });

  it("skips the open file and the selected text that an editor puts in front", () => {
    const file = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE. This may or may not be related to the current task.</ide_opened_file>";
    const selection = "<ide_selection>The user selected the lines 3 to 5 from /src/cart.ts:\nexport const salary = 120000;\n</ide_selection>";
    for (const note of [file, selection, `${file}\n${selection}`]) {
      expect(title(`${note}\nfix the login redirect`), note).toBe("fix the login redirect");
      expect(nextFirstPrompt({}, `${note}\nfix the login redirect`, "2026-12-19T10:00:00.000Z")?.firstPrompt, note).toBe("fix the login redirect");
      expect(promptPreview(note), note).toBe("");
    }
    expect(title(selection.slice(0, 90))).toBeUndefined();
  });

  it("skips the browser instructions that an editor puts in front", () => {
    const browser = "<browser_instruction>Browser tools are available.\n\nOpen a tab before you read a page.</browser_instruction>";
    const file = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>";
    const folded = "<browser_instruction> Browser tools are available. Open a tab</browser_instruction>";
    for (const note of [browser, folded, `${browser}\n${file}`, `${file}\n${browser}`]) {
      expect(title(`${note}\nfix the login redirect`), note).toBe("fix the login redirect");
      expect(nextFirstPrompt({}, `${note}\nfix the login redirect`, "2026-12-19T10:00:00.000Z")?.firstPrompt, note).toBe("fix the login redirect");
      expect(promptPreview(note), note).toBe("");
    }
    for (const prompt of [
      `[Image #1] ${browser}\n${file}\nfix the login redirect`,
      `<user_query>\n${browser}\nfix the login redirect\n</user_query>`,
      `${browser}\n[Image #1] ${file}\nfix the login redirect`,
      `${file}\n<user_query>\n${browser}\nfix the login redirect\n</user_query>`,
    ]) {
      expect(title(prompt), prompt).toBe("fix the login redirect");
      expect(nextFirstPrompt({}, prompt, "2026-12-19T10:00:00.000Z")?.firstPrompt, prompt).toBe("fix the login redirect");
    }
    expect(title(browser.slice(0, 60))).toBeUndefined();
    const mention = "why is browser_instruction part of my prompt?";
    expect(title(mention)).toBe(mention);
    expect(promptPreview(mention)).toBe(mention);
  });

  it("keeps a question that starts like an editor note, even behind an attachment", () => {
    const note = `<ide_selection>${"selected line ".repeat(310)}</ide_selection>`;
    for (const question of [
      "<browser_instruction> Browser tools keep opening tabs unexpectedly. How do I disable this?",
      "<browser_instruction>Browser tools are available. Why does this line appear?",
      "<browser_instruction>Why did this appear in my prompt?",
      "<ide_selection>Что означает эта метка?",
      "<ide_selection> The user selected something, why is the selection missing?",
    ]) {
      for (const prefix of ["", "[Image #1] ", `${note}\n`, `[Image #1] ${note}\n`]) {
        const prompt = prefix + question;
        const saved = takeFromPrompt({}, prompt, "2026-12-19T10:00:00Z");
        expect(saved.firstPrompt, question).toBe(question);
        expect(saved.title, question).toBeTruthy();
        expect(promptPreview(prompt), question).toBe(question);
        expect(ownWordsFirst(prompt).slice(0, 2000)).toContain(question);
        expect(nextFirstPrompt(saved, "fix the login redirect", "2026-12-19T11:00:00Z")).toBeNull();
      }
    }
    const mixed = `${note}\n[Image #1] ${note}\nfix the login redirect`;
    expect(ownWordsFirst(mixed)).toBe(`[Image #1] fix the login redirect\n${note}\n${note}`);
  });

  it("keeps the words of a prompt that is about the tags of an editor", () => {
    for (const tag of ["browser_instruction", "ide_selection"]) {
      const question = `What does <${tag}> do in Claude Code?`;
      const note = `<${tag}>A note of the editor.</${tag}>`;
      const log = `<pasted_content id="a1">\nline 1: <${tag}>\n</pasted_content id="a1">`;
      const opening = `<${tag}> shows up in my requests, why?`;
      const pair = `<${tag}> is paired with </${tag}> why?`;
      const comma = `<${tag}>, then </${tag}> in what order?`;
      const heading = `<${tag}> # Checkout validation rules </${tag}> Why?`;
      for (const eol of ["\n", "\r\n"]) {
        const quoted = `<${tag}>${eol}Why does this appear in my prompt?`;
        const preview = quoted.replace(eol, " ");
        for (const sent of [quoted, `${note}\n${quoted}`]) {
          expect(promptPreview(sent), sent).toBe(preview);
          expect(title(sent), sent).toContain("Why does this appear");
          const kept = nextFirstPrompt({}, sent, "2026-12-19T10:00:00Z");
          expect(kept?.firstPrompt).toBe(preview);
          expect(nextFirstPrompt(kept ?? {}, "later prompt", "2026-12-19T11:00:00Z")).toBeNull();
        }
      }
      expect(ownWordsFirst(pair)).toBe(pair);
      expect(ownWordsFirst(`${note}\n${pair}`)).toBe(`${pair}\n${note}`);
      for (const [prompt, own] of [
        [pair, pair], [comma, comma], [heading, heading], [`${note}\n${heading}`, heading],
        [`[Image #1] ${note}\n${pair}`, pair], [`${note}\n${comma}`, comma],
        [question, question], [`${note}\n${question}`, question], [`${log}\nExplain this log entry`, "Explain this log entry"],
        [opening, opening], [`${note}\n${opening}`, opening], [`${log}\n${opening}`, opening],
      ]) {
        expect(title(prompt), prompt).toBe(own);
        expect(promptPreview(prompt), prompt).toBe(own);
        const kept = nextFirstPrompt({}, prompt, "2026-12-19T10:00:00.000Z");
        expect(kept?.firstPrompt, prompt).toBe(own);
        // A later prompt does not take its place.
        expect(nextFirstPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z"), prompt).toBeNull();
      }
    }
  });

  it.each([
    "<ide_selection>const line = 42; ",
    '<ide_selection>function preview<T>(value: T) { throw new Error("It failed. Why?"); } ',
    "<ide_selection>const {price} = cart; // Different total. Why? ",
    "<ide_selection>let [first] = list; /* No value. Why? */ ",
    "<ide_selection>const test = /Missing. Why? Continue/; ",
    "<ide_selection>const value = active? price : tax; ",
    "<ide_selection>const value = read(); active? enable() : disable(); ",
    "<ide_selection>const value = read(); active ? enable() : disable(); ",
    "<ide_selection>const value = read(); active ?? fallback; ",
    "<ide_selection>const value = read(); active? enable() ",
    "<ide_selection>function pick() { return active ? left : right; } ",
    "<ide_selection>function pick() { return active ? user?.name : guest; } ",
    "<ide_selection>function pick() { return active ? local ? a : b : c; } ",
    "<ide_selection>const value = read(); active ? Primary: Secondary; ",
    "<ide_selection>const {price} = cart; if (ok) ready ? submit() : cancel(); ",
    "<ide_selection>const value = read(); interface Form { id: string; surname? : string; } ",
    "<ide_selection>const value = read(); class Form { public field? : boolean; } ",
    "<ide_selection>function preview<T>(optional? : T) { return optional; } ",
    "<ide_selection>function normalize<T>(input: T): T extends string ? string : number { ",
    "<ide_selection>const size: T extends keyof Config ? T : never = key; ",
    "<ide_selection>const result: T extends infer U ? U : never = item; ",
    "<ide_selection>const flag = value as boolean ? enable() : disable(); ",
    "<ide_selection>const item = list; interface Entry { key: string; optional? : (x: string) => number; } ",
    "<ide_selection>function run() { return active? calculateTotal({ tax: 2 }) : 0; } ",
    "<ide_selection>const date = value instanceof Date ? formatDate(value) ",
    "<ide_selection>const ok = field in cart ? read(cart) ",
    "<ide_selection>const result = input as boolean ? a ? b : c : d; ",
    "<ide_selection>function read() { return item?.active ? run({ id: 2 }) as T : none; } ",
    "<ide_selection>const form = read(); interface Form { id: string; name? : /* label */ string; } ",
    "<ide_selection>function select() { return active ? getItem()! : null; } ",
    "<ide_selection>function select() { return active ? getItem()! as Item : null; } ",
    "<ide_selection>const ready = read(); active ? getItem()! : null; ",
    "<ide_selection>const ready = read(); active ? check() ? a : b : null; ",
    "<ide_selection>const mode = value instanceof Date ? Local: Fallback as Mode; ",
    "<ide_selection>const mode = key in options ? Current: Default satisfies Mode; ",
    "<ide_selection>function pick() { return value instanceof Date ? Local: Fallback as Mode; } ",
    "<ide_selection>const mode = read(); active ? Local: Fallback as Mode; ",
    "<ide_selection>const mode = read(); active ? getItem()! - offset : null; ",
    "<ide_selection>const mode = read(); active ? getItem() ? parse({x: 1}) : backup() : null; ",
    "<ide_selection>const mode = read(); active ? getItem()! ?? fallback : null; ",
    "<ide_selection>const mode = read(); active ? getItem()! + (x ? y : z) : null; ",
    "<ide_selection>const mean = a! / factor; /* Is this slow? */ const div = b / 6; ",
    "<ide_selection>const bad = !/Is this slow?/.test(msg); ",
    "<ide_selection>const bad = !!/Is this slow?/.test(msg); ",
    "<ide_selection>const ready = check()\n!/no matching items? found/.test(message) && warn() ",
    "<ide_selection>const count = samples.length\r\n  !!/no matching items? found/.test(message) ",
    "<ide_selection>const items = list[0] // test it\n!/no matching items? found/.test(message) ",
    "<ide_selection>const ready = check() /* split\n here */ !/no matching items? found/.test(message) ",
    "<ide_selection>const result = read() ?? (await ready ? Current: new Default()); ",
    "<ide_selection>const result = read() && (key in config ? Current: new Default()); ",
    "<ide_selection>const result = read(); cache[await ready ? Current: new Default()]; ",
    "<ide_selection>const result = read(); render(await ready ? Current: new Default()); ",
    "<ide_selection>function get() { if (ok) return active ? Current: new Default(); } ",
    "<ide_selection>const result = read(); active ? Current: new Default(); ",
    "<ide_selection>const result = read(); flag ? Current: typeof item; ",
    "<ide_selection>const result = read() ?? await ready ? Current: await fallback; ",
    "<ide_selection>const value = read(); cache[ key in config ? Current: new Default() ]; ",
    "<ide_selection>const value = read(); show( await ready ? Current: typeof item ); ",
    "<ide_selection>const value = read(); active ? Current: new Widget; ",
    "<ide_selection>const value = read(); active ? Current: new widget; ",
    "<ide_selection>const value = read(); active ? Current: new Default(arg()); ",
    "<ide_selection>const value = read(); active ? Current: await rows[index()]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), fallback]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(utc()), fallback]; ",
    "<ide_selection>const rows = read(); [key in config ? Current: typeof item, other]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), key in config ? Local: new Zone()]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), items[ok ? 0 : 1]]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), fn({x: 1}), fallback]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), fallback!]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), 0]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), -1]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), offset - 1]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), typeof value]; ",
    "<ide_selection>const rows = read(); [active ? Current: new Date(), new Widget()]; ",
    "<ide_selection>function get() { switch (kind) { case 1: log(kind); return ready ? Current: new Widget(); default: return null; } } ",
    "<ide_selection>function get() { switch (kind) { case One: log(kind); return ready ? Current: new Widget(); case Other: return null; } } ",
    "<ide_selection>function get() { switch (kind) { case 1: log(kind); return ready ? Current: typeof value; default: return null; } } ",
    "<ide_selection>function get() { switch (kind) { default: log(kind); return ready ? Current: new Widget(); case Other: return null; } } ",
    "<ide_selection>const line = ready? 42 : 43; ",
    "<ide_selection>const pattern = input instanceof URL? /https?:/ : /file:/; ",
    "<ide_selection>function pick() { return active? /open/ : /closed/; } ",
    "<ide_selection>function label() { return active? 'open' : 'closed'; } ",
    "<ide_selection>const handle = () => { if (ready) { prepare(); } /Are you sure? Continue/.test(message); }; ",
    "<ide_selection>const handle = () => { if (ready) /Are you sure? Continue/.test(message); }; ",
    "<ide_selection>const handle = () => { if (ready) go(); else /Are you sure? Continue/.test(message); }; ",
    "<ide_selection>const role = 'Are you sure? Continue'; ",
    "<ide_selection>function label() { return'Are you sure? Continue'; } ",
    "<ide_selection>function pick() { switch (id) { case 1: return ready? /a/ : /b/; } } ",
    "<ide_selection>const ok = { result: value instanceof URL? /yes/ : /no/ }; ",
    "<ide_selection>function match() { return 'OK'; } /Are you sure? Continue/.test(message); ",
    "<ide_selection>const role: string = 'Are you sure? Continue'; ",
    '<ide_selection>const field: keyof Config = "port"; // Is this still needed? ',
    '<ide_selection>const field: keyof Settings = "theme"; // Why is this optional? ',
    '<ide_selection>export let field /* name */ : keyof typeof settings = "theme"; /* Is this right? */ ',
    "<ide_selection>const field = key as keyof Settings // Why is this optional? ",
    "<ide_selection>const field = key satisfies keyof Settings /* Why is this optional? */ ",
    '<ide_selection>const field = (key: string): key is Field => key in settings; // Why is this optional? ',
    '<ide_selection>const validate = function<T>(value: T): asserts value { throw new Error("Are you sure? Please try again."); } ',
    '<ide_selection>const validate = <T,>(arg: T): asserts arg => { throw new Error("Is it valid? Try again."); } ',
    '<ide_selection>const enabled = true; namespace Checkout { export const message = "Are you sure? Try again."; } ',
    '<ide_selection>const config = input as Config console.log("Are you sure? Try again.") ',
    '<ide_selection>const field = input as keyof Config console.log("Are you sure? Try again.") ',
    '<ide_selection>const config = load() satisfies Config\nconsole.log("Are you sure? Try again.") ',
    '<ide_selection>const choices: readonly Field[] = []; // Which fields are allowed? ',
    '<ide_selection>const ready = 1; const [field]: readonly Field[] = []; // Which fields are allowed? ',
    '<ide_selection>const ready = 1; const {field}: keyof Config = input; // Is that valid? ',
    "<ide_selection>const ready = prepare(); 'Are you sure? Continue'.trim(); ",
    '<ide_selection>const Dialog = class { constructor() {} get message() { return "Are you sure? Continue"; } }; ',
    "<ide_selection>const Dialog = class { close() {} get message() { return'Are you sure? Continue'; } }; ",
    '<ide_selection>const Dialog = class { ready = true; public message = "Are you sure? Continue"; }; ',
    '<ide_selection>const ok = true; type Choice = "Are you sure? Continue" | "Stop"; ',
    "<ide_selection>const ok = true; interface Form { message: 'Are you sure? Continue' } ",
    "<ide_selection>const ok=true;if(ok)verify();else throw'Are you sure? Continue'; ",
    "<ide_selection>const ok=true;if(ok)verify();else throw's old value. Is that correct?'; ",
    "<ide_selection>const item = getItem(); if(item)show();else return'What is this?'; ",
    "<ide_selection>const match = key in's a question? Continue'.split(' '); ",
    "<ide_selection>const present = index in' Is this order ready? More selected text ",
    "<ide_selection>const present = index instanceof's type. Is this order ready? ",
    "<ide_selection>const result = value throw' Are you sure? Continue'; ",
    "<ide_selection>const result = ok ? value : fallback throw's old value. Is that correct? ",
    "<ide_selection>const ok = true; function pick() { if (ok) return 1; else return'What is this?'; } ",
    "<ide_selection>const count = total/* Is this necessary? */ / size; ",
    "<ide_selection>const ready = true; export type Message = 'Are you sure? Continue'; ",
    "<ide_selection>const list = items; for (const item of list) /Are you sure? Continue/.test(item); ",
    "<ide_selection>const ratio = total / count; // Is this needed? ",
    "<ide_selection>const ratio = total /* tax */ / count; // Is this needed? ",
    "<ide_selection>const ratio = timings.await / count; // Is this needed? ",
    '<ide_selection>const pattern = await /* read */ /"/; // Is this needed? ',
    "<ide_selection>const ratio = (total + tax) / count; // Is this needed? ",
    "<ide_selection>const cents = 42; // Round down. Is this still needed? ",
    "<ide_selection>export const submit = true; // Is this needed? ",
    "<ide_selection>let submit = true; /* Is this needed? */ ",
    '<ide_selection>const copy = "Is this needed? Please confirm."; ',
    '<ide_selection>const pattern = /"/; // Is this needed? ',
    '<ide_selection>const pattern = /* match quotes */ /"/; // Is this needed? ',
    "<ide_selection>const pattern = /abc/; // TODO: Is this needed? ",
    "<ide_selection>const pattern = /abc/; // Should I change this? ",
    "[Image #1] <ide_selection>export function total() {} ",
    "<ide_opened_file>src/checkout.ts ",
    "[Image #1] [Image #2] <ide_opened_file> # Notes ",
    "<browser_instruction>Open the following browser tabs. ",
    "<browser_instruction>Browser tools are available. Open a tab before you read a page. ",
    "<browser_instruction> Browser tools are available. Open a tab before you read a page. ",
    "<user_query><ide_selection>return cart.total ",
  ])("lets the first request replace an old clipped note starting with %s", (start) => {
    const firstPrompt = (start + "more selected code ".repeat(20)).slice(0, 200);
    const old = session({ firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" });
    expect(sessionTitle(old)).toBeUndefined();
    const request = "Fix the checkout total";
    expect(takeFromPrompt(old, request, "2026-12-19T11:00:00Z")).toMatchObject({ title: request, firstPrompt: request });
  });

  it.each([
    "active ? getItem()! - offset",
    "active ? getItem() ? left : right",
    "active ? getItem()? new Item()",
    "active ? getItem()? value as Item",
    "active ? getItem()? key in items",
    "active ? getItem()? typeof value",
    "active ? getItem()? await load()",
    "active ? getItem()? async x => x",
    "active ? getItem()? function helper() {}",
    "active ? getItem()? class Example {}",
    "active ? getItem()! as Item",
    "return active ? getItem()? value is Item : retry : fallback;",
    "active ? getItem()? value is! Item : retry : fallback",
    "active ? getItem()? item is not null : retry is Retry : fallback",
    "active ? getItem()? value is Item : retry",
    "active ? getItem()? value is Item : retry({ id: 2 }) : fallback",
    "active ? getItem()! ?? fallback",
    "if (ok) return active ? getItem() + offset",
    "if (ok) return active ? getItem()! - offset",
    "active ? getItem()! + (taxable ? tax : 0)",
    "active ? getItem()! + (taxable ? tax",
    "active ? getItem()! + amounts[taxable ? 0 : 1]",
    "active ? getItem()! + price({tax: taxable ? tax : 0})",
    "active ? getItem()! + price({tax: taxable ? tax",
    "cache[ await ready ? current",
    "render( key in options ? current",
    "active ? getItem()! + (taxable ? (ready ? rate",
    "[active ? current",
    "(await ready ? current",
    "function get() { log(); return rows[index] && key in config ? current",
    "function get() { log(); return rows[index] || value instanceof Date ? current",
    "function get() { log(); return rows[index] && (key in config ? current",
    "function get() { log(); return rows[keys[i]] && key in config ? current",
    "function get() { log(); return lookup(value) ?? key in config ? current",
    "function get() { log(); return foo && bar in config ? current",
    "function get() { log(); return foo || value instanceof Date ? cu",
    "function get() { log(); return foo ?? value as boolean ?",
    "function get() { log(); return data?.[i] && key in config ? current",
    "function get() { log(); if (ok) return rows[i].active || key in config ? current",
    "function get() { log(); return foo && bar in config ? current?.value",
    "function get() { log(); return lookup(value) || key in config ? current[i] + offset",
    "function get() { log(); return rows[index] && key in config ? Current: new Date()",
    "function get() { log(); return rows.length > 0 && key in config ? current",
    "function get() { log(); return rows[i].length >= limit || key in config ? current",
    "function get() { log(); return rows.length < 1 && key in config ? current",
    "function get() { log(); return count() <= max() && value instanceof Date ? current",
    "function get() { log(); return rows.length !== 0 && key in config ? current",
    "function get() { log(); return (count() > 0) && key in config ? current",
    "function get() { log(); return lookup(a && b) > 0 && key in config ? current",
    "function get() { log(); return (ready && count > 0 && key in config ? current",
    "function get() { log(); return expected === typeof value ? current",
    "function get() { log(); return expected !== typeof value ? current",
    "function get() { log(); return rows.length >= (count + 1) && key in config ? current",
    "function get() { log(); return count + offset >= min && key in config ? current",
    "function get() { log(); return count - offset <= min || key in config ? current",
    "function get() { log(); if (ok) return count * factor > 1 && key in config ? current",
    "function get() { log(); return rows[i] / total < 0.5 && key in config ? current",
    "function get() { log(); return count % 2 === 0 && key in config ? current",
    "function get() { log(); return count + getOffset() >= min && key in config ? Current: new Date()",
    "function get() { log(); return(ready) && key in config ? current",
    "function get() { log(); rows.length > 0 && key in config ? current",
    "function get() { log(); foo && key in config ? current?.field",
    "[active && key in config ? current",
    "[count + offset > 0 && key in config ? new Date()",
    "[count + offset > 0 && key in config ? current!",
    "function get() { log(); count + offset >= min && key in config ? await fallback",
    "function get() { log(); count + offset >= min && key in config ? current ?? fallback",
    "function get() { log(); active && key in config ? current?.",
    "function get() { log(); active && key in config ? current.",
    "function get() { log(); active && key in config ? Result: new Date()",
    "function get() { log(); active && key in config ? Result: new Date(now())",
    "function get() { log(); active && key in config ? Result: await load()",
    "function get() { log(); active && key in config ? Result: typeof value",
  ])(
    "keeps a selection clipped before the alternate branch after %s replaceable", (branch) => {
      const start = '<ide_selection>const label = "';
      const end = '"; ' + branch;
      const firstPrompt = start.padEnd(200 - end.length, "x") + end;
      const old = session({ firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" });
      expect(sessionTitle(old)).toBeUndefined();
      const request = "Fix the checkout total";
      expect(takeFromPrompt(old, request, "2026-12-19T11:00:00Z")).toMatchObject({ title: request, firstPrompt: request });
    },
  );

  it.each([
    "<ide_selection>const total = price * quantity;",
    '<ide_selection>const pattern = /"/;',
    '<ide_selection>const pattern = /* match double quotes */ /"/;',
    '<ide_selection>const pattern = /* a */ /* b */ /"/;',
    '<ide_selection>const pattern = await /* a */ /"/;',
    '<ide_selection>const pattern = selected ? /"/ : /a/;',
    '<ide_selection>const value = read(); if (debug) { log(value); } /"/.test(value);',
    '<ide_selection>const value = read(); if (debug) /"/.test(value);',
    '<ide_selection>const pattern = // match quotes\n/"/;',
    "<ide_selection>const pattern = /* match */ /'/;",
    "<ide_selection>const pattern = /['\"]/g;",
    "<ide_selection>const pattern = /a\\/b/; // Match a path.\n",
    "<ide_selection>const total = 42; // keep the last value\n",
    "<ide_selection> export function total() {}",
    "<ide_selection>return cart.total",
    "<ide_opened_file>src/checkout.ts",
    "<ide_opened_file> # Notes",
    "<browser_instruction>Open the following browser tabs.",
    "<browser_instruction>Browser tools are available. Open a tab before you read a page.",
    "<browser_instruction>Browser tools are available.",
  ])("keeps a typed quotation that resembles a clipped note: %s", (start) => {
    const sent = start + " Why is this expression selected? " + "More context. ".repeat(20);
    const contraction = sent.replace("Why is", "Why isn't");
    expect(nextFirstPrompt({ firstPrompt: contraction.slice(0, 200) }, "Check the rounding logic", "2026-12-19T11:00:00Z")).toBeNull();
    const legacy = session({ firstPrompt: sent.slice(0, 200), firstPromptAt: "2026-12-19T10:00:00Z" });
    expect(nextFirstPrompt(legacy, "Check the rounding logic", "2026-12-19T11:00:00Z")).toBeNull();
    expect(sessionTitle(legacy)).toBeDefined();
    const saved = takeFromPrompt({}, sent, "2026-12-19T10:00:00Z");
    expect(saved.firstPrompt).toContain("Why is this expression selected?");
    expect(nextFirstPrompt(saved, "Check the rounding logic", "2026-12-19T11:00:00Z")).toBeNull();
    expect(sessionTitle(session({ firstPrompt: saved.firstPrompt }))).toBeDefined();
    expect(isTypedPromptOf([prompt(sent, saved.firstPromptAt!)], saved.firstPrompt!)).toBe(true);
    expect(isTypedPromptOf([prompt(sent, saved.firstPromptAt!)], saved.firstPrompt!.slice(0, 150))).toBe(false);
  });

  it.each(["", " /* tax */", " /* a */ /* b */"])("keeps a legacy question between two division operators with comment '%s'", (comment) => {
    const sent = "<ide_selection>const ratio = total" + comment + " / count; Why does this round down? Compare total / 100. " + "More context. ".repeat(20);
    const firstPrompt = sent.slice(0, 200);
    expect(sessionTitle(session({ firstPrompt }))).toContain("Why does this");
    expect(nextFirstPrompt({ firstPrompt }, "Fix the checkout total", "2026-12-19T11:00:00Z")).toBeNull();
  });

  it("preserves questions with possessives, paths and division in quoted selections", () => {
    for (const code of [
      "const total = cart.total; Why does James' order fail?",
      'const role = "admin"; The users\' roles change during sign-in. Why does this default to admin?',
      "const total = cart.total; What is the users' total?",
      "const total = cart.total; What is the users’ total?",
      "const ratio = obj.if() / count; Why does this round down? Compare total / 100.",
      "const result = ready; What does this return? Example: /src/index.ts",
      "const result = ready; How do I return this? Example: myFile.ts",
      'const status = getStatus(); Why is "disabled" selected?',
      'const role = "admin"; Why does `role` change?',
      'const role = "admin"; Question: delete this? Example: on sign-out.',
      "const value = compute(); Why is the return's type wrong?",
      "const item = getItem(); The return's type looks wrong. Can you fix it?",
      "const item = source The return's type looks wrong. Can you fix it?",
      "const item = getItem(); Each await's result looks wrong. What is happening?",
      "const item = getItem(); That throw's message changed. Why did it change?",
      "const value = compute() Why is the return's type wrong?",
      'const role = "admin" Question: delete this? Example: on sign-out.',
      'const count = 1 Why is "admin" selected?',
      'const count = 1; What is "admin"?',
      'const Dialog = class { close() {} get message() { return "Ready"; } }; Why is "Ready" selected?',
      "const value = compute(); See https://example.net/read. Why is the order wrong?",
      "const value = compute(); How does “item” work?",
      "const value = compute(); Why did this fail (again)?",
      "const value = compute(); Could this have to do with item.foo?",
      "const files = list(); Why does the src/* glob skip some files?",
      "const files = list(); Why does src/**/*.ts skip some files?",
      'const dialog = create(); Explain why the dialog says "Are you sure?"',
      'const dialog = create(); Why do you see "Are you sure?"',
      'const status = getStatus(); Question: Why show "Are you sure?"',
      'const field: keyof Config = "port"; Вопрос: Почему здесь "Вы уверены?"',
      'const field: keyof Settings = "theme"; Why show "Are you sure?"',
      'const status = getStatus(); Question (UI): Why show "Are you sure?"',
      'const status = (getStatus()) Question (UI): Why show "Are you sure?"',
      'const status = getStatus(); Question [UI]: Why is "Are you sure?"',
      'const value = load(); Why use { message: "Are you sure?" }?',
      'const opts = load(); Why does { message: "Are you sure?" } fail?',
      'const value = load(); Why use = "Are you sure?"',
      'const title = read(); Display as dialog title "Are you sure?"',
      'const settings = load(); Question: readonly field "What does this mean?"',
      'const settings = load(); Question: unique field "What does this mean?"',
      'const settings = load(); Question: namespace option "What does this mean?"',
      'const title = read(); Which satisfies this requirement "Are you sure?"',
      "const value = load(); Question: The return's type is wrong. Can you fix it?",
      "const files = list(); Problem: Why does src/* skip files?",
      "const dialog = create(); Explain why the dialog says 'Are you sure?'",
      'const d = class { get message() { return "Hello"; } }; Why does it say "Are you sure?"',
      "const total = findTotal(cart); Expected behavior: return null? Current behavior: throws.",
      "const ratio = function () { return 12; } / count; Why does this round down? Compare total / 100.",
      "const ratio = function size(x) { return x; } / count; Why is this allowed? Compare size / 2.",
      "const ratio = { valueOf() { return 12; } } / count; Why does this round down? Compare total / 100.",
      "const path = configPath; Where is this used? /src/config.ts is another example.",
      "const a = path; Where is this used? /* compare */ /src/cart.ts",
      ...["timings.await", "timings?.return", "metrics. /* t */ await", "obj.throw", "values.$await", "obj.case", "obj['yield']"]
        .map((operand) => "const mean = " + operand + " / count; Why does this round down? Compare total / 100."),
    ]) {
      const firstPrompt = ("<ide_selection>" + code + " More context.".repeat(20)).slice(0, 200);
      const savedTitle = sessionTitle(session({ firstPrompt }));
      expect(savedTitle, code).toBeDefined();
      expect(savedTitle, code).toBe(title(firstPrompt));
      expect(nextFirstPrompt({ firstPrompt }, "Fix the checkout total", "2026-12-19T11:00:00Z"), code).toBeNull();
    }
  });

  it.each([
    "<ide_selection>function preview<T>(value: T) always throws after upgrading. Why? It worked before the update.",
    "<ide_selection>const {price, tax} = cart; the total changed. How?",
    "[Image #1] <ide_selection>let [first] = items; Почему? Раньше работало.",
    "<user_query><ide_selection>export function size() {} Why?",
    "<ide_selection>return cart.total() Why?",
    "<ide_selection>const total = 42; Why?!",
    "<ide_selection>const total = 42; Why? Example: wrong tax.",
    "<ide_selection>const total = 42 Why?",
    "<ide_selection>const total = 42. لماذا؟",
    "<ide_selection>const value = load(); // selected\nWhy?",
    "<ide_opened_file>src/checkout.ts — Why?",
    "<browser_instruction>Open the following browser tabs. Why?",
    "<ide_selection># Notes\nPourquoi ?",
    "<ide_selection>const total = getTotal(); return null? calculateTotal() throws for an empty cart.",
    "<ide_selection>const cart = load(); return null? cart.total({ tax: 0 }) fails here.",
    "<ide_selection>const sum = total(); Why? calculateTotal() throws.",
    "<ide_selection>const total = 42; Why? :) This used to work.",
    "<ide_opened_file>src/checkout.ts Can you look at this? :) The total changes when I refresh the cart.",
    "<browser_instruction>Open the following browser tabs. Is this needed? :-)",
    "<ide_selection>const total = 42; Works as intended? Expected: yes.",
    "<ide_selection>const total = 42; Why? Tax (VAT) + shipping = 0.",
    "<ide_selection>const total = read(); return null? calculateTotal(). Check the logs.",
    "<ide_selection>const total = read(); Why? calculateTotal()! It should never run.",
    "<ide_selection>const total = read(); return null? calculateTotal()! Example: empty cart.",
    "<ide_selection>const total = read(); Works in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); Works in Node.js? Expected: yes.",
    "<ide_selection>const total = 42; Works in Node.js, or in Chrome? Expected: yes.",
    "<ide_selection>const total = 42; Works in Node.js (v22), or in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); Why? calculateTotal()! - This is unexpected.",
    "<ide_selection>const total = read(); Why? calculateTotal()! - This is unexpected. Example: empty cart.",
    "<ide_selection>const total = read(); Why? calculateTotal()! - Example: empty cart.",
    "<ide_selection>const total = read(); Why? calculateTotal()? Example: empty cart. Expected: no tax.",
    "<ide_selection>const total = read(); Why? calculateTotal()? Example: empty cart.",
    "<ide_selection>const total = read(); Why? calculateTotal()! - See example({ tax: 2 }).",
    "<ide_selection>const count = samples! / total; Why is this slow? Compare sum / 60.",
    "<ide_selection>const count = read()!! / total; Why is this slow? Compare sum / 60.",
    "<ide_selection>const count = read() /* same line */ ! / total; Why is this slow? Compare sum / 60.",
    "<ide_selection>const count = samples!\n / total; Why is this slow? Compare sum / 60.",
    "<ide_selection>const ready = check()\n!/no matching items? found/.test(message); Why?",
    "<ide_selection>const total = read(); Works in Node.js (v22) or in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); (Works in Chrome? Expected: yes.)",
    "<ide_selection>const total = read()\n(Works in Chrome? Expected: yes.)",
    "<ide_selection>const total = read(); Works in Chrome? Expected: new data.",
    "<ide_selection>const total = read(); Why? Expected: new Date() instead of null.",
    "<ide_selection>const total = read(); Why? Expected: new Date().",
    "<ide_selection>const total = read(); Why? Expected: await fetch() first.",
    "<ide_selection>const total = read(); Why? calculateTotal()! - This is unexpected; please help.",
    "<ide_selection>const total = read(); Works in Chrome? Expected: new data; actual: old data.",
    "<ide_selection>const total = read(); Why? Expected: new data; actual: old data.",
    "<ide_selection>const total = read(); Works in Chrome? Expected: new data; still seeing stale results.",
    "<ide_selection>const total = read(); Why? Expected: new Date(); actual: null.",
    "<ide_selection>const total = read(); Why? Expected: new Date(); default: null.",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), actual: null.]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not null.]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not rows[0].]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not calc(rows[0]).]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not null]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not 0]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not -1]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), not 42.5]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), got 0]",
    "<ide_selection>const total = read(); [Почему? Expected: new Date(), а не 0]",
    "<ide_selection>const total = read(); Works with foo && bar in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); Works with foo || bar in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); Works with foo ?? bar in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); [Works with rows[index] && bar in Chrome? Please check.]",
    "<ide_selection>const total = read(); [Works with (foo && bar) in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Works with (foo || bar) in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Works with (foo ?? bar) in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Works with rows[foo && bar] in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Works with x > 0 && bar in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Works with foo == 1 || bar in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); timeout > 0 in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); delay >= 1 in Safari? Example: slow load.",
    "<ide_selection>const total = read(); timeout <= limit in Chrome? Expected: new data; actual: stale data.",
    "<ide_selection>const total = read(); foo && bar in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); [timeout > 0 in Chrome? Expected: yes.]",
    "<ide_selection>const total = read(); [Why? Expected: new Date(), default 0]",
    "<ide_selection>const total = read(); (timeout > 0 in Chrome? Please check.)",
    "<ide_selection>const total = read(); (Can we use timeout > 0 in Chrome? Expected: new Date())",
    "<ide_selection>const settings = { default: null }; Why? Expected: new Date(); default: null.",
    "<ide_selection>const total = read(); Works in Node.js[v22], or in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); Works in Node.js [v22], or in Chrome? Expected: yes.",
    "<ide_selection>const total = read(); [Does this work in Chrome? Please compare it with Firefox.]",
    "<ide_selection>const total = read(); [Does this work in Chrome?]",
    "<ide_selection>const total = read(); ( Why?)",
    "<ide_selection>const total = read(); [ ( Why? Expected: new Date() instead of null. ) ]",
    "<ide_selection>const total = read(); ( Does this work in Chrome? Please compare it with Firefox. )",
    "<ide_selection>const total = read(); [ Does this work in Chrome? Expected: yes. ]",
    "<ide_selection>const total = read(); [Why? Please compare it with Firefox.]",
    "<ide_selection>const total = read(); ( Works in Chrome? Expected: new data; actual: old data. )",
    "<ide_selection>const total = read(); [Works in Node.js (v22), or in Chrome? Expected: yes.]",
  ])("preserves a standalone question in a legacy excerpt: %s", (start) => {
    const firstPrompt = (start + " More context.".repeat(20)).slice(0, 200);
    const old = session({ firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" });
    expect(sessionTitle(old)).toBeDefined();
    expect(sessionTitle(old)).toBe(title(firstPrompt));
    expect(takeFromPrompt(old, "Check the release notes", "2026-12-19T11:00:00Z")).toEqual({});
  });

  it.each([
    "(Can we use timeout > 0 in Chrome? Thanks)",
    "[Can we use timeout >= 1 in Chrome? Thanks]",
    "(timeout > 0 in Chrome? Thanks)",
    "(Can we use timeout > 0 in Chrome? Thanks",
    "(timeout > 0 in Chrome? Thanks.",
    "[timeout <= 0 in Chrome? Yes. Still broken",
  ])("keeps a wrapped question when the rest of the preview is cut off: %s", (question) => {
    const firstPrompt = ("<ide_selection>const total = read(); " + question + " Please verify the settings".repeat(10)).slice(0, 200);
    const old = session({ firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" });
    expect(sessionTitle(old)).toBe(title(firstPrompt));
    expect(takeFromPrompt(old, "Fix the checkout total", "2026-12-19T11:00:00Z")).toEqual({});
  });

  it.each([
    "Why? calculateTotal()? Check the logs",
    "Why? calculateTotal({ tax: 2 })? Check the logs",
    "Why? calculateTotal()? check the logs",
    "Why? calculateTotal()? Check 2 items",
    "Why? calculateTotal()? This is wrong: missing total",
    "Why? calculateTotal()? Check the logs: error at 10:30",
    "Почему? cart.total()? Проверь настройки",
  ])("preserves a question followed by a call when the next sentence is clipped: %s", (question) => {
    const end = '"; ' + question;
    const firstPrompt = '<ide_selection>const label = "'.padEnd(200 - end.length, "x") + end;
    const old = session({ firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" });
    expect(sessionTitle(old)).toBe(title(firstPrompt));
    expect(takeFromPrompt(old, "Fix the checkout total", "2026-12-19T11:00:00Z")).toEqual({});
  });

  it("uses a real line break to separate a question from a selection comment", () => {
    const sent = "<ide_selection>const cents = 42; // Round down.\nIs this still needed? " + "More context. ".repeat(20);
    const captured = takeFromPrompt({}, sent, "2026-12-19T10:00:00Z");
    const next = (firstPrompt: string) => nextFirstPrompt({ firstPrompt }, "Fix the checkout total", "2026-12-19T11:00:00Z");
    expect(next(captured.firstPrompt!)).toBeNull();
    expect(next(sent.slice(0, 200))).toBeNull();
    // An old folded preview has lost the only evidence of the line break.
    expect(next(sent.replace("\n", " ").slice(0, 200))?.firstPrompt).toBe("Fix the checkout total");
  });

  it.each(["<ide_selection>", "<browser_instruction>"])("keeps a long typed question starting with %s", (tag) => {
    const sent = tag + "Why does this tag appear? " + "Here is more context. ".repeat(20);
    const legacy = session({ firstPrompt: sent.slice(0, 200) });
    expect(sessionTitle(legacy)).toContain("Why does this tag appear?");
    expect(nextFirstPrompt(legacy, "Fix the checkout total", "2026-12-19T11:00:00Z")).toBeNull();
    const saved = takeFromPrompt({}, sent, "2026-12-19T10:00:00Z");
    expect(saved.firstPrompt).toBe(legacy.firstPrompt);
    expect(isTypedPromptOf([prompt(sent, saved.firstPromptAt!)], saved.firstPrompt!)).toBe(true);
    expect(nextFirstPrompt(saved, "Fix the checkout total", "2026-12-19T11:00:00Z")).toBeNull();
  });

  it("keeps a paste behind a long note of an editor as the first prompt", () => {
    // Older excerpts collapsed the line break after a tag to a space.
    for (const firstPrompt of [
      "<ide_selection> The user selected lines 3 to 5 from /src/cart.ts. </ide_selection>",
      "<ide_opened_file> The user opened the file /src/cart.ts in the IDE.</ide_opened_file>",
      "<browser_instruction> # Browser tools Open a tab",
      "<browser_instruction># Claude in Chrome browser automation You can use the browser",
    ]) {
      const old = { firstPrompt, firstPromptAt: "2026-12-19T10:00:00Z" };
      expect(nextFirstPrompt(old, "fix the login redirect", "2026-12-19T11:00:00Z")?.firstPrompt).toBe("fix the login redirect");
    }
    const paste = '<pasted_content id="a1">\nstack trace line\n</pasted_content id="a1">';
    for (const tag of ["browser_instruction", "ide_selection"]) {
      const note = `<${tag}>${"Browser tools are available. ".repeat(160)}</${tag}>`;
      const kept = nextFirstPrompt({}, `${note}\n${paste}`, "2026-12-19T10:00:00.000Z");
      expect(kept?.firstPrompt, tag).toBe('<pasted_content id="a1"> stack trace line </pasted_content id="a1">');
      // A later prompt does not take its place.
      expect(nextFirstPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z"), tag).toBeNull();
      // A note with nothing behind it stays until there is a prompt.
      expect(nextFirstPrompt({}, note, "2026-12-19T10:00:00.000Z")?.firstPrompt, tag).toMatch(new RegExp(`^<${tag}>`));
      for (const eol of ["\n", "\r\n"]) {
        const cut = `<${tag}>${eol}# Browser tools${eol}Open a tab`;
        expect(promptPreview(cut)).toBe("");
        expect(title(cut)).toBeUndefined();
        const kept = nextFirstPrompt({}, cut, "2026-12-19T10:00:00.000Z");
        expect(nextFirstPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z")?.firstPrompt).toBe("fix the login redirect");
      }
      for (const lines of [1, 30]) {
        const kept = nextFirstPrompt({}, `<${tag}>\n${"A note on its own line.\n".repeat(lines)}</${tag}>`, "2026-12-19T10:00:00.000Z");
        expect(nextFirstPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z")?.firstPrompt, tag).toBe("fix the login redirect");
      }
      // Also when what is kept of it ends right behind the tag of a second one.
      const first = "<ide_opened_file></ide_opened_file> ";
      const filled = first.replace("><", `>${"x".repeat(200 - first.length - `<${tag}>`.length)}<`);
      const cut = nextFirstPrompt({}, `${filled}<${tag}>one more note</${tag}>`, "2026-12-19T10:00:00.000Z");
      expect(cut?.firstPrompt.endsWith(`<${tag}>`), tag).toBe(true);
      expect(nextFirstPrompt(cut ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z")?.firstPrompt, tag).toBe("fix the login redirect");
      const partial = nextFirstPrompt({}, `${filled.replace("</", "xx</")}<${tag}>one more note</${tag}>`, "2026-12-19T10:00:00Z");
      expect(nextFirstPrompt(partial ?? {}, "fix the login redirect", "2026-12-19T11:00:00Z")?.firstPrompt, tag).toBe("fix the login redirect");
    }
  });

  it("is never made from text nobody typed", () => {
    for (const text of [
      "<task-notification>\n<task-id>b9pu</task-id>",
      "<agent-message from=\"a1\">[Subagent hand-back] The text below is the final report",
      "<command-name>/review</command-name>",
      "[Request interrupted by user]",
      "Base directory for this skill: /home/ada/.claude/skills/browse",
      "This session is being continued from a previous conversation that ran out of context.",
      "Caveat: The messages below were generated by the user while running local commands. DO NOT respond to these messages",
      "<command-name>/plugin</command-name>\n            <command-message>plugin</command-message>\n            <command-args>install the review tools</command-args>",
      "<teammate-message teammate_id=\"lead\" summary=\"next\">\nPlease review the checkout flow now\n</teammate-message>",
      "Another Claude session sent a message:\n<agent-message from=\"a1\">\nPlease review the checkout flow now\n</agent-message>",
      "Another Claude session sent a message while you were working:\n<cross-session-message from=\"a1\">\nPlease review the cart",
      "Another Claude session sent a message:\n<teammate-message teammate_id=\"lead\">\nPlease review the checkout flow now\n</teammate-message>",
      "[SYSTEM NOTIFICATION - NOT USER INPUT]\nA background agent has finished its work",
      "New session - 2026-12-19T10:00:00.000Z",
      "   ",
    ]) {
      expect(title(text), text).toBeUndefined();
      expect(promptPreview(text), text).toBe("");
    }
    for (const asked of ["can you check what it says?", "<example> is the tag to document", "<agent-messages> is the tag to document"]) {
      const text = `Another Claude session sent a message: ${asked}`;
      expect(title(text), text).toBe(text);
    }
  });

  describe("from a prompt that T3 Code sent in its envelope", () => {
    const instructions = "## T3 Code orchestration\n\nOrdinary coding tasks need no T3 tools.\n- Subagents: use your native tool.";
    const at = "2026-12-19T10:00:00.000Z";
    const envelope = (tag: string, request: string, behind = "") => `<${tag}>${instructions}</${tag}>\n\n<user_request>\n${request}\n</user_request>${behind}`;
    const runtime = "\n\n<runtime_info>In case you're asked: you are running in T3 Code through the Codex harness.</runtime_info>\n<pull_request_linking>Link each PR.</pull_request_linking>";

    it.each(["t3_code_instructions", "t3_code_orchestration_instructions"])("is the request and not the instructions (%s)", (tag) => {
      for (const sent of [envelope(tag, "fix the login redirect"), envelope(tag, "fix the login redirect", runtime), envelope(tag, "fix the login redirect").replace(/\n/g, "\r\n")]) {
        expect(title(sent)).toBe("fix the login redirect");
        expect(nextFirstPrompt({}, sent, at)?.firstPrompt).toBe("fix the login redirect");
        expect(promptPreview(sent)).toBe("fix the login redirect");
      }
      // The request ends at its closing tag, also when what T3 Code put behind it was cut off.
      expect(nextFirstPrompt({}, envelope(tag, "fix the login redirect", "\n\n<runtime_in"), at)?.firstPrompt).toBe("fix the login redirect");
      // Cut off inside the request, what is there still counts. Cut off before it, nobody typed anything.
      expect(promptPreview(envelope(tag, "fix the login redirect").slice(0, -"redirect\n</user_request>".length))).toBe("fix the login");
      expect(promptPreview(`<${tag}>${instructions}`)).toBe("");
      expect(title(`<${tag}>${instructions}</${tag}>`)).toBeUndefined();
      // With nothing typed in it, the instructions still do not become the first prompt.
      expect(nextFirstPrompt({}, `<${tag}>${instructions}`, at)).toBeNull();
      expect(nextFirstPrompt({}, envelope(tag, ""), at)).toBeNull();
      expect(nextFirstPrompt({}, envelope(tag, "[Image #1]", runtime), at)?.firstPrompt).toBe("[Image #1]");
    });

    it("keeps a quoted or pasted runtime note as the person's words once it is the kept first prompt", () => {
      const note = "<runtime_info>In case you're asked: you are running in T3 Code through the Codex harness.</runtime_info>";
      const later = "2026-12-19T11:00:00.000Z";
      // Kept on one line, a quotation reads the same as a note T3 Code added, so the kept text is never cut back.
      for (const sent of [`Explain: ${note}`, `status? ${note} <workspace_folders>x</workspace_folders> explain this suffix`, `<pasted_content id="a1">\n${note}\n</pasted_content id="a1">`]) {
        const kept = nextFirstPrompt({}, sent, at);
        expect(kept?.firstPrompt, sent).toBe(sent.replace(/\s+/g, " ").slice(0, 200));
        expect(nextFirstPrompt(kept ?? {}, "Why is this included?", later), sent).toBeNull();
      }
      const named = takeFromPrompt({}, `Explain: ${note}`, at);
      expect(named.title).toMatch(/^Explain: <runtime_info>/);
      expect(titleFromPrompt(named, "fix the login redirect", later)).toBeNull();
    });

    it("keeps a request that is only a paste as the first prompt, with its tags and its time", () => {
      const paste = '<pasted_content id="a1">\nstack trace line\n</pasted_content id="a1">';
      const first = nextFirstPrompt({}, envelope("t3_code_instructions", paste, runtime), at);
      // Long instructions in front must not push the paste out of what is kept.
      expect(instructions.length).toBeLessThan(200);
      const long = nextFirstPrompt({}, `<t3_code_instructions>${"x ".repeat(400)}</t3_code_instructions>\n\n<user_request>\n${paste}\n</user_request>`, at);
      for (const kept of [first, long]) {
        expect(kept).toEqual({ firstPrompt: '<pasted_content id="a1"> stack trace line </pasted_content id="a1">', firstPromptAt: at });
        expect(promptPreview(kept?.firstPrompt)).toBe("stack trace line");
        // A later prompt does not take its place or its time.
        expect(nextFirstPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z")).toBeNull();
        expect(takeFromPrompt(kept ?? {}, "fix the login redirect", "2026-12-19T11:00:00.000Z")).toEqual({ title: "fix the login redirect", titleAt: "2026-12-19T11:00:00.000Z" });
      }
    });

    it("drops the note about its runtime that T3 Code puts behind a later prompt", () => {
      const note = "<runtime_info>In case you're asked: you are running in T3 Code through the Codex harness, as GPT-6 with high reasoning effort. No need to mention this otherwise.</runtime_info>";
      const linking = "\n\n<pull_request_linking>\nLink each PR you create.\nIf available, call link_issue.\n</pull_request_linking>";
      const feedback = "\nUse `t3_feedback` only when the user asks you to send T3 feedback.";
      const folders = "\n\n<workspace_folders>\n- /src/app\n</workspace_folders>";
      for (const behind of [note, note + linking, note + linking + feedback, note + feedback + folders, note + linking + feedback + folders]) {
        const sent = `what is the status of the deploy?\n\n${behind}`;
        expect(nextFirstPrompt({}, sent, at)?.firstPrompt, behind).toBe("what is the status of the deploy?");
        expect(title(sent), behind).toBe("what is the status of the deploy?");
      }
      // Quoted inside a line, or with the person's own words behind it, it is theirs. So is a line that only names the tool.
      for (const quoted of [`why does T3 Code add ${note} to my prompt?`, `Explain this exact note: ${note}`, `status?\n\n${note}\nand what does it mean?`, `status?\n\n${note}\n\`t3_feedback\` fix the login redirect`]) {
        expect(nextFirstPrompt({}, quoted, at)?.firstPrompt, quoted).toBe(quoted.replace(/\s+/g, " ").slice(0, 200));
      }
    });

    it("keeps the words of a prompt that is about these tags", () => {
      const plain = "Explain the <t3_code_instructions> tag and how T3 Code puts a prompt in <user_request>";
      expect(nextFirstPrompt({}, plain, at)?.firstPrompt).toBe(plain);
      expect(title(plain)).toBe("Explain the <t3_code_instructions> tag and how T3 Code puts a prompt in…");

      const closed = "why does <t3_code_instructions>x</t3_code_instructions> end at </user_request> here?";
      expect(nextFirstPrompt({}, closed, at)?.firstPrompt).toBe(closed);

      // Also when the tag opens the prompt: instructions with no request behind them are not T3 Code's envelope.
      const leading = "<t3_code_instructions>example</t3_code_instructions> what does this tag mean?";
      expect(nextFirstPrompt({}, leading, at)?.firstPrompt).toBe(leading);
      expect(title(leading)).toBe(leading);
      // Cut off where the request would start, it still is the envelope, with nothing typed in it.
      expect(promptPreview("<t3_code_instructions>example</t3_code_instructions>\n\n<user_req")).toBe("");

      // The same words inside a request stay too, and the request ends at its last closing tag.
      for (const request of [plain, closed]) {
        expect(nextFirstPrompt({}, envelope("t3_code_instructions", request), at)?.firstPrompt).toBe(request);
        expect(nextFirstPrompt({}, envelope("t3_code_instructions", request, runtime), at)?.firstPrompt).toBe(request);
      }
    });
  });

  it.each([
    ["on its own", "", ""],
    ["in the tags of a query", "<user_query>\n", "\n</user_query>"],
    ["behind the open file of an editor", "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>\n", ""],
  ])("is the line a person typed when a transcript holds it as a command %s", (_, before, after) => {
    const held = (text: string) => `${before}${text}${after}`;
    const command = "<command-message>review</command-message>\n<command-name>/review</command-name>";
    const sent = `${command}\n<command-args>the checkout flow for races</command-args>`;
    const line = "/review the checkout flow for races";
    expect(title(held(sent))).toBe(line);
    expect(nextFirstPrompt({}, held(sent), "2026-12-19T10:00:00.000Z")?.firstPrompt).toBe(line);
    expect(title(`${before}${sent.slice(0, -20)}`)).toBe("/review the checkout flow for");
    expect(title(held(command))).toBeUndefined();
    expect(promptPreview(held(command))).toBe("/review");
    expect(promptPreview(held("<command-name>/model</command-name>"))).toBe("");
  });

  it("shortens links and paths to the part that names something", () => {
    expect(title("review https://github.com/acme/shop/pull/42 before the release")).toBe("review shop#42 before the release");
    expect(title("https://www.example.com/blog/agent-sandboxes/?utm=x find more posts like this")).toBe("agent-sandboxes find more posts like this");
    expect(title("read /Users/ada/code/shop/src/cart.ts and fix the total")).toBe("read cart.ts and fix the total");
    expect(title("read C:\\code\\shop\\cart.ts and fix the total")).toBe("read cart.ts and fix the total");
    expect(title("https://x.com/ada/status/1234567890123456789 write a reply")).toBe("x.com write a reply");
    expect(title("https://acme.slack.com/archives/C024BE91L/p1734567890123456 summarize this thread")).toBe("acme.slack.com summarize this thread");
  });

  it("does not turn a pasted key into a heading", () => {
    // The examples from the AWS docs and the nanoid readme, and other shapes put together from them.
    const keys = [
      "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "V1StGXR8_Z5jdHi6B-myT",
      ["V1S8Q~tGXR8Z5jd", "Hi6BmyTUakgb", "J5m9g0JDMbcJqLJ"].join("."),
      "wJalrXUtnFEMIK7MDENGbPxRfiCY",
      "bRmWfPcLdHgNsJqXvTzK",
      "x7Kora2Lim9Tede4Qua8Bu",
      "Xkcd7Brtz2Plmn4Wqrst9",
      "9f86d081884c7d659a2feaa0c55ad015",
      "01ARZ3NDEKTSV4RRFFQ69G5FAV",
    ];
    for (const key of keys) {
      expect(title(`does this key work? ${key}`), key).toBe("does this key work?");
      expect(title(`use ${key} for the deploy`), key).toBe("use … for the deploy");
      expect(givenTitle(`Deploy with ${key}`), key).toBe("Deploy with …");
    }
    const letters = `hf_${"Qwer".repeat(9)}`;
    expect(title(`use ${letters} to pull the model`)).toBe("use … to pull the model");
    expect(title("refund order 123456789012345678 before noon")).toBe("refund order … before noon");
    expect(givenTitle(`Pull the model with ${letters}`)).toBe("Pull the model with …");
    expect(givenTitle("019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b")).toBeUndefined();
  });

  it("keeps the names of code, files and models, also with numbers in them", () => {
    for (const name of [
      "fix/first-run-session-titles",
      "getS3ClientForRegion",
      "useV2SessionTitleFromPrompt",
      "src/App2Config/index",
      "isValidIPv4OrIPv6Address",
      "MySqlBigInt53Builder",
      "V1beta1ServiceCIDRList",
      "x509CertificateChainValidator",
      "x86_64-PC-Windows-MSVC",
      "src/v4/locales/zh-CN.ts",
      "fs-npm-pkg-src-dst-tmp.sh",
      "GPT-4.1-mini-2025-04-14",
      "Qwen2.5-Coder-7B-Instruct-GGUF",
      "Xenova/all-MiniLM-L6-v2",
      "MAX_OBS_PER_SESSION_V2",
      "IMPLEMENTATION_PLAN_V2.md",
      "PROJECT1_PHASE2_NOTES.md",
      "a11y-i18n-l10n-helpers",
    ]) {
      expect(title(`rename ${name} for me`), name).toBe(`rename ${name} for me`);
    }
  });

  it("cuts long prompts at a word and never reads past the start of a huge one", () => {
    const long = title(`explain ${"every module of the checkout service ".repeat(20)}`)!;
    expect(long.length).toBeLessThanOrEqual(80);
    expect(long).toMatch(/ \w+…$/);
  });

  it("takes no time to speak of, whatever is pasted", async () => {
    const openers = ["", "[Image #", "[Image: source: ", "<pasted_content ", "<pasted_content>", "<ide_", "<ide_a>", "<browser_instruction>", "<t3_code_instructions>", "<t3_code_instructions>a</t3_code_instructions>", "<t3_code_instructions>a</t3_code_instructions><user_request>", "<user_query>", "```", "https://", "https://a/", "/a", "a:\\",
      "<command-message>", "<command-message>a</command-message><command-name>/a</command-name><command-args>", "Another Claude session sent a message:", "[A"];
    const bodies = ["a", "A", "1", "a1", "a1B", " ", "\n", "/", "\\", ".", "-", "a.", "/a", "/a@", "a\\", "1 ", "A - ", ").", "\u4fee", "\u2026"];
    const fill = (text: string): string => text.repeat(Math.ceil(50_000 / text.length));
    const texts = openers.flatMap((opener) => [opener ? fill(opener) : "", ...bodies.map((body) => opener + fill(body))]).filter(Boolean);
    for (const text of [...texts, fill("</pasted_content "), fill("</ide_a"), fill("</command-args>"), `<t3_code_instructions>${fill("</t3_code_instructions> ")}`, `<t3_code_instructions>a</t3_code_instructions><user_request>${fill("</user_request> a")}`, `<t3_code_instructions>a</t3_code_instructions><user_request>${fill("</user_request> <")}`, fill("<runtime_info>In case you're asked: you are running in T3 Code</runtime_info><pull_request_linking>"), `a\n<runtime_info>In case you're asked: you are running in T3 Code</runtime_info>\nUse \`t3_feedback\`${fill(" ")}\nX`, `a\n<runtime_info>In case you're asked: you are running in T3 Code</runtime_info>${fill("\n<pull_request_linking></pull_request_linking>")}X`, fill("01234567-0123-0123-0123-0123456789a")]) {
      const started = performance.now();
      takeFromPrompt({}, text, "2026-12-19T10:00:00.000Z");
      givenTitle(text);
      expect(performance.now() - started, JSON.stringify(text.slice(0, 120))).toBeLessThan(1_000);
    }
    // An import takes file names of any length, and any number of them.
    const kv = await store({
      long: ["a", "a1B", "1", "."].map((body, i) => edit(String(i), `/src/${fill(body)}`)),
      many: Array.from({ length: 16_000 }, (_, i) => edit(String(i), `/src/module${i}/file${i}.ts`)),
    });
    for (const id of ["long", "many"]) {
      const started = performance.now();
      await nameSession(kv, id);
      expect(performance.now() - started, id).toBeLessThan(1_000);
    }
  });

  it("needs words that say something, in any script", () => {
    expect(title("status?")).toBeUndefined();
    expect(title("<pasted_content id=\"1\">TypeError: x is not a function at cart.ts</pasted_content id=\"1\">")).toBeUndefined();
    expect(title("```\nnpm test -- --run\n```")).toBeUndefined();
    expect(title("修复登录页面的重定向错误")).toBe("修复登录页面的重定向错误");
  });
});

describe("the first prompt of a session", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;

  it("is the earliest one a person typed, and a harness notice only until then", () => {
    const notice = "<task-notification>\n<summary>Build finished</summary>";
    const first = nextFirstPrompt({}, notice, at(3))!;
    expect(first).toEqual({ firstPrompt: "<task-notification> <summary>Build finished</summary>", firstPromptAt: at(3) });
    expect(nextFirstPrompt(first, "<task-notification> another", at(4))).toBeNull();
    expect(nextFirstPrompt(first, "[Image #1] status?", at(4))).toEqual({ firstPrompt: "status?", firstPromptAt: at(4) });

    const typed = { firstPrompt: "status?", firstPromptAt: at(4) };
    expect(nextFirstPrompt(typed, "fix the login redirect", at(5))).toBeNull();
    expect(nextFirstPrompt(typed, notice, at(1))).toBeNull();
    expect(nextFirstPrompt(typed, "fix the login redirect", at(1))).toEqual({ firstPrompt: "fix the login redirect", firstPromptAt: at(1) });
    expect(nextFirstPrompt({ firstPrompt: "Login work" }, "fix the login redirect", at(1))).toBeNull();
    expect(promptPreview("```\nnpm test\n```")).toBe("``` npm test ```");
  });

  it("does not name the session when it is only a paste, however long its tag is", () => {
    const paste = `<pasted_content file="${"a very long name ".repeat(20)}">TypeError: x is not a function</pasted_content>`;
    const first = nextFirstPrompt({}, paste, at(1))!;
    expect(first.firstPrompt).toMatch(/^<pasted_content file="a very long/);
    expect(sessionTitle(session(first))).toBeUndefined();
    expect(titleFromPrompt(first, "fix the login redirect", at(2))?.title).toBe("fix the login redirect");
  });
});

describe("the title of a session", () => {
  it("comes from the earliest prompt that says something, in any order of arrival", () => {
    const prompts: [string, string][] = [
      ["status?", "2026-12-19T10:01:00.000Z"],
      ["fix the login redirect", "2026-12-19T10:05:00.000Z"],
      ["add a cart page", "2026-12-19T10:03:00.000Z"],
      ["write the release notes", "2026-12-19T10:09:00.000Z"],
    ];
    for (const order of [prompts, [...prompts].reverse()]) {
      let current: Partial<Session> = {};
      for (const [prompt, at] of order) current = { ...current, ...titleFromPrompt(current, prompt, at) };
      expect(current).toEqual({ title: "add a cart page", titleAt: "2026-12-19T10:03:00.000Z" });
    }
  });

  it("goes by the time of a prompt, not by how that time is written", () => {
    const named = { title: "add a cart page", titleAt: "2026-12-19T10:00:00+02:00" };
    expect(titleFromPrompt(named, "fix the login redirect", "2026-12-19T09:00:00Z")).toBeNull();
    expect(titleFromPrompt(named, "fix the login redirect", "2026-12-19T07:00:00Z")?.title).toBe("fix the login redirect");
    expect(titleFromPrompt(named, "fix the login redirect", "yesterday")).toBeNull();
  });

  it("gives way to any prompt with a time when its own time cannot be read, unless it is the agent's own title", () => {
    const valid = "2026-12-19T10:00:00.000Z";
    const prompted = { title: "add a cart page", titleAt: "yesterday", firstPrompt: "add a cart page", firstPromptAt: "yesterday" };
    expect(takeFromPrompt(prompted, "fix the login redirect", "today")).toEqual({});
    expect(takeFromPrompt(prompted, "fix the login redirect", valid)).toEqual({
      title: "fix the login redirect", titleAt: valid, firstPrompt: "fix the login redirect", firstPromptAt: valid,
    });
    expect(takeFromPrompt({ title: "Cart work", firstPrompt: "Cart work" }, "fix the login redirect", valid)).toEqual({});
  });

  it("is not replaced by a later prompt when an older version kept only the first one", () => {
    expect(titleFromPrompt({ firstPrompt: "fix the login redirect" }, "add a cart page", "2026-12-19T10:03:00.000Z")).toBeNull();
    expect(titleFromPrompt({ firstPrompt: "status?" }, "add a cart page", "2026-12-19T10:03:00.000Z")?.title).toBe("add a cart page");
  });

  it("prefers the agent's own title, then the summary, the prompt and the edited files", () => {
    const summary = { title: "Login redirect fixed" } as SessionSummary;
    const all = { title: "Login work", fallbackTitle: "Edited login.ts", firstPrompt: "status?" };
    expect(sessionTitle(session(all), summary)).toBe("Login work");
    expect(sessionTitle(session({ ...all, titleAt: "2026-12-19T10:03:00.000Z" }), summary)).toBe("Login redirect fixed");
    expect(sessionTitle(session({ ...all, titleAt: "2026-12-19T10:03:00.000Z" }))).toBe("Login work");
    expect(sessionTitle(session({ ...all, title: undefined }))).toBe("Edited login.ts");
    expect(sessionTitle(session({ firstPrompt: "fix the login redirect", fallbackTitle: "Edited login.ts" }))).toBe("fix the login redirect");
    expect(sessionTitle(session({ firstPrompt: "status?" }))).toBeUndefined();
    expect(sessionTitle(session({ firstPrompt: 42 as never }))).toBeUndefined();
    expect(sessionTitle(session())).toBeUndefined();
  });

  it("is not taken from a summary that was written before something was forgotten", () => {
    const row = session({ title: "add a cart page", titleAt: "2026-12-19T10:03:00.000Z", forgottenAt: "2026-12-19T12:00:00.000Z" });
    const summary = (createdAt?: string) => ({ title: "Call with Ada", createdAt }) as SessionSummary;
    for (const before of [undefined, "a while ago", "2026-12-19T11:00:00.000Z", row.forgottenAt]) {
      expect(sessionTitle(row, summary(before)), before).toBe("add a cart page");
    }
    expect(sessionTitle(row, summary("2026-12-19T13:30:00.000+01:00"))).toBe("Call with Ada");
    expect(sessionTitle({ ...row, forgottenAt: undefined }, summary())).toBe("Call with Ada");
    expect(sessionTitle({ ...row, titleAt: undefined }, summary())).toBe("add a cart page");
  });
});

const observation = (over: Partial<CompressedObservation>): CompressedObservation =>
  ({ id: "o", sessionId: "s1", timestamp: "2026-12-19T10:00:00.000Z", type: "other", title: "Bash", facts: [], narrative: "", concepts: [], files: [], importance: 5, ...over });
const prompt = (text: string, timestamp: string): CompressedObservation =>
  observation({ id: timestamp, title: "prompt_submit", type: "conversation", narrative: text, timestamp });
const edit = (id: string, file: string): CompressedObservation => observation({ id, type: "file_edit", files: [file] });
const renamed = (name: string, timestamp: string): CompressedObservation => observation({
  id: name, timestamp, title: "session_updated",
  source: { hookType: "session_updated" as never, originalBytes: 1, truncated: false, payload: { title: name } },
});
// What a failed compression left behind up to 0.9.30.
const raw = (hookType: string, data: { prompt?: string; title?: string }, timestamp: string): RawObservation =>
  ({ id: timestamp, sessionId: "s1", timestamp, hookType: hookType as never, userPrompt: data.prompt, raw: data });

async function store(rows: Record<string, (CompressedObservation | RawObservation)[]>, over: Partial<Session> = {}): Promise<StateKV> {
  const kv = mockKV() as unknown as StateKV;
  for (const [id, observations] of Object.entries(rows)) {
    await kv.set(KV.sessions, id, session({ id, observationCount: observations.length, firstPrompt: "<task-notification> <task-id>b9</task-id>", ...over }));
    for (const row of observations) await kv.set(KV.observations(id), row.id, row);
  }
  return kv;
}

// Live capture that keeps at most `cap` observations.
function capture(kv: StateKV, cap?: number) {
  const sdk = mockSdk();
  registerObserveFunction(sdk as never, kv, undefined, cap);
  const send = (hookType: string) => async (text: string, timestamp: string): Promise<string> => {
    const result = await sdk.trigger("mem::observe", { sessionId: "s1", project: "app", cwd: "/src/app", hookType, timestamp, data: { title: text, prompt: text } });
    return (result as { observationId: string }).observationId;
  };
  return { rename: send("session_updated"), ask: send("prompt_submit") };
}

describe("a session that its agent renames", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;
  const read = (kv: StateKV) => kv.get<Session>(KV.sessions, "s1");

  it("keeps the newest name after a full session has dropped the event that gave it", async () => {
    const kv = mockKV() as unknown as StateKV;
    const { rename, ask } = capture(kv, 1);
    for (const [newest, sent] of [["Fix cart tax rounding", at(2)], ["Cart tax", at(5)]] as const) {
      await rename(newest, sent);
      await ask("status?", at(8));
      expect(JSON.stringify(await kv.list(KV.observations("s1")))).not.toContain(newest);
      await rename("Greeting", at(1));
      expect(await read(kv)).toMatchObject({ title: newest, agentTitleAt: sent });
    }
  });

  it.each([
    ["is older", at(2), at(3), "Cart"],
    ["is newer", at(4), at(3), "Greeting"],
    ["has the same time", at(3), at(3), "Greeting"],
    ["is older in another time zone", "2026-12-19T12:02:00+02:00", at(3), "Cart"],
    ["meets a name without a time", at(2), undefined, "Greeting"],
    ["has a time that cannot be read", "yesterday", at(3), "Cart"],
    ["meets a name whose time cannot be read", at(2), "yesterday", "Greeting"],
    ["cannot be compared at all", "today", "yesterday", "Greeting"],
  ])("goes by the time of a name that %s", async (_, sent, agentTitleAt, title) => {
    const kv = await store({ s1: [] }, { title: "Cart", agentTitleAt });
    await capture(kv).rename("Greeting", sent);
    expect(await read(kv)).toMatchObject({ title, agentTitleAt: title === "Cart" ? agentTitleAt : sent });
  });
});

describe("sessions recorded before titles existed", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;
  const read = (kv: StateKV, id = "s1") => kv.get<Session>(KV.sessions, id);

  it("get a name from their prompts, or from the files they edited, once per store", async () => {
    const kv = await store({
      prompts: [prompt("status?", "2026-12-19T10:00:00.000Z"), { ...prompt("fix the login redirect", "2026-12-19T10:02:00.000Z"), confidence: 0.8 }],
      edits: [prompt("status?", "2026-12-19T10:00:00.000Z"), edit("1", "/a/cart.ts"), edit("2", "/a/cart.ts"), edit("3", "/a/total.ts"), edit("4", "/a/tax.ts")],
      nothing: [observation({ id: "1" })],
    });
    expect(await nameOlderSessions(kv)).toBe(2);
    const named = async (id: string) => sessionTitle((await kv.get<Session>(KV.sessions, id))!);
    expect(await named("prompts")).toBe("fix the login redirect");
    expect(await named("edits")).toBe("Edited cart.ts, total.ts and 1 more file");
    expect(await named("nothing")).toBeUndefined();
    await kv.set(KV.sessions, "late", session({ id: "late", observationCount: 1 }));
    await kv.set(KV.observations("late"), "1", prompt("add a cart page", "2026-12-19T10:00:00.000Z"));
    expect(await nameOlderSessions(kv)).toBe(0);
  });

  it("keep the name of their first prompt when a full session has dropped it", async () => {
    const later = prompt("pull the latest main", "2026-12-19T12:00:00.000Z");
    const kv = await store({ dropped: [later], kept: [prompt("add a cart page\n\nLog:\nline one", "2026-12-19T10:00:00.000Z"), later] });
    await kv.update(KV.sessions, "dropped", [{ type: "set", path: "firstPrompt", value: "fix the login redirect" }]);
    await kv.update(KV.sessions, "kept", [{ type: "set", path: "firstPrompt", value: "add a cart page Log: line one" }]);
    await nameOlderSessions(kv);
    expect((await kv.get<Session>(KV.sessions, "dropped"))?.title).toBe("fix the login redirect");
    expect((await kv.get<Session>(KV.sessions, "kept"))?.title).toBe("add a cart page");
  });

  it("are named after the prompt itself when the first prompt was kept with its tags, and keep that text", async () => {
    const sent = "<user_query>\nfix the login redirect\nthen write a test for it\n</user_query>";
    const firstPrompt = "<user_query> fix the login redirect then write a test for it </user_query>";
    for (const row of [prompt(sent, at(1)), raw("prompt_submit", { prompt: sent }, at(1))]) {
      const kv = await store({ s1: [row] }, { firstPrompt });
      await nameOlderSessions(kv);
      expect(await read(kv)).toMatchObject({ title: "fix the login redirect", titleAt: at(1), firstPrompt });
      expect(await read(kv)).not.toHaveProperty("firstPromptAt");
    }
  });

  it("keep the name that the agent gave them, from its last event or else from the start", async () => {
    const asked = prompt("have a look at the thing we discussed", at(1));
    const kv = await store({
      event: [asked, renamed("Cart tax", at(4)), observation({ id: "tool", timestamp: "yesterday" }), renamed("Cart", at(3)), renamed("New session - 2026-12-19T10:00:00.000Z", at(5))],
      raw: [asked, raw("session_updated", { title: "Cart tax" }, at(4))],
    });
    await kv.set(KV.sessions, "start", session({ id: "start", firstPrompt: "Cart tax", summary: "Cart tax" }));
    await kv.set(KV.observations("start"), asked.id, asked);
    expect(await nameOlderSessions(kv)).toBe(3);
    for (const [id, agentTitleAt] of [["event", at(4)], ["raw", at(4)], ["start", undefined]]) {
      expect(await read(kv, id), id).toMatchObject({ title: "Cart tax" });
      expect((await read(kv, id))?.titleAt, id).toBeUndefined();
      expect((await read(kv, id))?.agentTitleAt, id).toBe(agentTitleAt);
    }
  });

  it("list edited files without ids, within the length of a title, and by folder when they share a name", async () => {
    const named = async (...files: string[]): Promise<string | undefined> => {
      const kv = await store({ s1: files.map((file, i) => edit(String(i), file)) });
      await nameSession(kv, "s1");
      return (await read(kv))?.fallbackTitle;
    };
    expect(await named("/tmp/tasks/019a2b3c-4d5e-7f80-9a1b-2c3d4e5f6a7b.output")).toBe("Edited ….output");
    expect(await named(`/src/${"quarterly-report-".repeat(12)}.md`)).toMatch(/^Edited quarterly-report-.{40,61}…$/);
    expect(await named("/src/cart/index.ts", "C:\\shop\\tax\\index.ts")).toBe("Edited cart/index.ts and tax/index.ts");
    expect(await named("/src/cart/index.ts", "/src/total.ts", "/src/tax/index.ts", "src/total.ts")).toBe("Edited cart/index.ts, src/total.ts and 1 more file");
  });

  it("list only files that are text, whatever an import brought", async () => {
    for (const [files, expected] of [[[null, { path: "/a/b.ts" }, 7, "/", "", "/a/cart.ts"], "Edited cart.ts"], ["src/cart.ts", undefined], [{ 0: "/a/cart.ts" }, undefined]] as const) {
      const odd = observation({ id: "odd", type: "file_edit", files: files as never });
      const kv = await store({ s1: [odd, prompt("status?", at(1))] });
      await nameSession(kv, "s1");
      expect((await read(kv))?.fallbackTitle, JSON.stringify(files)).toBe(expected);
    }
  });

  it("get their names although one of them cannot be read", async () => {
    const kv = await store({ newest: [prompt("add a cart page", at(1))], broken: [prompt("pull the latest main", at(1))], oldest: [prompt("fix the login redirect", at(1))] });
    const list = kv.list.bind(kv);
    kv.list = async <T>(scope: string): Promise<T[]> => {
      if (scope === KV.observations("broken")) throw new Error("the response is too large");
      return list<T>(scope);
    };
    expect(await nameOlderSessions(kv)).toBe(2);
    expect((await read(kv, "oldest"))?.title).toBe("fix the login redirect");
    expect((await read(kv, "broken"))?.title).toBeUndefined();
  });

  it("are tried again at the next start when they could not be read, and no others", async () => {
    const kv = await store({ broken: [prompt("pull the latest main", at(1))], fine: [prompt("add a cart page", at(1))] });
    const list = kv.list.bind(kv);
    const reads: string[] = [];
    let isBroken = true;
    kv.list = async <T>(scope: string): Promise<T[]> => {
      reads.push(scope);
      if (isBroken && scope === KV.observations("broken")) throw new Error("the store did not answer");
      return list<T>(scope);
    };
    expect(await nameOlderSessions(kv)).toBe(1);
    await kv.set(KV.sessions, "late", session({ id: "late" }));
    reads.length = 0;
    expect(await nameOlderSessions(kv)).toBe(0);
    isBroken = false;
    expect(await nameOlderSessions(kv)).toBe(1);
    expect((await read(kv, "broken"))?.title).toBe("pull the latest main");
    expect(await nameOlderSessions(kv)).toBe(0);
    expect(reads).toEqual([KV.observations("broken"), KV.observations("broken")]);
  });

  it("take no name from a prompt that is forgotten while they wait for it", async () => {
    const at = "2026-12-19T10:00:00.000Z";
    const kv = await store({ s1: [prompt("call Ada on 555-0100", at)] });
    let naming: ReturnType<typeof nameSession> | undefined;
    await withKeyedLock("obs:s1", async () => {
      naming = nameSession(kv, "s1");
      await kv.delete(KV.observations("s1"), at);
    });
    expect(await naming).toBe(false);
    expect((await kv.get<Session>(KV.sessions, "s1"))?.title).toBeUndefined();
  });
});

describe("a session after one of its observations is forgotten", () => {
  const at = (minute: number): string => `2026-12-19T10:0${minute}:00.000Z`;
  const read = (kv: StateKV) => kv.get<Session>(KV.sessions, "s1");

  function forget(kv: StateKV, observationId: string): Promise<unknown> {
    const sdk = mockSdk();
    registerRememberFunction(sdk as never, kv);
    return sdk.trigger("mem::forget", { sessionId: "s1", observationIds: [observationId] });
  }

  it("shows nothing of the forgotten prompt, and the next one instead", async () => {
    const secret = "call Ada on 555-0100";
    const kv = await store({ s1: [prompt(secret, at(0)), prompt("add a cart page", at(2))] }, { title: secret, titleAt: at(0), firstPrompt: secret, firstPromptAt: at(0) });
    expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2), firstPrompt: "add a cart page", firstPromptAt: at(2) });
    await forget(kv, at(2));
    expect(JSON.stringify(await read(kv))).not.toMatch(/Ada|cart/);
    expect((await read(kv))?.firstPromptAt).toBeUndefined();
    expect(sessionTitle((await read(kv))!)).toBeUndefined();
  });

  it("shows nothing of a prompt whose stored copy ends before the words that named the session", async () => {
    const kv = mockKV() as unknown as StateKV;
    const sdk = mockSdk();
    registerObserveFunction(sdk as never, kv);
    registerRememberFunction(sdk as never, kv);
    const { observationId } = await sdk.trigger("mem::observe", {
      sessionId: "s1", project: "app", cwd: "/src/app", hookType: "prompt_submit", timestamp: at(0),
      data: { prompt: `<pasted_content id="a1">\n${"one more line of the build log\n".repeat(800)}</pasted_content id="a1">\ncall Ada on 555-0100` },
    }) as { observationId: string };
    expect(JSON.stringify(await kv.list(KV.observations("s1")))).not.toContain("Ada");
    expect(await read(kv)).toMatchObject({ title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) });
    expect(await sdk.trigger("mem::forget", { sessionId: "s1", observationIds: [observationId] })).toMatchObject({ success: true, deleted: 1 });
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  const cut = (userPrompt?: string) => observation({
    id: at(0), timestamp: at(0), type: "conversation", title: "prompt_submit",
    source: { hookType: "prompt_submit", originalBytes: 20_000, truncated: true, userPrompt },
  });
  const rewritten = (over: Partial<CompressedObservation> = {}) => observation({
    id: at(0), timestamp: at(0), type: "task", title: "Ask for a call", narrative: "Somebody wants a call.", facts: ["A call is needed"], ...over,
  });

  it.each(["editor note", "pasted trace", "partial request"] as const)("recovers the request with a %s when forgetting the first prompt", async (kind) => {
    const request = "Fix the checkout total";
    const before = {
      "editor note": "<ide_selection>" + "ledger ".repeat(3000) + "</ide_selection>",
      "pasted trace": "<ide_opened_file>The user opened the file cart.ts</ide_opened_file>\n<pasted_content>" +
        "trace ".repeat(510) + "</pasted_content>",
      "partial request": "<ide_selection>" + "x".repeat(14245) + "</ide_selection>",
    }[kind];
    const sent = before + "\n" + request + "\n<pasted_content>" + "log ".repeat(5300) + "</pasted_content>";
    const next = buildSyntheticCompression(raw("prompt_submit", { prompt: sent }, at(2)));
    expect(next.source?.userPrompt?.includes(request)).toBe(kind === "pasted trace");
    if (kind === "partial request") expect(next.source?.userPrompt).toContain("Fix");
    expect(next.source?.searchPrompt?.includes(request)).toBe(kind !== "pasted trace");
    const first = "Check the latest invoices";
    const kv = await store({ s1: [prompt(first, at(0)), next] }, {
      title: first, titleAt: at(0), firstPrompt: first, firstPromptAt: at(0),
    });
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject({ title: request, firstPrompt: request, firstPromptAt: at(2) });
  });

  it("goes by the time of a prompt whose text was not stored", async () => {
    const words = { title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) };
    for (const row of [cut(), rewritten()]) {
      const kv = await store({ s1: [row, prompt("add a cart page", at(2))] }, words);
      await forget(kv, at(2));
      expect(await read(kv)).toMatchObject(words);
      await forget(kv, at(0));
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    }
  });

  it.each([
    ["as it was sent", (sent: string) => prompt(sent, at(0))],
    ["as a raw row", (sent: string) => raw("prompt_submit", { prompt: sent }, at(0))],
    ["cut after a few letters", (sent: string) => cut(sent.slice(0, 16))],
    ["cut inside a long gap", (sent: string) => prompt(`${sent.replace(/\n.*/, " ".repeat(350))}…`, at(0))],
    ["in the words of an LLM", () => rewritten()],
    ["in other words without a fact", () => rewritten({ type: "conversation", facts: [] })],
    ["in other words and as another type, without a fact", () => rewritten({ facts: [], confidence: 0.45 })],
  ])("shows nothing of the first prompt of an older session that was stored %s", async (_, row) => {
    const sent = "[Image #1] call Ada about her salary\nher number is 555-0100";
    const kv = await store({ s1: [row(sent), prompt("add a cart page", at(2))] }, { startedAt: "2026-12-19T09:59:59.000Z", firstPrompt: sent.replace("\n", " ") });
    await nameSession(kv, "s1");
    expect((await read(kv))?.title).toContain("call Ada about her salary");
    expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
    expect(JSON.stringify(await read(kv))).not.toMatch(/Ada|555-/);
    expect(await read(kv)).toMatchObject({ title: "add a cart page", firstPrompt: "add a cart page" });
  });

  it("shows nothing of a first prompt that was redacted only in its observation", async () => {
    const key = "abcdefghij0123456789";
    const asked = `call Ada on 555-0100 with api_key="${key}" and tell her`;
    const long = `call Ada on 555-0100 ${"and go through the cart with her ".repeat(5)} api_key="${key}"`;
    const source = (userPrompt: string) => ({ hookType: "prompt_submit" as const, originalBytes: 100, truncated: false, userPrompt });
    const redacted = (sent: string) => sent.replace(`api_key="${key}"`, "[REDACTED_SECRET]");
    for (const sent of [asked, long, `<task-notification> Ada left api_key="${key}"`]) {
      const plain = { ...prompt(sent, at(0)), source: source(redacted(sent)) };
      for (const row of [plain, rewritten({ source: source(redacted(sent)) })]) {
        for (const isNamed of [true, false]) {
          const kv = await store({ s1: [row, prompt("add a cart page", at(2))] }, { startedAt: "2026-12-19T09:59:59.000Z", firstPrompt: sent.slice(0, 200) });
          if (isNamed) await nameSession(kv, "s1");
          expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
          expect(JSON.stringify(await read(kv)), sent).not.toMatch(/Ada|abcdefghij/);
          expect((await read(kv))?.firstPrompt).toBe("add a cart page");
        }
      }
    }
  });

  it("shows nothing of a first prompt that was kept with other tags than its observation", async () => {
    const note = "<ide_opened_file>The user opened the file /src/cart.ts in the IDE.</ide_opened_file>";
    for (const text of ["call Ada on 555-0100", '<pasted_content id="a1">call Ada on 555-0100</pasted_content id="a1">']) {
      const kv = await store({ s1: [prompt(`[Image #1] ${note}\n${text}`, at(0)), prompt("add a cart page", at(2))] }, { firstPrompt: `${note} ${text}` });
      await forget(kv, at(0));
      expect(JSON.stringify(await read(kv)), text).not.toContain("Ada");
    }
    // What is left of the prompt behind the note can be too short to tell on its own.
    for (const tag of ["ide_selection", "browser_instruction"]) {
      const long = `<${tag}>${"Browser tools are available. ".repeat(4)}</${tag}>`;
      const text = `call Ada on 555-0100 ${"and check the cart ".repeat(8)}`;
      const kv = await store({ s1: [prompt(`[Image #1] ${long}\n${text}`, at(0)), prompt("add a cart page", at(2))] }, { firstPrompt: `${long} ${text}`.slice(0, 200) });
      await forget(kv, at(0));
      expect(JSON.stringify(await read(kv)), tag).not.toContain("Ada");
      // The same note in front does not make another prompt the first one.
      const other = await store({ s1: [prompt(`[Image #1] ${long}\nadd a cart page`, at(2))] }, { firstPrompt: `${long} ${text}`.slice(0, 200) });
      await forget(other, at(2));
      expect((await read(other))?.firstPrompt, tag).toContain("call Ada");
    }
  });

  it("does not mistake the same words at another time or in another event for their source", async () => {
    const text = "call Ada about her salary";
    const earlier = { title: text, titleAt: at(0), firstPrompt: text, firstPromptAt: at(0) };
    for (const row of [prompt(`<browser_instruction>Browser tools</browser_instruction> ${text}`, at(2)), renamed(text, at(0))]) {
      const kv = await store({ s1: [row] }, earlier);
      expect(await forget(kv, row.id)).toMatchObject({ deleted: 1 });
      expect(await read(kv)).toMatchObject(earlier);
    }
    const kv = await store({ s1: [prompt(text, at(2))] }, { ...earlier, titleAt: at(2) });
    await forget(kv, at(2));
    expect(await read(kv)).toMatchObject(earlier);
  });

  it("keeps the name supplied at the start when only the cleaned prompt matches it", async () => {
    const text = "add a cart page";
    const fresh = { title: text, summary: text, firstPrompt: text };
    const later = prompt(`<browser_instruction>Browser tools</browser_instruction> ${text}`, at(2));
    const started = await store({ s1: [later] }, fresh);
    expect(await forget(started, at(2))).toMatchObject({ deleted: 1 });
    expect(await read(started)).toMatchObject(fresh);

    const label = "<pasted_content>call Ada about her salary</pasted_content>";
    const start = { title: label, summary: label };
    const kv = await store({ s1: [prompt(`[Image #1] ${label}`, at(2))] }, { ...start, firstPrompt: label, firstPromptAt: at(2) });
    expect(await forget(kv, at(2))).toMatchObject({ deleted: 1 });
    expect(await read(kv)).toMatchObject(start);
    expect((await read(kv))?.firstPrompt).toBeUndefined();
  });

  it("requires more than a shortened quotation to identify a forgotten prompt", async () => {
    const sent = "<ide_selection>const total = 42; Explain this tag in my prompt. " + "More context. ".repeat(20);
    const firstPrompt = takeFromPrompt({}, sent, at(0)).firstPrompt!;
    expect(firstPrompt.length).toBeLessThan(200);
    expect(nextFirstPrompt({ firstPrompt }, "Check the total", at(2))).toBeNull();
    expect(isTypedPromptOf([prompt(sent, at(0))], firstPrompt)).toBe(true);
    const other = await store({ s1: [prompt(sent.replace("42", "43"), at(2))] }, { firstPrompt });
    await forget(other, at(2));
    expect((await read(other))?.firstPrompt).toBe(firstPrompt);
    const sameStart = sent.slice(0, 199) + "Z rather than the original ending";
    expect(takeFromPrompt({}, sameStart, at(2)).firstPrompt).toBe(firstPrompt);
    const later = await store({ s1: [prompt(sameStart, at(2))] }, { firstPrompt });
    await forget(later, at(2));
    expect((await read(later))?.firstPrompt).toBe(firstPrompt);
    const exact = await store({ s1: [prompt(firstPrompt, at(0))] }, { firstPrompt });
    await forget(exact, at(0));
    expect((await read(exact))?.firstPrompt).toBeUndefined();
    const own = await store({ s1: [prompt(sent, at(0))] }, { firstPrompt, firstPromptAt: at(0) });
    await forget(own, at(0));
    expect((await read(own))?.firstPrompt).toBeUndefined();
  });

  it("does not identify an untimed first prompt by a shared editor note alone", async () => {
    for (const size of [4, 10]) {
      const note = `<browser_instruction>${"Browser tools are available. ".repeat(size)}</browser_instruction>`;
      const firstPrompt = `${note} call Ada about salary`.slice(0, 200);
      const kv = await store({ s1: [prompt(`${note}\nadd a cart page`, at(2))] }, { firstPrompt });
      expect(await forget(kv, at(2))).toMatchObject({ deleted: 1 });
      expect((await read(kv))?.firstPrompt).toBe(firstPrompt);
    }
    const shared = `<ide_selection>${"x".repeat(130)}</ide_selection>`;
    const preview = `[Image #1] ${shared} call Ada about her salary and her hours`.slice(0, 200);
    const later = await store({ s1: [prompt(`${shared} call Ada about her salary and her phone`, at(2))] }, { firstPrompt: preview });
    await forget(later, at(2));
    expect((await read(later))?.firstPrompt).toBe(preview);
    const note = `<ide_selection>${"x".repeat(150)}</ide_selection>`;
    for (const body of ["call Ada about her salary", "<pasted_content>call Ada</pasted_content>"]) {
      const firstPrompt = `[Image #1] ${note} ${body}`.slice(0, 200);
      const row = prompt(`${note} call Ada about a cart page`, at(2));
      const kv = await store({ s1: [row] }, { firstPrompt });
      await forget(kv, row.id);
      expect((await read(kv))?.firstPrompt).toBe(firstPrompt);
    }
  });

  it("recognizes first prompts stored before embedded editor notes were preserved", async () => {
    const note = "<ide_selection>The user selected text</ide_selection>";
    const firstPrompt = "call Ada about salary";
    for (const sent of [`${note} [Image #1] ${note} ${firstPrompt}`, `call Ada ${note} about salary`]) {
      const kv = await store({ s1: [prompt(sent, at(0))] }, { firstPrompt });
      expect(await forget(kv, at(0))).toMatchObject({ deleted: 1 });
      expect((await read(kv))?.firstPrompt).toBeUndefined();
    }
    const long = `<ide_selection>${"x".repeat(155)}</ide_selection>`;
    const sent = `[Image #1] ${long} <pasted_content>Ada earns 5</pasted_content> call Ada`;
    const stored = `${long} Ada earns 5 call Ada`.slice(0, 200);
    const kv = await store({ s1: [prompt(sent, at(0))] }, { firstPrompt: stored });
    await forget(kv, at(0));
    expect((await read(kv))?.firstPrompt).toBeUndefined();
  });

  it.each(["[Image #1]", "[File #2]", "[Pasted text #3]", "[Image #1] [File #2]", "<user_query>"])("forgets a clipped first prompt when only the preview has %s", async (mark) => {
    const text = "Call Ada about her salary. " + "Check the payroll report. ".repeat(10);
    const firstPrompt = `${mark} ${text}`.slice(0, 200);
    const kv = await store({ s1: [prompt(text, at(0))] }, { firstPrompt });
    await nameSession(kv, "s1");
    expect(await forget(kv, at(0))).toMatchObject({ deleted: 1 });
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it.each(["staging", "production", "1234", "api_key", "keyring"])("does not match the ordinary token %s to a masked credential", async (word) => {
    const firstPrompt = `Use ${word} for the checkout integration`;
    const kv = await store({ s1: [prompt("Use [REDACTED_SECRET] for the checkout integration", at(0))] }, { firstPrompt });
    await forget(kv, at(0));
    expect((await read(kv))?.firstPrompt).toBe(firstPrompt);
  });

  it("recognizes a legacy attachment marker kept only in the first prompt", async () => {
    const text = "call Ada about salary";
    const kv = await store({ s1: [prompt(text, at(0))] }, { firstPrompt: `[Image #1] ${text}` });
    expect(await forget(kv, at(0))).toMatchObject({ deleted: 1 });
    expect((await read(kv))?.firstPrompt).toBeUndefined();
  });

  it("matches the visible request around a redacted credential even when the excerpt cuts through it", async () => {
    const note = `<ide_selection>${"The user selected text. ".repeat(5)}</ide_selection>`;
    const key = "abcdefghij0123456789".repeat(4);
    const prefix = `${note} call Ada about salary with `;
    for (const value of [key, `"${key}"`, "short"]) {
      const firstPrompt = `${prefix}api_key=${value} today`.slice(0, 200);
      const sent = `[Image #1] ${prefix}[REDACTED_SECRET] today`;
      const kv = await store({ s1: [prompt(sent, at(0))] }, { firstPrompt });
      expect(await forget(kv, at(0))).toMatchObject({ deleted: 1 });
      expect((await read(kv))?.firstPrompt, value).toBeUndefined();
    }
    for (const start of ["call Ada " + "x".repeat(171), "call Ada " + "x".repeat(175), "call Ada " + "x".repeat(185), "call Ada " + "x".repeat(186)]) {
      for (const token of ["sk-" + "a".repeat(40), "ghp_" + "a".repeat(36), "AKIA" + "A".repeat(16), "AIza" + "b".repeat(35), `api_key=${key}`]) {
        const firstPrompt = `${start} ${token} today`.slice(0, 200);
        const kv = await store({ s1: [prompt(`${start} [REDACTED_SECRET] today`, at(0))] }, { firstPrompt });
        await forget(kv, at(0));
        expect((await read(kv))?.firstPrompt, firstPrompt).toBeUndefined();
      }
    }
    const firstPrompt = `${prefix}api_key=short tomorrow`;
    const other = await store({ s1: [prompt(`${prefix}[REDACTED_SECRET] today`, at(0))] }, { firstPrompt });
    await forget(other, at(0));
    expect((await read(other))?.firstPrompt).toBe(firstPrompt);
  });

  it("loses a title that an earlier version made from the forgotten first prompt in another way", async () => {
    const startedAt = "2026-12-19T09:59:59.000Z";
    const kv = await store({ s1: [prompt("call Ada on 555-0100 about order 123456789012345678\nand tell her", at(0)), prompt("add a cart page", at(2))] },
      { startedAt, title: "call Ada on 555-0100 about order 123456789012345678", titleAt: startedAt, firstPrompt: "call Ada on 555-0100 about order 123456789012345678 and tell her" });
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject({ title: "add a cart page", firstPrompt: "add a cart page" });
    const own = { startedAt: undefined, title: "Cart tax", firstPrompt: "call Ada on 555-0100" };
    const named = await store({ s1: [prompt("call Ada on 555-0100", at(0))] }, own);
    await forget(named, at(0));
    expect(await read(named)).toMatchObject({ title: "Cart tax" });
    expect((await read(named))?.firstPrompt).toBeUndefined();
  });

  it("keeps the text of an older session that cannot have come from the forgotten observation", async () => {
    const words = { title: "fix the login redirect", titleAt: "2026-12-19T09:00:00.000Z", firstPrompt: "fix the login redirect" };
    const tool = rewritten({ origin: { channel: "tool", capturedAt: at(0) } });
    for (const row of [tool, prompt("pull the latest main", at(0)), observation({ id: at(0) })]) {
      const kv = await store({ s1: [row] }, words);
      await forget(kv, at(0));
      expect(await read(kv)).toMatchObject(words);
    }
  });

  it("lists only the edited files that are left, also when an LLM rewrote the edit after it named the session", async () => {
    for (const row of [edit("1", "/a/salaries.ts"), rewritten({ id: "1", files: ["/a/salaries.ts"] }), rewritten({ id: "1", type: "file_edit" }), rewritten({ id: "1", facts: [], confidence: 0.6 })]) {
      const kv = await store({ s1: [row, edit("2", "/a/cart.ts")] }, { fallbackTitle: "Edited salaries.ts and cart.ts" });
      await forget(kv, "1");
      expect((await read(kv))?.fallbackTitle).toBe("Edited cart.ts");
      await forget(kv, "2");
      expect((await read(kv))?.fallbackTitle).toBeUndefined();
    }
  });

  it("loses a forgotten text even when the rest of it cannot be read or its row has no id", async () => {
    const secret = "call Ada on 555-0100";
    const words = { title: secret, titleAt: at(0), firstPrompt: secret, firstPromptAt: at(0) };
    const large = await store({ s1: [prompt(secret, at(0)), prompt("add a cart page", at(2))] }, words);
    const list = large.list;
    large.list = async (scope) => {
      if (scope === KV.observations("s1")) throw new Error("the response is too large");
      return list(scope);
    };
    const odd = await store({ s1: [prompt(secret, at(0)), raw("prompt_submit", { prompt: [{ type: "text", text: "status?" }] as never }, at(1))] }, words);
    const unnamed = await store({ s1: [prompt(secret, at(0))] }, { ...words, id: undefined });
    const strange = await store({ s1: [prompt(secret, at(0))] }, { ...words, firstPrompt: { text: "from another tool" } as never, firstPromptAt: undefined });
    for (const kv of [large, odd, unnamed, strange]) {
      expect(await forget(kv, at(0))).toMatchObject({ deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    }
  });

  it("does not take a forgotten title back from the first prompt", async () => {
    const kv = await store({ s1: [prompt("call Ada on 555-0100. Her key is [REDACTED_SECRET]", at(0)), prompt("add a cart page", at(2))] }, { firstPrompt: "call Ada on 555-0100. Her key is 1234" });
    await nameSession(kv, "s1");
    expect((await read(kv))?.title).toBe("call Ada on 555-0100");
    await forget(kv, at(0));
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it("takes the time of its first prompt along when that names it again", async () => {
    const kv = await store({ s1: [renamed("Cart tax", at(3)), cut("<pasted_content>one more line")] }, { startedAt: "2026-12-19T09:59:59.000Z", title: "Cart tax", firstPrompt: "add a cart page", firstPromptAt: at(0) });
    await forget(kv, "Cart tax");
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(0), firstPrompt: "add a cart page", firstPromptAt: at(0) });
  });

  describe("when the delete reports an error", () => {
    const words = { title: "call Ada on 555-0100", titleAt: at(0), firstPrompt: "call Ada on 555-0100", firstPromptAt: at(0) };

    async function failing(fail: (kv: StateKV, remove: () => Promise<void>) => Promise<void>, over: Partial<Session> = words) {
      const row = over.agentTitleAt ? { ...renamed("call Ada on 555-0100", at(0)), id: at(0) } : prompt("call Ada on 555-0100", at(0));
      const kv = await store({ s1: [row, prompt("add a cart page", at(2))] }, over);
      const remove = kv.delete.bind(kv);
      kv.delete = async (scope: string, key: string) => {
        if (scope !== KV.observations("s1")) return remove(scope, key);
        await fail(kv, () => remove(scope, key));
        throw new Error("the store did not answer");
      };
      const result = await forget(kv, at(0));
      kv.delete = remove;
      return { kv, result };
    }

    it.each([
      ["a prompt", words],
      ["the agent", { title: "call Ada on 555-0100", agentTitleAt: at(0) }],
    ])("keeps its text while the observation is still there, and loses it with the next try, when %s gave it", async (_, over) => {
      const { kv, result } = await failing(async () => {}, over);
      expect(result).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(await read(kv)).toMatchObject(over);
      expect((await read(kv))?.forgottenAt).toBeUndefined();
      expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
      expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
      expect((await read(kv))?.agentTitleAt).toBeUndefined();
    });

    it("keeps its text when only the reply to the change of the session got lost", async () => {
      const kv = await store({ s1: [prompt("call Ada on 555-0100", at(0)), prompt("add a cart page", at(2))] }, words);
      const update = kv.update.bind(kv);
      let isLost = true;
      kv.update = async <T>(scope: string, key: string, ops: Parameters<typeof update>[2]): Promise<T> => {
        const result = await update<T>(scope, key, ops);
        if (isLost && scope === KV.sessions) {
          isLost = false;
          throw new Error("the store did not answer");
        }
        return result;
      };
      expect(await forget(kv, at(0))).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(await kv.get(KV.observations("s1"), at(0))).not.toBeNull();
      expect(await read(kv)).toMatchObject(words);
      expect((await read(kv))?.forgottenAt).toBeUndefined();
      expect(await forget(kv, at(0))).toMatchObject({ success: true, deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });

    it("does not bring the text back when the observation is gone", async () => {
      const { kv, result } = await failing((_, remove) => remove());
      expect(result).toMatchObject({ success: true, deleted: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });

    it("does not bring the text back when nobody can tell", async () => {
      const { kv, result } = await failing(async (broken) => {
        const get = broken.get.bind(broken);
        broken.get = (async (scope: string, key: string) => {
          if (scope === KV.observations("s1")) throw new Error("the store did not answer");
          return get(scope, key);
        }) as typeof broken.get;
      });
      expect(result).toMatchObject({ success: false, deleted: 0, failed: 1 });
      expect(JSON.stringify(await read(kv))).not.toContain("Ada");
    });
  });

  it("loses a name the agent gave it in the forgotten event, but none that came from elsewhere", async () => {
    const agent = await store({ s1: [renamed("Call Ada", at(4)), renamed("Cart tax", at(3)), renamed("Cart", at(1)), prompt("add a cart page", at(2))] }, { title: "Call Ada", agentTitleAt: at(4) });
    await forget(agent, "Call Ada");
    expect(await read(agent)).toMatchObject({ title: "Cart tax", agentTitleAt: at(3) });
    expect((await read(agent))?.titleAt).toBeUndefined();
    await forget(agent, "Cart tax");
    await forget(agent, "Cart");
    expect(await read(agent)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
    expect((await read(agent))?.agentTitleAt).toBeUndefined();

    const dropped = { title: "fix the login redirect", titleAt: at(0), firstPrompt: "fix the login redirect" };
    const kept = await store({ s1: [observation({ id: "tool" }), prompt("pull the latest main", at(5))] }, dropped);
    await forget(kept, "tool");
    await forget(kept, at(5));
    expect(await read(kept)).toMatchObject(dropped);
  });

  it("keeps the agent's newest name when an older one arrives late, until that event is forgotten", async () => {
    const kv = mockKV() as unknown as StateKV;
    const { rename } = capture(kv);
    await kv.set(KV.observations("s1"), at(9), prompt("status?", at(9)));
    await rename("Cart", at(1));
    const newest = await rename("Fix cart tax rounding", at(4));
    await rename("Greeting", at(3));
    expect((await read(kv))?.title).toBe("Fix cart tax rounding");
    await forget(kv, newest);
    expect((await read(kv))?.title).toBe("Greeting");
    await rename("Cart tax", at(5));
    expect((await read(kv))?.title).toBe("Cart tax");
  });

  async function restart(kv: StateKV, title: string, timestamp?: string) {
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, kv);
    sdk.fns.set("mem::context", async () => ({ context: "" }));
    const result = await sdk.trigger("api::session::start", {
      body: { sessionId: "s1", project: "app", cwd: "/src/app", title, timestamp },
    }) as { body: { session: Session } };
    expect(result.body.session).not.toHaveProperty("startTitle");
    expect(result.body.session).not.toHaveProperty("titleFromStart");
    return sdk;
  }

  it("recovers a real prompt hidden by untimed legacy copies on a named resume", async () => {
    const text = "Check the parser";
    const kv = await store({ s1: [prompt(text, at(1))] }, { title: text, firstPrompt: text, summary: text });
    const sdk = await restart(kv, "Handle escaped quotes");
    await capture(kv).ask("Review the docs", at(2));
    expect(await read(kv)).toMatchObject({ title: "Handle escaped quotes", firstPrompt: text, firstPromptAt: at(1) });
    expect((await read(kv))?.summary).toBeUndefined();
    const { body } = await sdk.trigger("api::sessions", { headers: {}, query_params: { q: text } }) as { body: { sessions: Session[] } };
    expect(body.sessions.map(s => s.id)).toEqual(["s1"]);
    await forget(kv, at(1));
    expect((await read(kv))?.firstPrompt).toBe("Review the docs");
  });

  it.each([false, true])("recovers a start stored by the marker-only format (resumed: %s)", async resumed => {
    const kv = await store({ s1: [] }, { title: "Stored name", titleFromStart: true, startedAt: at(1) });
    if (resumed) await restart(kv, "");
    const id = await capture(kv).rename("Next name", at(2));
    expect((await read(kv))?.title).toBe("Next name");
    await forget(kv, id);
    expect((await read(kv))?.title).toBe("Stored name");
  });

  it.each([-30, 30])("orders titles on the client clock through rename and forget (skew: %ss)", async skew => {
    const kv = await store({ s1: [] });
    const origin = Date.now() + skew * 1000;
    const client = (seconds: number) => new Date(origin + seconds * 1000).toISOString();
    await restart(kv, "Starting title", client(0));
    expect((await read(kv))?.startedAt).not.toBe(client(0));
    await restart(kv, "");
    const events = capture(kv);
    await events.rename("Older name", client(-5));
    expect((await read(kv))?.title).toBe("Starting title");
    const first = await events.rename("First update", client(5));
    expect((await read(kv))?.title).toBe("First update");
    const second = await events.rename("Second update", client(10));
    await events.rename("Delayed stale name", client(-2));
    expect((await read(kv))?.title).toBe("Second update");
    await forget(kv, second);
    expect((await read(kv))?.title).toBe("First update");
    await forget(kv, first);
    expect((await read(kv))?.title).toBe("Starting title");
  });

  it.each([undefined, "not a time"])("accepts a lagging client's renames without a valid start time (%s)", async timestamp => {
    const kv = await store({ s1: [] });
    await restart(kv, "Starting title", timestamp);
    const started = Date.parse((await read(kv))!.startedAt);
    const events = capture(kv);
    const first = await events.rename("First update", new Date(started - 5000).toISOString());
    expect((await read(kv))?.title).toBe("First update");
    const second = await events.rename("Second update", new Date(started - 3000).toISOString());
    expect((await read(kv))?.title).toBe("Second update");
    await forget(kv, second);
    expect((await read(kv))?.title).toBe("First update");
    await forget(kv, first);
    expect((await read(kv))?.title).toBe("Starting title");
  });

  it("keeps an untimed resume between older and later renames when rebuilding", async () => {
    const kv = await store({ s1: [] });
    const events = capture(kv);
    await events.rename("Old title", at(1));
    await restart(kv, "Resumed");
    expect((await read(kv))?.title).toBe("Resumed");
    await restart(kv, "");
    const latest = await events.rename("Later title", at(2));
    expect((await read(kv))?.title).toBe("Later title");
    await forget(kv, latest);
    expect((await read(kv))?.title).toBe("Resumed");
  });

  it.each([-10, 0, 10])("orders a start arriving after a rename the same way on rebuild (offset: %ss)", async offset => {
    const kv = await store({ s1: [] });
    const now = Date.now();
    const client = (seconds: number) => new Date(now + seconds * 1000).toISOString();
    const events = capture(kv);
    const first = await events.rename("Renamed", client(0));
    await restart(kv, "Starting title", client(offset));
    const expected = offset > 0 ? "Starting title" : "Renamed";
    const check = async () => {
      const session = await read(kv);
      expect(session?.startTitle?.text).toBe("Starting title");
      expect(session?.title).toBe(expected);
      expect(session?.agentTitleAt).toBe(offset > 0 ? undefined : client(0));
      expect(session?.titleFromStart).toBe(offset > 0 ? true : undefined);
    };
    await check();
    const last = await events.rename("Another name", client(20));
    await forget(kv, last);
    await check();
    await forget(kv, first);
    expect((await read(kv))?.title).toBe("Starting title");
  });

  it("keeps the newest start when an older start arrives after a rename", async () => {
    const kv = await store({ s1: [] });
    const origin = Date.now();
    const client = (seconds: number) => new Date(origin + seconds * 1000).toISOString();
    const events = capture(kv);
    await events.rename("Renamed", client(2));
    await restart(kv, "Latest start", client(3));
    await restart(kv, "Delayed start", client(1));
    const latest = { title: "Latest start", titleFromStart: true, startTitle: { text: "Latest start", at: client(3) } };
    expect(await read(kv)).toMatchObject(latest);
    const rename = await events.rename("Newer name", client(5));
    await restart(kv, "Delayed again", client(2));
    expect(await read(kv)).toMatchObject({ title: "Newer name", startTitle: latest.startTitle });
    await forget(kv, rename);
    expect(await read(kv)).toMatchObject(latest);
  });

  it("restores the same untimed title regardless of when earlier renames arrive", async () => {
    const origin = Date.now();
    const client = (seconds: number) => new Date(origin + seconds * 1000).toISOString();
    async function rebuild(delayed: boolean) {
      const kv = await store({ s1: [] });
      const events = capture(kv);
      if (delayed) await restart(kv, "Timed start", client(2));
      await events.rename("Missing time", "invalid");
      await events.rename("Old name", client(1));
      await events.rename("Even older name", client(0));
      if (!delayed) await restart(kv, "Timed start", client(2));
      expect((await read(kv))?.title).toBe("Timed start");
      await restart(kv, "Untimed start");
      const renamed = await events.rename("New name", client(3));
      expect((await read(kv))?.title).toBe("New name");
      await forget(kv, renamed);
      const restored = (await read(kv))?.title;
      await events.rename("Later rename", client(1.5));
      expect((await read(kv))?.title).toBe("Later rename");
      return restored;
    }
    const inOrder = await rebuild(false);
    expect(inOrder).toBe("Untimed start");
    expect(await rebuild(true)).toBe(inOrder);
  });

  it("orders late renames against the named start even across an untitled resume", async () => {
    const kv = await store({ s1: [] });
    const started = Date.now();
    await restart(kv, "Release checklist", new Date(started).toISOString());
    await restart(kv, "");
    await capture(kv).rename("Stale name", new Date(started - 1000).toISOString());
    expect((await read(kv))?.title).toBe("Release checklist");
    const newer = await capture(kv).rename("Current name", new Date(started + 1000).toISOString());
    expect((await read(kv))?.title).toBe("Current name");
    await forget(kv, newer);
    expect((await read(kv))?.title).toBe("Release checklist");
  });

  it.each([false, true])("forgets the full start label across whitespace differences (renamed: %s)", async hidden => {
    const kv = await store({ s1: [] });
    await restart(kv, "Check the parser");
    const start = Date.parse((await read(kv))!.startedAt);
    const original = await capture(kv).ask("Check  the\nparser", new Date(start + 1000).toISOString());
    const rename = hidden ? await capture(kv).rename("New name", new Date(start + 2000).toISOString()) : undefined;
    await forget(kv, original);
    const saved = await read(kv);
    expect(saved?.title).toBe(hidden ? "New name" : undefined);
    expect(saved?.startTitle).toBeUndefined();
    if (rename) await forget(kv, rename);
    expect(JSON.stringify(await read(kv))).not.toContain("parser");
  });

  it.each([false, true])("forgets a complete legacy prompt ending in a literal ellipsis (renamed: %s)", async hidden => {
    const name = "Check the parser…";
    const kv = await store({ s1: [prompt(name, at(1))] });
    await restart(kv, name, at(0));
    const rename = hidden ? await capture(kv).rename("New name", at(2)) : undefined;
    await forget(kv, at(1));
    const saved = await read(kv);
    expect(saved?.title).toBe(hidden ? "New name" : undefined);
    expect(saved?.startTitle).toBeUndefined();
    if (rename) await forget(kv, rename);
    expect((await read(kv))?.title).toBeUndefined();
  });

  it.each([" more", "😀more"])("keeps a start label matched only by a clipped legacy prompt (%s)", async tail => {
    const clipped = syntheticNarrative("Check the parser".padEnd(398) + tail);
    const name = givenTitle(clipped)!;
    const kv = await store({ s1: [prompt(clipped, at(1))] });
    await restart(kv, name);
    await forget(kv, at(1));
    expect(await read(kv)).toMatchObject({ title: name, startTitle: { text: name } });
  });

  it("respects explicit truncation even on a short prompt ending in an ellipsis", async () => {
    const name = "Check the parser…";
    const kv = await store({ s1: [cut(name)] });
    await restart(kv, name);
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject({ title: name, startTitle: { text: name } });
  });

  it("keeps an independent start label when only a truncated prompt prefix matches", async () => {
    const name = "Check the parser ".repeat(12).slice(0, 200);
    const kv = await store({ s1: [prompt(name + " and fix the renderer", at(1))] });
    await restart(kv, name);
    await forget(kv, at(1));
    expect((await read(kv))?.title).toBe(name);
    expect((await read(kv))?.startTitle?.text).toBe(name);
  });

  it("never restores a forgotten prompt from the start title hidden behind a rename", async () => {
    const kv = await store({ s1: [] });
    const name = "Check the parser";
    await restart(kv, name);
    const started = Date.parse((await read(kv))!.startedAt);
    const original = await capture(kv).ask(name, new Date(started + 1000).toISOString());
    const renamed = await capture(kv).rename("Current name", new Date(started + 2000).toISOString());
    await forget(kv, original);
    expect((await read(kv))?.title).toBe("Current name");
    expect(JSON.stringify(await read(kv))).not.toContain(name);
    await forget(kv, renamed);
    expect(JSON.stringify(await read(kv))).not.toContain(name);
  });

  it("drops old start copies from search and cannot restore them by forgetting the new prompt", async () => {
    const old = "Parser work";
    const name = "Handle escaped quotes";
    const kv = await store({ s1: [] }, { title: old, firstPrompt: old, summary: old });
    const sdk = await restart(kv, name);
    const { body } = await sdk.trigger("api::sessions", { headers: {}, query_params: { q: old } }) as { body: { sessions: Session[] } };
    expect(body.sessions).toEqual([]);
    const id = await capture(kv).ask(name, at(3));
    expect(await read(kv)).toMatchObject({ firstPrompt: name, firstPromptAt: at(3) });
    await forget(kv, id);
    const stored = await read(kv);
    expect(stored?.title).toBeUndefined();
    expect(stored?.titleFromStart).toBeUndefined();
    expect(stored?.summary).toBeUndefined();
    expect(stored?.firstPrompt).toBeUndefined();
  });

  it("keeps a real timestamped prompt and summary even when both match the old title", async () => {
    const text = "Check the parser";
    const fields = { firstPrompt: text, firstPromptAt: at(1), summary: text };
    const kv = await store({ s1: [prompt(text, at(1))] }, { title: text, ...fields });
    await restart(kv, "New parser work");
    expect(await read(kv)).toMatchObject({ title: "New parser work", ...fields });
  });

  it("keeps an independent start title when an older identical rename is forgotten", async () => {
    const name = "Release checklist";
    const kv = await store({ s1: [prompt("Check the parser", at(1)), renamed(name, at(2))] },
      { title: name, agentTitleAt: at(2), firstPrompt: "Check the parser", firstPromptAt: at(1) });
    await restart(kv, name);
    await restart(kv, "New session - 2026-12-19T10:00:00.000Z");
    await forget(kv, name);
    expect((await read(kv))?.title).toBe(name);
    const started = Date.parse((await read(kv))!.startedAt);
    const newer = await capture(kv).rename("Other name", new Date(started + 1000).toISOString());
    expect((await read(kv))?.title).toBe("Other name");
    expect((await read(kv))?.titleFromStart).toBeUndefined();
    await forget(kv, newer);
    expect((await read(kv))?.title).toBe(name);
  });

  it("loses a name whose event no longer holds it", async () => {
    const event = observation({ id: "event", title: "session_updated", narrative: '{"title":"Call Ada"}' });
    const kv = await store({ s1: [event, prompt("add a cart page", at(2))] }, { title: "Call Ada" });
    await forget(kv, "event");
    expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
  });

  it("goes by the time of an event that no longer holds its name", async () => {
    const named = { title: "Call Ada", agentTitleAt: at(3) };
    const agent = { channel: "agent" as const, capturedAt: at(0) };
    for (const over of [{ title: "session_updated" }, { facts: ["The session was renamed"], origin: agent }]) {
      const event = (minute: number) => observation({ ...over, id: at(minute), timestamp: at(minute) });
      const kv = await store({ s1: [event(1), event(3), prompt("add a cart page", at(2))] }, named);
      await forget(kv, at(1));
      expect(await read(kv)).toMatchObject(named);
      await forget(kv, at(3));
      expect(await read(kv)).toMatchObject({ title: "add a cart page", titleAt: at(2) });
      expect((await read(kv))?.agentTitleAt).toBeUndefined();
    }
  });

  it.each([
    { title: "call Ada about her salary", summary: "call Ada about her salary", firstPrompt: "call Ada about her salary" },
    { title: "call Ada about her salary", firstPrompt: "call Ada about her salary", firstPromptAt: at(2) },
    { title: "call Ada about her salary", summary: "Planned the next meeting." },
  ])("keeps a start title unless the forgotten prompt says the same (summary: $summary)", async (start) => {
    const kv = await store({ s1: [cut("<pasted_content>one more line"), prompt("pull the latest main", at(1)), prompt("call Ada about her salary", at(2))] }, start);
    await forget(kv, at(0));
    expect(await read(kv)).toMatchObject(start);
    await forget(kv, at(1));
    expect(await read(kv)).toMatchObject(start);
    await forget(kv, at(2));
    expect(JSON.stringify(await read(kv))).not.toContain("Ada");
  });

  it("is not listed or found under a summary from before, until a newer one is written", async () => {
    const kv = await store({ s1: [observation({ id: "tool" }), prompt("add a cart page", at(2))] }, { title: "add a cart page", titleAt: at(2) });
    const sdk = mockSdk();
    registerApiTriggers(sdk as never, kv);
    const titles = async (q?: string) => {
      const { body } = await sdk.trigger("api::sessions", { headers: {}, query_params: q ? { q } : {} }) as { body: { sessions: Session[] } };
      return body.sessions.map((row) => row.title);
    };
    const summarize = (title: string) => kv.set(KV.summaries, "s1", { sessionId: "s1", title, createdAt: new Date().toISOString() });
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-19T11:00:00.000Z") });
    try {
      await summarize("Call with Ada");
      expect(await titles("with ada")).toEqual(["Call with Ada"]);
      vi.setSystemTime(new Date("2026-12-19T11:05:00.000Z"));
      await forget(kv, "tool");
      expect((await read(kv))?.forgottenAt).toBe("2026-12-19T11:05:00.000Z");
      expect(await titles()).toEqual(["add a cart page"]);
      expect(await titles("with ada")).toEqual([]);
      vi.setSystemTime(new Date("2026-12-19T11:10:00.000Z"));
      await summarize("Cart page added");
      expect(await titles("page added")).toEqual(["Cart page added"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not come back when it stops while somebody forgets all of it, or later", async () => {
    const sdk = mockSdk({ looseTrigger: true });
    const kv = await store({ s1: [prompt("fix the login redirect", at(0))] });
    // Slow enough that one could write what it read before the other deleted it.
    const list = kv.list.bind(kv);
    kv.list = async <T>(scope: string): Promise<T[]> => {
      const rows = await list<T>(scope);
      await new Promise((resolve) => setTimeout(resolve, 5));
      return rows;
    };
    registerRememberFunction(sdk as never, kv);
    registerEventTriggers(sdk as never, kv);
    const forgetAll = () => sdk.trigger("mem::forget", { sessionId: "s1" });
    const stop = () => sdk.trigger("event::session::stopped", { sessionId: "s1" });
    await Promise.all([stop(), forgetAll(), stop()]);
    await kv.set(KV.observations("s1"), at(1), prompt("add a cart page", at(1)));
    await stop();
    expect(await forget(kv, at(1))).toMatchObject({ success: true, deleted: 1 });
    expect(await read(kv)).toBeNull();
  });
});
