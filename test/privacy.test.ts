import { describe, it, expect } from "vitest";
import { scrubHookPrompt, scrubImportText, scrubRecord, stripPrivateData } from "../src/functions/privacy.js";

describe("stripPrivateData", () => {
  it("strips private tags", () => {
    expect(stripPrivateData("hello <private>secret</private> world")).toBe(
      "hello [REDACTED] world",
    );
  });

  it("strips an unclosed private tag through the end of the text", () => {
    expect(stripPrivateData("keep <private>secret to the end")).toBe("keep [REDACTED]");
  });

  it("strips a nested private block as one block", () => {
    expect(stripPrivateData("a <private>outer <private>inner</private> outer-secret</private> b")).toBe("a [REDACTED] b");
    expect(stripPrivateData("a </private> b <private>x</private> c")).toBe("a </private> b [REDACTED] c");
  });

  it("strips a private tag that carries attributes", () => {
    expect(stripPrivateData('a <private reason="x">secret</private> b')).toBe("a [REDACTED] b");
    expect(stripPrivateData("a <privateKey>value</privateKey> b")).toBe("a <privateKey>value</privateKey> b");
    expect(stripPrivateData("a <private-notes>value</private-notes> b")).toBe("a <private-notes>value</private-notes> b");
  });

  it.each([
    'a <private note="a>b</private>SECRET-TAIL">x</private> z',
    "a <private note='a>b</private>SECRET'>x</private> z",
    'a <private note="a\'>b</private>SECRET" more=\'x">y</private>\'>x</private> z',
    'a <private>outer <PRIVATE note="x></private>">inner</private> tail</private> z',
  ])("ignores tag delimiters in quoted private attributes (%#)", input => {
    expect(stripPrivateData(input)).toBe("a [REDACTED] z");
    expect(scrubHookPrompt(input).prompt).toBe("a [REDACTED] z");
    expect(scrubImportText(input)).toBe("a [REDACTED] z");
  });

  it("keeps escaped attribute quotes and wrapped private values inside the redaction", () => {
    for (const q of ['"', "'", "`"]) {
      const start = "return " + q + "<private x" + q + ">";
      const safe = "return " + q + "[REDACTED]";
      for (const body of ["CANARY", q + "CANARY" + q]) {
        for (const suffix of ["", q]) {
          const raw = start + body + "</private>" + suffix;
          expect(stripPrivateData(raw)).toBe(safe + suffix);
          expect(scrubHookPrompt(raw).prompt).toBe(safe + suffix);
          expect(scrubImportText(raw)).toBe(safe + suffix);
        }
      }
    }
    for (const q of ['"', "'"]) {
      const start = "<private note=" + q + "a>b <private> a\\" + q + " > </private> CANARY";
      for (const [ending, suffix] of [["", ""], [q + ">hidden</private> public", " public"]]) {
        const raw = start + ending;
        expect(stripPrivateData(raw)).toBe("[REDACTED]" + suffix);
        expect(scrubHookPrompt(raw).prompt).toBe("[REDACTED]" + suffix);
        expect(scrubImportText(raw)).toBe("[REDACTED]" + suffix);
      }
      expect(stripPrivateData("<private note=" + q + "path\\\\" + q + ">hidden</private> public")).toBe("[REDACTED] public");
    }
  });

  it("ends Windows directory attributes without ending an escaped quotation", () => {
    for (const q of ['"', "'"]) {
      for (const dir of ["C:\\", "d:\\some folder\\", "\\\\host\\share\\"]) {
        const start = "<private path=" + q + dir + q;
        for (const rest of [">", "  >", " flag>", " owner='x>y'>", " audit label=" + q + "x></private> CANARY" + q + ">"]) {
          for (const suffix of [
            " PUBLIC", " summarize the " + q + "report" + q, " run " + q + "a=1" + q + " please PUBLIC",
            " Run " + q + "git status > status.txt" + q + ".",
            q + "git status > status.txt" + q, " run " + q + "a=1" + q + " then x > y",
            " Run " + q + "git status >> changes.txt" + q + " and <private>hide</private> done",
          ]) {
            const value = start + rest + "hidden</private>" + suffix;
            const safe = "[REDACTED]" + suffix.replace("<private>hide</private>", "[REDACTED]");
            expect(stripPrivateData(value)).toBe(safe);
            expect(scrubHookPrompt(value).prompt).toBe(safe);
            expect(scrubImportText(value)).toBe(safe);
          }
        }
        expect(stripPrivateData(start + ">hidden")).toBe("[REDACTED]");
      }
      const escaped = "<private note=" + q + "C:\\tmp\\" + q + "quoted> </private> CANARY" + q;
      expect(stripPrivateData(escaped + ">hidden</private> public")).toBe("[REDACTED] public");
    }
  });

  it("prefers an escaped quote when the remaining flags and attributes form a complete tag", () => {
    for (const q of ['"', "'"]) {
      for (const attrs of [
        "", " flag", " audit debug", "flag owner=x<y", "owner='a>b' audit", " owner=x flag enabled=1",
        " don't-copy", " flag /", " foo/bar", " audit flag<x", " flag < label", " reviewed data=",
        ' owner=a"b', " owner=x 用户'标", " owner=don't-store", " label=é'quipe", " owner=a</x",
        " path=" + q + "D:\\work\\" + q + " audit",
      ]) {
        for (const body of ["</private> CANARY", " </private> CANARY", " mentions <private> in docs"]) {
          const text = "<private note=" + q + "C:\\tmp\\" + q + ">" + body + q + attrs + ">hidden</private> public";
          expect(stripPrivateData(text)).toBe("[REDACTED] public");
          expect(scrubHookPrompt(text).prompt).toBe("[REDACTED] public");
          expect(scrubImportText(text)).toBe("[REDACTED] public");
        }
      }
    }
  });

  it("keeps closing examples inside escaped attributes private even when clipped", () => {
    for (const q of ['"', "'"]) {
      for (const dir of ["C:\\tmp\\", "\\\\host\\share\\"]) {
        for (const field of ["note", "label", "path"]) {
          const start = "<private " + field + "=" + q + dir + q + "> </private> CANARY ";
          const tail = q + "flag>hidden" + q;
          for (let cut = 0; cut <= tail.length; cut++) {
            const input = start + tail.slice(0, cut);
            expect(stripPrivateData(input), input).toBe("[REDACTED]");
            expect(scrubHookPrompt(input).prompt).toBe("[REDACTED]");
            expect(scrubImportText(input)).toBe("[REDACTED]");
          }
          expect(stripPrivateData(start + tail + "</private> public")).toBe("[REDACTED] public");
          expect(stripPrivateData(start.replace("> </private>", ">example </private>") + tail)).toBe("[REDACTED]");
          for (const body of ["", "example"]) {
            const nested = "<private " + field + "=" + q + dir + q + ">" + body +
              "</private> CANARY" + q + " <private>hidden</private></private> public";
            expect(stripPrivateData(nested)).toBe("[REDACTED] public");
            expect(scrubHookPrompt(nested).prompt).toBe("[REDACTED] public");
            expect(scrubImportText(nested)).toBe("[REDACTED] public");
          }
        }
        const note = "<private note=" + q + dir + q + ">example </private> CANARY " + q + "git status > file" + q;
        expect(stripPrivateData(note)).toBe("[REDACTED]");
      }
    }
  });

  it("scans alternating directory and quoted attributes within the hook budget", () => {
    const attributes = 'path="C:\\" other=\'x\' '.repeat(8_192);
    const start = performance.now();
    expect(stripPrivateData("<private " + attributes + ">CANARY</private> public")).toBe("[REDACTED] public");
    expect(performance.now() - start).toBeLessThan(1_500);
  });

  it("protects malformed private attributes through storage, capture and import", () => {
    for (const attrs of ["reason=x<y", "reason=<x", "flag < label", "note=a<<b", "flag<x other='a>b'"]) {
      const text = "a <private " + attrs + ">CANARY";
      const complete = text + "</private> z";
      expect(stripPrivateData(text)).toBe("a [REDACTED]");
      expect(scrubRecord({ prompt: complete })).toEqual({ prompt: "a [REDACTED] z" });
      expect(scrubHookPrompt(complete).prompt).toBe("a [REDACTED] z");
      expect(scrubImportText(complete)).toBe("a [REDACTED] z");
    }
    expect(stripPrivateData("a <private a<b>hidden <private>x</private> tail</private> z")).toBe("a [REDACTED] z");
    expect(stripPrivateData("a <private x<private>inner</private> tail</private> z")).toBe("a [REDACTED] z");
  });

  it("redacts through an unterminated quoted attribute without rescanning prefixes", () => {
    expect(stripPrivateData('a <private note="unterminated')).toBe("a [REDACTED]");
    expect(stripPrivateData('a <private note="x></private>tail"')).toBe("a [REDACTED]");
    expect(stripPrivateData("a <private note='></private>tail")).toBe("a [REDACTED]");
    expect(stripPrivateData('a <private>x<private note="unterminated')).toBe("a [REDACTED]");
    const prefixes = "<private ".repeat(32_768);
    expect(stripPrivateData('a <private note="' + prefixes + "></private>tail")).toBe("a [REDACTED]");
  });

  it("strips private tags case-insensitive", () => {
    expect(stripPrivateData("<Private>data</Private>")).toBe("[REDACTED]");
  });

  it("stops a private prefix inside a longer code literal before later comparisons", () => {
    for (const quote of ['"', "'", "`"]) {
      const prefix = "const prefix = " + quote + "starts with <private " + quote;
      for (const condition of ["i < limit && n > 0", "i > 0", "i < limit"]) {
        const code = prefix + "; if (" + condition + ") run(); Change run()";
        expect(stripPrivateData(code)).toBe(code);
        expect(scrubHookPrompt(code).prompt).toBe(code);
        expect(scrubImportText(code + " <private reason=x<y>CANARY</private> ok")).toBe(code + " [REDACTED] ok");
      }
      const opening = "const note = " + quote + "starts with <private reason=x<y>CANARY";
      expect(stripPrivateData(opening)).not.toContain("CANARY");
      expect(stripPrivateData(opening + "</private>" + quote + ";")).not.toContain("CANARY");
    }
  });

  it("keeps quoted private prefixes literal without hiding later tags", () => {
    const code = 'Explain the regex "<private " in the parser and check auth';
    for (const value of [code, "const x = '<private '", "compare " + code + " when a > b"]) {
      expect(stripPrivateData(value)).toBe(value);
      expect(scrubHookPrompt(value).prompt).toBe(value);
      expect(stripPrivateData(value + " <private>x</private> ok")).toBe(value + " [REDACTED] ok");
    }
    expect(stripPrivateData('a <private a = "x></private>tail">hidden</private> z')).toBe("a [REDACTED] z");
  });

  it.each([
    'quoted "<private " and "</private>" confidential note',
    'quoted "</private>" confidential note',
    'quoted " <private " and " </private> " confidential note',
    "quoted '<private note=\"sample\" ' and '</private>' confidential note",
  ])("keeps quoted tag examples inside the private block (%#)", content => {
    const input = "public <private>" + content + "</private> public";
    expect(stripPrivateData(input)).toBe("public [REDACTED] public");
    expect(scrubHookPrompt(input).prompt).toBe("public [REDACTED] public");
    expect(scrubImportText(input)).toBe("public [REDACTED] public");
  });

  it.each(["don't-store", 'a"b'])("redacts an unquoted value containing a quote (%#)", value => {
    const input = "a <private reason=" + value + ">confidential note</private> z";
    expect(stripPrivateData(input)).toBe("a [REDACTED] z");
    expect(scrubRecord({ prompt: input })).toEqual({ prompt: "a [REDACTED] z" });
  });

  it("strips a private tag inside quotes when the outer quote abuts the delimiter", () => {
    for (const quote of ['"', "'", "`"]) {
      for (const gap of ["", "  ", " flag ", " team=ops "]) {
        const text = "a " + quote + '<private reason="demo" ' + quote + gap + ">CANARY</private>" + quote + " z";
        const safe = "a " + quote + "[REDACTED]" + quote + " z";
        expect(stripPrivateData(text)).toBe(safe);
        expect(scrubHookPrompt(text).prompt).toBe(safe);
        expect(scrubImportText(text)).toBe(safe);
        expect(stripPrivateData(text.split("</private>")[0]!)).toBe("a " + quote + "[REDACTED]");
      }
    }
  });

  it("preserves public text after an outer quote without accepting quoted examples as closes", () => {
    for (const q of ['"', "'", "`"]) {
      const prefix = "Summarize " + q + "<private>";
      const safe = "Summarize " + q + "[REDACTED]";
      const inner = q === '"' ? "'" : '"';
      for (const phrase of [q + "no" + q, inner + "no " + inner, inner + "no\t" + inner]) {
        const value = prefix + "The customer said " + phrase + "</private>" + q + " in the first report.";
        const expected = safe + q + " in the first report.";
        expect(stripPrivateData(value)).toBe(expected);
        expect(scrubHookPrompt(value).prompt).toBe(expected);
        expect(scrubImportText(value)).toBe(expected);
      }
      for (const phrase of [q + "literal ", q + "literal " + q, q + "literal\t" + q, q + "literal " + q + " " + q]) {
        const example = prefix + "show " + phrase + "</private>" + q + " CANARY";
        for (const close of ["", "</private>" + q + " public"]) {
          const expected = safe + (close ? q + " public" : "");
          expect(stripPrivateData(example + close)).toBe(expected);
          expect(scrubHookPrompt(example + close).prompt).toBe(expected);
          expect(scrubImportText(example + close)).toBe(expected);
        }
      }
      expect(stripPrivateData(prefix + q + "literal " + q + "</private>" + q + " CANARY")).toBe(safe);
      const literal = "Summarize " + q + "<private>show " + q + "</private>" + q + " CANARY";
      expect(stripPrivateData(literal)).toBe("Summarize " + q + "[REDACTED]");
      const escaped = "Summarize " + q + "<private>Show " + q + "literal \\" + q + "</private>" + q + " CANARY";
      expect(stripPrivateData(escaped)).toBe("Summarize " + q + "[REDACTED]");
      expect(stripPrivateData(literal + "</private>" + q)).toBe("Summarize " + q + "[REDACTED]" + q);
    }
  });

  it("does not mistake an apostrophe or inch mark for the start of a quoted example", () => {
    expect(stripPrivateData("'<private>don't share</private>' public")).toBe("'[REDACTED]' public");
    expect(stripPrivateData('"<private>5" display</private>" public')).toBe('"[REDACTED]" public');
  });

  it("keeps public instructions after leading apostrophes and stray quotation marks", () => {
    for (const [text, safe] of [
      ["'<private>'90s records</private>' public", "'[REDACTED]' public"],
      ["Summarize '<private>Notes from the '90s archive</private>' in two lines", "Summarize '[REDACTED]' in two lines"],
      ["'<private>'tis a secret</private>' public", "'[REDACTED]' public"],
      ['<private>stray " here</private> "summarize this"', '[REDACTED] "summarize this"'],
      ['<private>stray " here</private>"read \\"this\\" now"', '[REDACTED]"read \\"this\\" now"'],
      ['<private>show "literal </private> "example" CANARY</private> public', '[REDACTED] public'],
      ["'<private>show 'tis </private>' CANARY", "'[REDACTED]"],
    ]) {
      expect(stripPrivateData(text)).toBe(safe);
      expect(scrubHookPrompt(text).prompt).toBe(safe);
      expect(scrubImportText(text)).toBe(safe);
    }
  });

  it("stabilizes private tags after credential masking changes the comparison context", () => {
    const text = 'password=return "<private a=x" > 5';
    const safe = '[REDACTED_SECRET] "[REDACTED]';
    expect(scrubImportText(text)).toBe(safe);
    expect(scrubHookPrompt(text).prompt).toBe(safe);
    expect(scrubHookPrompt(safe).prompt).toBe(safe);
  });

  it("distinguishes quoted closing examples from adjacent private and public strings", () => {
    for (const phrase of ["42", "round trip", "90s music", "tis the season"]) {
      const text = "<private>'" + phrase + "'</private> 'explain the number'";
      const safe = "[REDACTED] 'explain the number'";
      expect(stripPrivateData(text)).toBe(safe);
      expect(scrubHookPrompt(text).prompt).toBe(safe);
      expect(scrubImportText(text)).toBe(safe);
    }
    for (const q of ['"', "'", "`"]) {
      for (const gap of ["", " "]) {
        const suffix = gap + q + "public" + q;
        const input = "a <private>" + q + "secret" + q + gap + "</private>" + suffix;
        expect(stripPrivateData(input)).toBe("a [REDACTED]" + suffix);
        const literal = q + gap + "</private>" + gap + q;
        expect(stripPrivateData("a <private>don't echo " + literal + " hidden</private> z")).toBe("a [REDACTED] z");
      }
    }
    expect(stripPrivateData('a <private>"say \\"yes\\""</private>"public"')).toBe('a [REDACTED]"public"');
    expect(stripPrivateData('a <private>"secret "</private>"public"')).toBe('a [REDACTED]"public"');
    for (const text of ['5" monitor', 'a `x="5` snippet', 'say "use']) {
      expect(stripPrivateData('a <private>' + text + ' "</private>" hidden</private> z')).toBe("a [REDACTED] z");
    }
    expect(stripPrivateData('a <private>' + '"</private>" '.repeat(32_768) + "hidden</private> z")).toBe("a [REDACTED] z");
  });

  it("ends incomplete quoted examples after unquoted values before a later comparison", () => {
    for (const q of ['"', "'", "`"]) {
      const snippet = "Explain " + q + "<private note=example" + q + " when a > b";
      expect(stripPrivateData(snippet + " <private>x</private> done")).toBe(snippet + " [REDACTED] done");
      const tag = q + "<private reason=don" + q + "t-store>hidden</private>" + q;
      expect(stripPrivateData(tag)).toBe(q + "[REDACTED]" + q);
    }
  });

  it("keeps closing examples private after stray punctuation and code quotes", () => {
    for (const q of ['"', "'", "`"]) {
      for (const prefix of ["5" + q + " display", "an unmatched " + q + "quote"]) {
        const code = prefix + " print(" + q + "</private>" + q + ")";
        const input = "p <private>" + code + " HIDDEN";
        expect(stripPrivateData(input)).toBe("p [REDACTED]");
        expect(stripPrivateData(input + " " + q + "example" + q)).toBe("p [REDACTED]");
        expect(stripPrivateData(input + "</private> z")).toBe("p [REDACTED] z");
        expect(scrubHookPrompt(input + " " + q + "example" + q + "</private> z").prompt).toBe("p [REDACTED] z");
      }
    }
    expect(stripPrivateData('p <private>"hidden"</private>"public continuing')).toBe('p [REDACTED]"public continuing');
    expect(stripPrivateData('p <private>"one"</private>"public <private>two</private>" z')).toBe('p [REDACTED]"public [REDACTED]" z');
  });

  it("preserves complete private tags with punctuation in unquoted values", () => {
    // The number itself could be private. A comparison needs independent left context.
    expect(stripPrivateData('p "<private note=demo" > 5')).toBe('p "[REDACTED]');
    expect(stripPrivateData('Compare "<private note=demo" > 5')).toBe('Compare "<private note=demo" > 5');
    expect(stripPrivateData('p "<private reason=a."-b more="ok>HIDDEN</private>HIDDEN"')).toBe('p "[REDACTED]');
    for (const q of ['"', "'", "`"]) {
      for (const value of ["a" + q + "-b", "a." + q + "b", "a" + q + ":", "a" + q + "-b flag=ok", "a" + q + "-b flag"]) {
        const tag = q + "<private reason=" + value + ">HIDDEN";
        expect(stripPrivateData(tag + "</private>" + q)).toBe(q + "[REDACTED]" + q);
        expect(stripPrivateData(tag)).toBe(q + "[REDACTED]");
      }
    }
  });

  it("pairs real delimiters before interpreting quoted tag examples", () => {
    for (const q of ['"', "'", "`"]) {
      const quoted = (s: string) => q + s + q;
      const outside = quoted("?!") + " and " + quoted("</private>");
      const nested = "<private>inside</private>";
      const fragment = quoted("<private x=y") + " when n=2 and x > y";
      for (const [input, want] of [
        [quoted("<private don't-copy>HIDDEN</private>"), quoted("[REDACTED]")],
        [quoted("<private name=ops." + q + " flag extra>HIDDEN</private>"), quoted("[REDACTED]")],
        [quoted("<private flag=ops." + q + " >HIDDEN " + nested + " HIDDEN</private>"), quoted("[REDACTED]")],
        ["<private>" + q + "unmatched " + quoted("</private>") + "word HIDDEN " + nested + " HIDDEN</private> ok", "[REDACTED] ok"],
        ["<private>" + quoted("!") + "</private>" + outside, "[REDACTED]" + outside],
        ["<private>" + quoted("hidden") + "</private>" + quoted("visible") + " and " + quoted("</private>"),
          "[REDACTED]" + quoted("visible") + " and " + quoted("</private>")],
        [fragment, fragment],
        [fragment + " " + nested, fragment + " [REDACTED]"],
        [quoted("<private reason=ops." + q + " >HIDDEN " + fragment + " tail</private>"), quoted("[REDACTED]")],
        [fragment + " " + quoted("<private reason=ops." + q + " >HIDDEN " + nested + " tail</private>"),
          fragment + " " + quoted("[REDACTED]")],
        ["<private>" + quoted("!") + "</private>" + outside + " " + quoted("<private reason=ops." + q + " >HIDDEN</private>"),
          "[REDACTED]" + outside + " " + quoted("[REDACTED]")],
      ] as const) {
        expect(stripPrivateData(input)).toBe(want);
        expect(scrubHookPrompt(input).prompt).toBe(want);
        expect(scrubImportText(input)).toBe(want);
        expect(stripPrivateData(want)).toBe(want);
      }
    }
  });

  it("resolves quoted boundaries together with their matching opener", () => {
    for (const q of ['"', "'", "`"]) {
      const secret = q + "HIDDEN" + q;
      const outside = q + "<b>public</b>" + q;
      const head = "<private>" + secret + "</private>" + outside;
      const clean = "[REDACTED]" + outside;
      for (const extra of ["", "flag", "flag extra", "flag=ok", "x='1' y=2 "]) {
        const block = q + "<private name=ops." + q + " " + extra + ">";
        expect(stripPrivateData(block + secret + "</private>" + outside + q)).toBe(q + clean + q);
        expect(stripPrivateData(block + "HIDDEN " + q + "</private>" + q + " tail")).toBe(q + "[REDACTED]");
        expect(stripPrivateData(block + secret + "</private>" + q + "...")).toBe(q + "[REDACTED]");
        expect(stripPrivateData(head + " and " + block + "HIDDEN</private>" + q)).toBe(clean + " and " + q + "[REDACTED]" + q);
        const literal = q + "<private flag=value" + q + ", then set x=1 and test x > y";
        expect(stripPrivateData(literal + " " + head)).toBe(literal + " " + clean);
        expect(stripPrivateData(literal + " " + block + secret + "</private>" + outside + q)).toBe(literal + " " + q + clean + q);
        expect(stripPrivateData(block + "HIDDEN " + literal + " tail</private>" + q)).toBe(q + "[REDACTED]" + q);
      }
    }
  });

  it("reserves structural closes for active blocks before loose quoted comparisons", () => {
    for (const q of ['"', "'", "`"]) {
      const quoted = (s: string) => q + s + q;
      const mark = quoted("</private>");
      const start = "show <private>say " + q + "here " + mark + " HIDDEN ";
      for (const comparison of [" when a > b", " > 2", ", x>y", " when a >b", " and x> y"]) {
        const fragment = quoted("<private a=demo") + comparison;
        for (const suffix of [fragment, fragment + " <private>nested</private>", fragment.repeat(3)]) {
          const input = start + suffix + " HIDDEN</private> ok";
          expect(stripPrivateData(input)).toBe("show [REDACTED] ok");
          expect(scrubHookPrompt(input).prompt).toBe("show [REDACTED] ok");
        }
        const clipped = "<private>" + quoted("x") + "</private>" + q + "HIDDEN " + fragment + "</private> ok";
        expect(stripPrivateData(clipped)).toBe("[REDACTED] ok");
      }
      const head = "<private>" + quoted("HIDDEN") + "</private>";
      const markup = quoted("<a href=" + quoted("link") + ">public</a>");
      for (const extra of ["", "flag extra", "label=ok", 'key="x>y"']) {
        const next = quoted("<private name=ops." + q + " " + extra + " > HIDDEN</private>");
        const input = head + markup + " and " + next;
        expect(stripPrivateData(input)).toBe("[REDACTED]" + markup + " and " + quoted("[REDACTED]"));
      }
    }
  });

  it("assigns each close once across comparisons and padded private tags", () => {
    for (const q of ['"', "'", "`"]) {
      const quoted = (s: string) => q + s + q;
      for (const before of ["", " ", "\t"]) {
        for (const after of ["", " ", "\n"]) {
          const literal = quoted("<private a=demo") + " when x" + before + ">" + after + "y";
          for (const extra of ["", "flag extra", "a=2", 'x="1>2" y=3']) {
            const block = q + "<private reason=ops." + q + " " + extra + before + ">" + after;
            const masked = q + "[REDACTED]";
            const ending = "HIDDEN</private> ok";
            const first = "<private>" + quoted("HIDDEN") + "</private>";
            const middle = quoted("visible") + " and ";
            expect(stripPrivateData(literal + " and " + block + ending)).toBe(literal + " and " + masked + " ok");
            if (extra === "flag extra") {
              const excerpt = quoted("<private a=demo") + ", when x > y";
              expect(stripPrivateData(excerpt + " and " + block + ending)).toBe(excerpt + " and " + masked + " ok");
            }
            expect(stripPrivateData(first + middle + block + ending)).toBe("[REDACTED]" + middle + masked + " ok");
            expect(stripPrivateData(block + "HIDDEN " + quoted("</private>") + " tail")).toBe(masked);
            expect(stripPrivateData(block + "HIDDEN " + literal + " tail</private> ok")).toBe(masked + " ok");
            expect(stripPrivateData("<private>say " + q + "x " + quoted("</private>") + " HIDDEN" +
              q + " with " + literal + "</private>" + q)).toBe("[REDACTED]" + q);
          }
        }
      }
    }
    for (const nested of ["<private>nested</private>", '"<private note=demo" then x > y']) {
      const input = `show '<private reason=ops.' > HIDDEN ${nested} "</private>" tail`;
      expect(stripPrivateData(input)).toBe("show '[REDACTED]");
    }
  });

  it("distinguishes quoted comparisons from a padded block even across intervening tags", () => {
    for (const q of ['"', "'", "`"]) {
      const quoted = (s: string) => q + s + q;
      const closeExample = quoted("</private>");
      for (const op of [" when x > y", " > 5", ", set n=2 and check i>n"]) {
        const snippet = quoted("<private x=demo") + op;
        for (const gap of [" and ", " before <private>hidden</private> then "]) {
          const text = "Compare " + snippet + gap + closeExample + " in alpha";
          expect(stripPrivateData(text)).toBe(text.replace("<private>hidden</private>", "[REDACTED]"));
        }
        const inner = "<private>" + quoted("value") + "</private>" + quoted("HIDDEN") + " " + snippet;
        expect(stripPrivateData(inner + "</private> ok")).toBe("[REDACTED] ok");
        const block = quoted("<private a=user" + q + " flag extra > HIDDEN</private>");
        expect(stripPrivateData(snippet + " and " + block)).toBe(
          op === " > 5" ? quoted("[REDACTED]") : snippet + " and " + quoted("[REDACTED]"),
        );
        expect(stripPrivateData("Compare " + snippet + " and " + block)).toBe("Compare " + snippet + " and " + quoted("[REDACTED]"));
      }
    }
  });

  it("uses evidence from the attribute list and comparison, independent of label spelling", () => {
    for (const q of ['"', "'", "`"]) {
      const quoted = (s: string) => q + s + q;
      const example = quoted("</private>");
      for (const value of ["user", "ops.", "don't-store"]) {
        const head = quoted("<private label=" + value);
        for (const attrs of [" flag", " hidden team=ops", " owner='a>b'"]) {
          const block = head + attrs + "   >hidden, including " + example + " hidden";
          expect(stripPrivateData(block)).toBe(q + "[REDACTED]");
          const first = "<private>" + quoted("one") + "</private>" + quoted("outside") + " / ";
          expect(stripPrivateData(first + block + "</private> ok")).toBe(
            "[REDACTED]" + quoted("outside") + " / " + q + "[REDACTED] ok",
          );
        }
        for (const expression of [" if x > y", " when x > 1", " > 0", " then index > length"]) {
          const fragment = head + expression;
          const literal = fragment + " and " + example + " in alpha";
          expect(stripPrivateData(literal)).toBe(expression === " > 0" ? q + "[REDACTED]" : literal);
          expect(stripPrivateData("Compare " + literal)).toBe("Compare " + literal);
          const inside = "<private>" + quoted("one") + "</private>" + quoted("hidden") + " " + fragment;
          expect(stripPrivateData(inside + "</private> ok")).toBe("[REDACTED] ok");
          const paired = fragment + " and " + quoted("<private a=user" + q + " flag >hidden</private>");
          expect(stripPrivateData(paired)).toBe(
            expression === " > 0" ? quoted("[REDACTED]") : fragment + " and " + quoted("[REDACTED]"),
          );
          expect(stripPrivateData("Compare " + paired)).toBe("Compare " + fragment + " and " + quoted("[REDACTED]"));
        }
      }
    }
  });

  it("keeps ambiguous quoted attributes private regardless of the body after the delimiter", () => {
    for (const q of ['"', "'", "`"]) {
      for (const attrs of ["", " flag", " flag extra", " x", " owner=x"]) {
        const tag = q + "<private reason=ops." + q + attrs + "  >";
        for (const body of ["5", " x", " = token", " 12 more", " alphabet"]) {
          const secret = "show " + tag + body + " CANARY";
          expect(stripPrivateData(secret)).toBe("show " + q + "[REDACTED]");
          expect(stripPrivateData(secret + ' "</private>" tail')).toBe("show " + q + "[REDACTED]");
          expect(stripPrivateData(secret + "</private> end")).toBe("show " + q + "[REDACTED] end");
          if (attrs.startsWith(" flag")) {
            const flagged = "Compare " + tag + body + ' CANARY "</private>" tail';
            expect(stripPrivateData(flagged)).toBe("Compare " + q + "[REDACTED]");
          }
        }
      }
    }
  });

  it("preserves conditional comparisons after a quoted fragment with a closing example", () => {
    for (const q of ['"', "'", "`"]) {
      const label = q + "<private note=example" + q;
      const assignment = "const x = " + label + " 1 > 0 ";
      expect(stripPrivateData(assignment.repeat(1024))).toBe(assignment.repeat(1024));
      for (const lead of ["Compare ", "Explain ", ""]) {
        for (const clause of [" unless index > limit", " if count > limit", " when index > length"]) {
          const example = lead + label + clause + " and " + q + "</private>" + q + " in file A";
          expect(stripPrivateData(example)).toBe(example);
          expect(stripPrivateData(example + " <private>CANARY</private> ok")).toBe(example + " [REDACTED] ok");
        }
      }
    }
  });

  it("preserves quoted operands in JavaScript comparisons but still masks a real body", () => {
    for (const q of ['"', "'", "`"]) {
      for (const prefix of ["return ", "return" + " ".repeat(80), "const check = () => ", "if (ready && "]) {
        const head = prefix + q + "<private note=demo" + q;
        for (const op of [">", " > ", " >= "]) {
          const expression = head + op + "10;";
          expect(scrubHookPrompt(expression).prompt).toBe(expression);
        }
        expect(stripPrivateData(head + " >CANARY</private> end")).toBe(prefix + q + "[REDACTED] end");
        expect(stripPrivateData(head + " flag >CANARY")).toBe(prefix + q + "[REDACTED]");
        expect(stripPrivateData(prefix + q + "<private>CANARY")).toBe(prefix + q + "[REDACTED]");
      }
    }
  });

  it("distinguishes primitive token annotations only in Codex prompts without exposing assignments", () => {
    for (const type of ["boolean", "number", "string"]) {
      for (const text of ["token: " + type, "Use (token: " + type + ") => void", "type T = { token: " + type + "; }",
        "Use `token: " + type + "`.", "Use token: " + type + "."]) {
        expect(scrubHookPrompt(text)).toEqual({ prompt: text });
        expect(scrubImportText(text)).not.toContain(type);
      }
    }
    for (const input of ["token=number", 'token: "number"', "password: number", "TOKEN: number",
      "user_token: boolean", "token: boolean-secret", "token: number.extra", "token: number/123"]) {
      expect(scrubHookPrompt(input).prompt).toBe("[REDACTED_SECRET]");
    }
    expect(scrubHookPrompt("token: number, token=private")).toEqual({
      prompt: "token: number, [REDACTED_SECRET]", maskKinds: "b",
    });
  });

  it("preserves complete generic token types while masking dubious fields and ordinary imports", () => {
    for (const type of ["Promise<string>", "Array<number[]>", "ReadonlyArray<Promise<boolean>>"]) {
      const text = "Use `token: " + type + "` here";
      expect(scrubHookPrompt(text)).toEqual({ prompt: text });
      expect(scrubImportText(text)).not.toContain(type);
    }
    for (const field of ["token=Promise<string>", "token: 'Promise<string>'", "access_token: Promise<string>",
      "token: Promise<string>-value", "token: Promise<string", "token: Promise<secret-value>", "token: Promise<string>>",
      "token: Promise<privateValue>", "token: abcdefghijklmnopqrst<string>"]) {
      expect(scrubHookPrompt(field).prompt, field).toBe("[REDACTED_SECRET]");
    }
  });

  it("scans repeated private prefixes and quoted snippets in the hook budget", () => {
    for (const prefix of ["<private ", '<private a="1" ', 'const x = "<private " ', 'const x = "<private a=\'1\' " ', 'const x = "<private value=x" ']) {
      const text = prefix.repeat(32_768);
      const start = performance.now();
      const result = stripPrivateData(text);
      expect(performance.now() - start).toBeLessThan(1500);
      if (prefix !== '<private a="1" ') expect(result === text).toBe(true);
    }
  });

  it("strips API keys", () => {
    expect(stripPrivateData("api_key=sk-ant-1234567890abcdefghij")).toBe(
      "[REDACTED_SECRET]",
    );
  });

  it("strips GitHub PATs", () => {
    expect(
      stripPrivateData("token: ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefgh"),
    ).toBe("[REDACTED_SECRET]");
  });

  it("strips standalone GitHub PATs", () => {
    expect(
      stripPrivateData("found ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij here"),
    ).toBe("found [REDACTED_SECRET] here");
  });

  it("strips Slack tokens", () => {
    expect(stripPrivateData("xoxb-123456-789012-abcdef")).toBe(
      "[REDACTED_SECRET]",
    );
  });

  it("strips AWS access keys", () => {
    expect(stripPrivateData("key=AKIAIOSFODNN7EXAMPLE")).toBe(
      "key=[REDACTED_SECRET]",
    );
  });

  it("strips JWT tokens", () => {
    expect(
      stripPrivateData(
        "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkpvaG4gRG9lIn0.SflKxwRJSMeKKF2QT4fwpM",
      ),
    ).toBe("[REDACTED_SECRET]");
  });

  it("strips sk- prefixed keys", () => {
    expect(stripPrivateData("sk-1234567890abcdefghijklmnopqr")).toBe(
      "[REDACTED_SECRET]",
    );
  });

  it("strips OpenAI project keys", () => {
    expect(
      stripPrivateData("sk-proj-1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJ"),
    ).toBe("[REDACTED_SECRET]");
  });

  it("strips GitHub fine-grained service tokens", () => {
    expect(
      stripPrivateData("ghs_1234567890abcdefghijklmnopqrstuvwxyzAB"),
    ).toBe("[REDACTED_SECRET]");
  });

  it("strips bearer tokens", () => {
    expect(
      stripPrivateData(
        "Authorization: Bearer sk-proj-1234567890abcdefghijklmnopqrstuvwxyzABCDEFGHIJ",
      ),
    ).toBe("Authorization: [REDACTED_SECRET]");
  });

  it("redacts URL credentials across short, compound and long schemes without rescanning hyphenated text", () => {
    const long = "segment-".repeat(15_000);
    const input = `${long} X://guest:pass@host git+ssh.v2-test://user:a:b@host/path ${long}db://:pass@host`;
    const expected = `${long} X://[REDACTED_SECRET]@host git+ssh.v2-test://[REDACTED_SECRET]@host/path ${long}db://[REDACTED_SECRET]@host`;
    const start = performance.now();
    expect(stripPrivateData(input)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(2_000);
  });

  it("handles multiple secrets in one string", () => {
    const input =
      "sk-abcdefghijklmnopqrstuv and ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghij";
    const result = stripPrivateData(input);
    expect(result).not.toContain("sk-");
    expect(result).not.toContain("ghp_");
  });

  it("does not strip short strings", () => {
    expect(stripPrivateData("api_key=short")).toBe("api_key=short");
  });

  it("returns empty string unchanged", () => {
    expect(stripPrivateData("")).toBe("");
  });

  it("handles no secrets gracefully", () => {
    expect(stripPrivateData("normal text without secrets")).toBe(
      "normal text without secrets",
    );
  });

  it("works correctly on consecutive calls (no regex statefulness)", () => {
    const input = "sk-ABCDEFGHIJKLMNOPQRSTUVWXYZabc";
    expect(stripPrivateData(input)).toBe("[REDACTED_SECRET]");
    expect(stripPrivateData(input)).toBe("[REDACTED_SECRET]");
    expect(stripPrivateData(input)).toBe("[REDACTED_SECRET]");
  });

  it.each([
    "task-runner-that-does-something-long",
    "bookmark-this-long-reference-identifier",
    "break-this-long-background-operation",
    "task-proj-abcdefghijklmnopqrstuvwxyz",
    "task-ant-abcdefghijklmnopqrstuvwxyz",
    "prefix_pk-abcdefghijklmnopqrstuvwxyz",
    "42rk-abcdefghijklmnopqrstuvwxyz",
    "éak-abcdefghijklmnopqrstuvwxyz",
    "漢sk-abcdefghijklmnopqrstuvwxyz",
    "e\u0301sk-abcdefghijklmnopqrstuvwxyz",
  ])("preserves key-like suffixes inside identifiers: %s", (identifier) => {
    expect(stripPrivateData(identifier)).toBe(identifier);
  });

  it.each(["sk", "pk", "rk", "ak", "sk-proj", "sk-ant"])(
    "still redacts standalone %s keys at punctuation and whitespace boundaries",
    (prefix) => {
      const key = `${prefix}-abcdefghijklmnopqrstuvwxyz`;
      for (const [before, after] of [["", ""], ["'", "'"], ['"', '"'], ["(", ")"], ["/", "."], ["\n", "\t"], ["🔑", "!"]]) {
        expect(stripPrivateData(`${before}${key}${after}`)).toBe(`${before}[REDACTED_SECRET]${after}`);
      }
    },
  );

  it("preserves identifiers while redacting adjacent keys on repeated passes", () => {
    const input = '{"task":"task-runner-that-does-something-long","key":"sk-abcdefghijklmnopqrstuvwxyz"}';
    const expected = '{"task":"task-runner-that-does-something-long","key":"[REDACTED_SECRET]"}';
    expect(stripPrivateData(input)).toBe(expected);
    expect(stripPrivateData(input)).toBe(expected);
    expect(stripPrivateData(expected)).toBe(expected);
  });
});

describe("scrubRecord property names", () => {
  const secret = "sk-abcdefghijklmnopqrstuvwxyz";

  it("leaves property names unchanged by default", () => {
    expect(scrubRecord({ [secret]: secret })).toEqual({ [secret]: "[REDACTED_SECRET]" });
  });

  it("optionally scrubs property names recursively without changing the input", () => {
    const input = { nested: [{ [secret]: { note: secret, count: 3, ok: true, empty: null } }] };
    const before = structuredClone(input);
    expect(scrubRecord(input, { scrubKeys: true })).toEqual({
      nested: [{ "[REDACTED_SECRET]": { note: "[REDACTED_SECRET]", count: 3, ok: true, empty: null } }],
    });
    expect(input).toEqual(before);
  });

  it.each([false, true])("preserves own __proto__ fields with scrubKeys=%s", (scrubKeys) => {
    const input = { ["__proto__"]: { note: secret }, constructor: "ordinary value" };
    const output = scrubRecord(input, { scrubKeys });
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(Object.hasOwn(output, "__proto__")).toBe(true);
    expect(output).toEqual({ ["__proto__"]: { note: "[REDACTED_SECRET]" }, constructor: "ordinary value" });
    expect(input["__proto__"].note).toBe(secret);
  });

  it("preserves both values when scrubbed property names collide", () => {
    expect(scrubRecord({ [secret]: "first", "[REDACTED_SECRET]": "last" }, { scrubKeys: true }))
      .toEqual({ "[REDACTED_SECRET]": "first", "[REDACTED_SECRET]_2": "last" });
  });

  it("avoids existing names when allocating collision suffixes", () => {
    const input = { [secret]: "first", "pk-abcdefghijklmnopqrstuvwxyz": "second", "[REDACTED_SECRET]_2": "ordinary" };
    const output = scrubRecord(input, { scrubKeys: true });
    expect(output).toEqual({ "[REDACTED_SECRET]": "first", "[REDACTED_SECRET]_3": "second", "[REDACTED_SECRET]_2": "ordinary" });
    expect(scrubRecord(output, { scrubKeys: true })).toEqual(output);
  });
});
