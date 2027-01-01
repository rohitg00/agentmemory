import { describe, it, expect, beforeEach, vi } from "vitest";
import { queryKeywords, SearchIndex } from "../src/state/search-index.js";
import { segmentCjk } from "../src/state/cjk-segmenter.js";
import type { CompressedObservation } from "../src/types.js";

function makeObs(
  overrides: Partial<CompressedObservation> = {},
): CompressedObservation {
  return {
    id: "obs_1",
    sessionId: "ses_1",
    timestamp: new Date().toISOString(),
    type: "file_edit",
    title: "Edit auth middleware",
    subtitle: "JWT validation",
    facts: ["Added token check"],
    narrative: "Modified the auth middleware to validate JWT tokens",
    concepts: ["authentication", "jwt"],
    files: ["src/middleware/auth.ts"],
    importance: 7,
    ...overrides,
  };
}

describe("SearchIndex", () => {
  let index: SearchIndex;

  beforeEach(() => {
    index = new SearchIndex();
  });

  it("counts memory and lesson documents apart from observations", () => {
    index.add(makeObs({ id: "obs_1" }));
    index.add(makeObs({ id: "mem_1", sessionId: "memory" }), "memory");
    index.add(makeObs({ id: "mem_2", sessionId: "ses_1" }), "memory");
    index.add(makeObs({ id: "lsn_1", sessionId: "lesson" }), "lesson");

    expect(index.documentKindCounts()).toEqual({ memories: 2, lessons: 1 });
  });

  it("starts empty", () => {
    expect(index.size).toBe(0);
  });

  it("adds and finds observations", () => {
    index.add(makeObs());
    expect(index.size).toBe(1);
    const results = index.search("auth");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_1");
  });

  it("gives explicit terms full weight even when they are synonyms", () => {
    for (const term of ["db", "database", "datastore"]) {
      index.add(makeObs({
        id: term, title: term, subtitle: "", narrative: "", facts: [], concepts: [], files: [],
      }));
    }

    const dbOnly = index.search("db");
    const fullWeight = dbOnly[0].score;
    expect(dbOnly[0].obsId).toBe("db");
    for (const query of ["db database", "database db", "db ＤＡＴＡＢＡＳＥＳ database"]) {
      const hits = index.search(query);
      expect(hits.slice(0, 2).map(hit => hit.obsId).sort(), query).toEqual(["database", "db"]);
      expect(hits.map(hit => [hit.obsId, hit.score]).sort(), query).toEqual([
        ["database", fullWeight],
        ["datastore", fullWeight * 0.7],
        ["db", fullWeight],
      ]);
    }
  });

  it("keeps combining marks with their words and symbols between words", () => {
    const title = "परियोजना، المَشروع, Ｒｉｖｅｒ™Review \u0301\u0302";
    expect(queryKeywords(title)).toEqual(["परियोजना", "المَشروع", "River", "Review"]);
    index.add(makeObs({ title }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      for (const query of ["परियोजना", "المَشروع", "River", "Review", "River™Review"]) {
        expect(loaded.search(query).map(hit => hit.obsId), query).toEqual(["obs_1"]);
      }
      expect(loaded.search("rivertmreview")).toEqual([]);
      expect(loaded.search("\u0301\u0302")).toEqual([]);
    }
  });

  it.each([
    ["القرار", "القرارُ"],
    ["القَرارُ", "القرار"],
    ["القرارُ", "القَرَار"],
  ])("matches optional Arabic vowels in %s and %s after loading a snapshot", (title, query) => {
    index.add(makeObs({ title }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(loaded.search(query).map(hit => hit.obsId)).toEqual(["obs_1"]);
    }
  });

  it.each(["中文القَرار", "القَرار한국어", "かなالقَرار漢字"])(
    "matches a word with optional vowels within %s", (title) => {
      index.add(makeObs({ title }));
      for (const query of ["القَرار", "القرار", "القَرَارُ"]) {
        expect(index.search(query).map(hit => hit.obsId)).toEqual(["obs_1"]);
      }
    },
  );

  it.each(["bin/عَلَم", "bin\\عَلَم", "my-bin/عَلَم", "bin/中文عَلَم"])(
    "keeps extensionless paths literal across reloads for %s", (file) => {
      const other = file.replace("عَلَم", "عِلْم");
      index.add(makeObs({ files: [file] }));
      index.add(makeObs({ id: "obs_other", files: [other] }));
      for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
        expect(loaded.search(file).map(hit => hit.obsId)).toEqual(["obs_1"]);
        expect(loaded.search(other).map(hit => hit.obsId)).toEqual(["obs_other"]);
      }
    },
  );

  it("does not complete a path into a different final character", () => {
    index.add(makeObs({ files: ["bin/مسارُ"] }));
    expect(index.search("bin/مسار")).toEqual([]);
  });

  it("keeps filenames and non-vowel diacritics distinct", () => {
    index.add(makeObs({ title: "أثر किला", files: ["src/مسارُ.ts"] }));
    expect(index.search("اثر")).toEqual([]);
    expect(index.search("कला")).toEqual([]);
    expect(index.search("مسار.ts")).toEqual([]);
    expect(index.search("مسارُ.ts").map(hit => hit.obsId)).toEqual(["obs_1"]);
  });

  it("returns empty for no matches", () => {
    index.add(makeObs());
    expect(index.search("database")).toEqual([]);
  });

  it("finds a file by basename or a whole path suffix, including Windows queries", () => {
    index.add(makeObs());
    index.add(makeObs({ id: "obs_other", files: ["src/notmiddleware/auth.ts"] }));
    index.add(makeObs({ id: "obs_prefix", files: ["src/middleware/auth.tsx", "src/middleware/auth.txt"] }));
    expect(index.search("auth.ts").map(hit => hit.obsId)).toEqual(["obs_1", "obs_other"]);
    for (const query of ["middleware/auth.ts", "middleware\\auth.ts", "src/middleware/auth.ts.", "./src/middleware/auth.ts"]) {
      expect(index.search(query).map(hit => hit.obsId)).toEqual(["obs_1"]);
    }
    expect(index.search("uth.ts")).toEqual([]);
  });

  it.each(["Acme Project", "Acme  Project"])("looks up paths through %s without matching their fragments", (directory) => {
    const base = { title: "", subtitle: "", narrative: "", facts: [], concepts: [] };
    const path = "src/" + directory + "/auth.ts";
    index.add(makeObs({ ...base, id: "target", files: [path] }));
    index.add(makeObs({ ...base, id: "other-file", files: ["src/" + directory + "/work.ts"] }));
    index.add(makeObs({ ...base, id: "other-project", files: ["src/Another/Project/auth.ts"] }));

    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      for (const query of [path, "  ./" + path + "  ", directory + "/auth.ts", path.replaceAll("/", "\\")]) {
        expect(loaded.search(query).map(hit => hit.obsId), query).toEqual(["target"]);
      }
      expect(loaded.search(path, 20, "all", id => id !== "target")).toEqual([]);
      expect(loaded.search("auth.ts").map(hit => hit.obsId).sort()).toEqual(["other-project", "target"]);
      expect(loaded.search("edit " + path).map(hit => hit.obsId)).toContain("other-file");
    }
  });

  it("keeps dotted prefixes searchable without completing file extensions in paths", () => {
    index.add(makeObs({ narrative: "express.js foo.bar.baz api.users.get .env.local" }));
    for (const query of ["express.j", "express.js", "foo.ba", "foo.bar", "api.users", ".env"]) {
      expect(index.search(query), query).toHaveLength(1);
    }
    expect(index.search("src/middleware/auth.t")).toEqual([]);
    index.add(makeObs({ id: "obs_other", files: ["src/middleware/auth.tsx"] }));
    index.remove("obs_1");
    expect(index.search("src/middleware/auth.ts")).toEqual([]);
  });

  it("ranks an exact basename ahead of a shorter dotted completion without hiding it", () => {
    const common = { title: "", subtitle: "", concepts: [], facts: [], files: [] };
    index.add(makeObs({ ...common, id: "prefix", narrative: "auth.tsx" }), "memory", "ui");
    index.add(makeObs({
      ...common, id: "path", narrative: "Detailed change notes ".repeat(80), files: ["src/auth.ts"],
    }), "memory", "api");
    const hits = index.search("auth.ts");
    expect(hits.map(h => h.obsId)).toEqual(["path", "prefix"]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
    expect(index.search("auth.ts", 1)[0].obsId).toBe("path");
    expect(index.search("auth.ts", 1, "memory", index.scopeFilter("ui"))[0].obsId).toBe("prefix");
    expect(index.search("other/auth.ts")).toEqual([]);
    expect(SearchIndex.deserialize(index.serialize()).search("auth.ts")).toEqual(hits);
  });

  it("keeps bare dotted prefixes searchable when a different project has a matching filename", () => {
    const queries = ["api.users", "express.j", ".env", "foo.ba"];
    index.add(makeObs({ narrative: "api.users.get express.js .env.local foo.bar", files: [] }), "memory", "app");
    const matches = (query: string) => index.search(query, 1, "memory", index.scopeFilter("app")).map(hit => hit.obsId);
    for (const query of queries) expect(matches(query), query).toEqual(["obs_1"]);

    index.add(makeObs({ id: "other", files: queries.map(query => "src/" + query) }), "memory", "other");
    for (const query of queries) expect(matches(query), query).toEqual(["obs_1"]);
    expect(index.search("api.users").map(hit => hit.obsId).sort()).toEqual(["obs_1", "other"]);
    expect(index.search("src/api.users").map(hit => hit.obsId)).toEqual(["other"]);
  });

  it.each([
    ["Capture input/output limits", "input/outputs"],
    ["Capture inputs/outputs", "input output"],
    ["한국어 영어", "한국어/영어"],
    ["한국어/영어", "한국어 영어"],
  ])("searches slash-separated prose in %s without matching unrelated paths", (title, query) => {
    const base = { files: [], narrative: "", subtitle: "", facts: [], concepts: [] };
    index.add(makeObs({ ...base, title }));
    index.add(makeObs({ ...base, id: "file", title: "", files: ["input/output", "bin/outputs"] }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      const ids = loaded.search(query).map(hit => hit.obsId);
      expect(ids).toContain("obs_1");
      if (query.includes("/")) expect(ids).not.toContain("file");
    }
  });

  it("ranks standalone words above repeated components of slash compounds", () => {
    index.add(makeObs({ id: "exact", title: "editor and reviewer" }));
    index.add(makeObs({ id: "compound", title: "editor/reviewer editor/reviewer" }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      for (const query of ["editor", "reviewer"]) {
        expect(loaded.search(query).map(hit => hit.obsId)).toEqual(["exact", "compound"]);
      }
    }
  });

  it.each(["./bin/setup", "bin\\setup"])("preserves explicit path syntax in %s with or without question words", (path) => {
    index.add(makeObs({ id: "prose", title: "bin setup", files: [] }));
    index.add(makeObs({ id: "near", title: "", files: ["bin/setup.ts"] }));
    index.add(makeObs({ id: "file", title: "", files: ["bin/setup"] }));
    for (const query of [path, "where is the " + path]) {
      expect(index.search(query).map(hit => hit.obsId)).toEqual(["file"]);
    }
  });

  it("scores equivalent spellings of an explicit path once and keeps it literal", () => {
    index.add(makeObs({ files: ["bin/setup"] }));
    index.add(makeObs({ id: "prose", title: "bin setup", files: [] }));
    const literal = index.search("./bin/setup");
    expect(literal.map(hit => hit.obsId)).toEqual(["obs_1"]);
    expect(index.search("./bin/setup bin\\setup")).toEqual(literal);
    expect(index.search("bin/setup ./bin/setup")).toEqual(literal);
  });

  it("finds interior CJK directories without splicing words from separate paths", () => {
    index.add(makeObs({ files: ["src/한국어/config", "도구/영어", "문서/한국어"] }));
    index.add(makeObs({ id: "directory", files: ["src/한국어/config"] }));
    index.add(makeObs({ id: "hyphens", files: ["my-english.md", "my-korean.txt"] }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(loaded.search("한국어").map(hit => hit.obsId).sort()).toEqual(["directory", "obs_1"]);
      expect(loaded.search("한국어/영어")).toEqual([]);
      expect(loaded.search("korean/english")).toEqual([]);
    }
  });

  it("scores a standalone extensionless filename even in a file-only index", () => {
    const files = new SearchIndex({ indexType: false });
    files.add(makeObs({ files: ["Dockerfile"], title: "", subtitle: "", narrative: "", facts: [], concepts: [] }));
    for (const query of ["docker", "dockerfile"]) {
      const hits = files.search(query);
      expect(hits.map(hit => hit.obsId)).toEqual(["obs_1"]);
      expect(Number.isFinite(hits[0].score)).toBe(true);
      expect(hits[0].score).toBeGreaterThan(0);
    }
  });

  it.each(["Dockerfile", "Makefile", "LICENSE"])("ranks the exact file %s above a shorter completion", (name) => {
    const content = { title: "", subtitle: "", concepts: [], facts: [], narrative: "" };
    index.add(makeObs({ ...content, id: "short", files: [name + ".dev"] }), "memory", "local");
    index.add(makeObs({
      ...content, id: "exact", narrative: "Build details ".repeat(100), files: [name],
    }), "memory", "main");
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(loaded.search(name, 1).map(hit => hit.obsId)).toEqual(["exact"]);
      expect(loaded.search(name, 1, "memory", loaded.scopeFilter("local"))[0]?.obsId).toBe("short");
      loaded.remove("exact");
      expect(loaded.search(name).map(hit => hit.obsId)).toEqual(["short"]);
    }
  });

  it.each(["Mémos", "설정", "Dockerfile-prod", "Dockerfile-for-linux", "run-x-tests", "Ｍａｋｅfile-ｆｏｒ-ci"])("retains exact rank for quoted and unquoted %s", (name) => {
    index.add(makeObs({ id: "short", files: [name + ".dev"] }));
    index.add(makeObs({ id: "exact", files: [name], narrative: "Details ".repeat(100) }));
    for (const query of [name, '"' + name + '"', name + "?", "where is the " + name + "?"]) {
      expect(index.search(query, 1)[0]?.obsId).toBe("exact");
    }
  });

  it.each(["Dockerfile", "A-B", "release-for-QA-x", "Ｐｌａｎ-for-CI"])(
    "ranks the file %s above prose repeating its words", (name) => {
      const words = name.replaceAll("-", " ") + " ";
      index.add(makeObs({ id: "notes", narrative: words.repeat(40), files: [] }));
      index.add(makeObs({ id: "exact", files: ["infra/" + name], narrative: "Details ".repeat(120) }));
      for (const query of [name, 'where is "' + name + '"?', "where is the " + name + "?"]) {
        expect(index.search(query, 1)[0]?.obsId).toBe("exact");
        expect(index.search(query, 1, "all", id => id !== "exact").some(h => h.obsId === "exact")).toBe(false);
      }
    },
  );

  it("reserves exact filename rank for the original spelling even when stems match", () => {
    index.add(makeObs({ id: "plural", files: ["Dockerfiles"] }));
    index.add(makeObs({ id: "exact", files: ["Dockerfile"], narrative: "Details ".repeat(100) }));
    expect(index.search("where is the Dockerfile?", 1)[0]?.obsId).toBe("exact");
    expect(index.search("Dockerfiles", 1)[0]?.obsId).toBe("plural");
  });

  it("does not treat part of a hyphenated name as an exact filename", () => {
    index.add(makeObs({ id: "part", files: ["local-Dockerfile"] }));
    index.add(makeObs({ id: "path", files: ["build/Dockerfile"], narrative: "Build details ".repeat(100) }));
    expect(index.search("Dockerfile").map(hit => hit.obsId)).toEqual(["path", "part"]);
    expect(index.search("build/docker")).toEqual([]);
  });

  it("keeps protocol names intact instead of stemming them like words", () => {
    index.add(makeObs({ id: "http", title: "Use HTTP/2.0.1", files: [] }));
    index.add(makeObs({ id: "https", title: "Use HTTPS/2.0.1", files: [] }));
    for (const protocol of ["http", "https"]) {
      for (const version of ["2", "2.0", "2.0.1"]) {
        expect(index.search(protocol + "/" + version).map(h => h.obsId)).toEqual([protocol]);
      }
    }
  });

  it.each(["1.1", "20"])("does not assemble a version from unrelated words and numbers (%s)", (version) => {
    index.add(makeObs({ id: "timeout", title: "Set the HTTP timeout to " + version + " seconds", files: [] }));
    expect(index.search("HTTP/" + version)).toEqual([]);
  });

  it("matches an adjacent version in prose without combining fields, paths or different protocols", () => {
    index.add(makeObs({ id: "adjacent", title: "Use (HTTP 2.0.1)." }));
    index.add(makeObs({ id: "secure", title: "Use HTTPS 2.0." }));
    index.add(makeObs({ id: "fields", title: "Use HTTP", subtitle: "2.0 seconds" }));
    index.add(makeObs({ id: "lines", title: "HTTP\n2.0 seconds" }));
    index.add(makeObs({ id: "files", title: "See ./HTTP 2.0 or HTTP 2.0.ts", files: ["HTTP 2.0"] }));
    index.add(makeObs({ id: "other", title: "HTTP 20.1" }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(loaded.search("HTTP/2.0").map(h => h.obsId)).toEqual(["adjacent"]);
      expect(loaded.search("HTTP/2").map(h => h.obsId)).toEqual(["adjacent"]);
      expect(loaded.search("HTTPS/2").map(h => h.obsId)).toEqual(["secure"]);
      expect(loaded.search("./HTTP/2.0")).toEqual([]);
      loaded.remove("adjacent");
      expect(loaded.search("HTTP/2")).toEqual([]);
    }
  });

  it("keeps versioned prose separate from explicit paths and other major versions", () => {
    index.add(makeObs({ id: "http", title: "Use HTTP/2.0.1", files: [] }));
    index.add(makeObs({ id: "other", title: "Use HTTP/20.1 or HTTP/2.ts", files: [] }));
    index.add(makeObs({ id: "path", title: "Read ./HTTP/2.0 or HTTP\\2.0", files: ["HTTP/2.0"] }));
    for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
      for (const query of ["http/2", "HTTP/2.0"]) {
        expect(loaded.search(query).map(h => h.obsId)).toContain("http");
      }
      expect(loaded.search("HTTP/2").map(h => h.obsId)).toEqual(["http"]);
      expect(loaded.search("./HTTP/2")).toEqual([]);
      expect(loaded.search("HTTP\\2")).toEqual([]);
    }
  });

  it("does not assemble a path from unrelated filenames", () => {
    index.add(makeObs({ files: ["bin", "setup"] }));
    expect(index.search("setup")).toHaveLength(1);
    expect(index.search("bin/setup")).toEqual([]);
  });

  it("keeps component matches scoped across replacement, deletion and restore", () => {
    const compound = makeObs({ id: "docs", title: "author/editor", files: [] });
    index.add(compound, "memory", "docs");
    index.add({ ...compound, id: "other" }, "memory", "other");
    const find = () => index.search("editor", 1, "memory", index.scopeFilter("docs")).map(hit => hit.obsId);
    const restored = SearchIndex.deserialize(index.serialize());
    index.add({ ...compound, title: "writer" }, "memory", "docs");
    expect(find()).toEqual([]);
    index.restoreFrom(restored);
    expect(find()).toEqual(["docs"]);
    index.remove("docs");
    expect(find()).toEqual([]);
    expect(index.search("editor")).toHaveLength(1);
    index.clear();
    expect(index.search("editor")).toEqual([]);
  });

  it("requires every component of a slash query even when a word is too short to index", () => {
    index.add(makeObs({ id: "partial", title: "Python SQL", files: [] }));
    index.add(makeObs({ id: "literal", title: "R/Python/SQL", files: [] }));
    expect(index.search("R/Python/SQL").map(hit => hit.obsId)).toEqual(["literal"]);
  });

  it("does not conflate vowel-sensitive paths mentioned inside a sentence", () => {
    index.add(makeObs({ title: "Open bin/عَلَم", files: [] }));
    index.add(makeObs({ id: "other", title: "Open bin/عِلْم", files: [] }));
    index.add(makeObs({ id: "marked", title: "Open bin/مسارُ", files: [] }));
    expect(index.search("bin/عَلَم").map(hit => hit.obsId)).toEqual(["obs_1"]);
    expect(index.search("bin/مسار")).toEqual([]);
  });

  it("keeps a CJK filename searchable without reversing a literal path", () => {
    index.add(makeObs({ files: ["bin/应用", "영어/한국어"] }));
    expect(index.search("应用")).toHaveLength(1);
    expect(index.search("한국어/영어")).toEqual([]);
  });

  it("prioritizes an exact file over a short note that contains both words", () => {
    const base = { title: "", narrative: "", subtitle: "", facts: [], concepts: [], files: [] };
    for (let i = 0; i < 40; i++) index.add(makeObs({ ...base, id: String(i), title: "other" }));
    index.add(makeObs({ ...base, title: "alpha beta" }));
    index.add(makeObs({ ...base, id: "file", narrative: "more details ".repeat(100), files: ["alpha/beta"] }));
    expect(index.search("alpha/beta", 1)[0]?.obsId).toBe("file");
  });

  it.each(["./bin/应用", "bin\\应用"])("finds a CJK basename after normalizing %s in prose", (title) => {
    index.add(makeObs({ title, files: [] }));
    expect(index.search("应用")).toHaveLength(1);
  });

  it("does not stem the last component of an explicit filename", () => {
    index.add(makeObs({ files: ["input/outputs"] }));
    expect(index.search("input/outputs")).toHaveLength(1);
    expect(index.search("input/output")).toEqual([]);
  });

  it("matches both words of a slash query without accepting one common directory", () => {
    index.add(makeObs({ title: "Capture input" }));
    index.add(makeObs({ id: "other", title: "Missing outputs" }));
    expect(index.search("input/output")).toEqual([]);
  });

  it.each(["src/auth.ts-based", "src\\auth.ts-powered", "src/auth-check.ts-based"])(
    "finds the path in %s prose while preserving the complete filename in file metadata", (compound) => {
      const path = compound.slice(0, compound.lastIndexOf("-"));
      index.add(makeObs({ title: compound + " checks", files: [] }));
      index.add(makeObs({ id: "file", title: "", files: [compound] }));
      for (const loaded of [index, SearchIndex.deserialize(index.serialize())]) {
        expect(loaded.search(path).map(hit => hit.obsId)).toEqual(["obs_1"]);
        expect(loaded.search(compound).map(hit => hit.obsId)).toContain("file");
      }
    },
  );

  it("does not shorten a filename with a hyphenated directory or a later extension", () => {
    index.add(makeObs({ narrative: "Review src/client.ts-meta.json and src/client.ts-generated/main.ts", files: [] }));
    expect(index.search("src/client.ts")).toEqual([]);
  });

  it("keeps keywords inside hyphenated filenames without inventing shorter filenames", () => {
    index.add(makeObs({ files: ["docker-compose.yml", "src\\build-tools\\action-runner.ts"] }));
    for (const query of ["compose", "runner", "tools", "docker-compose.yml", "action-runner.ts"]) {
      expect(index.search(query), query).toHaveLength(1);
    }
    expect(index.search("compose.yml")).toEqual([]);
    expect(index.search("runner.ts")).toEqual([]);
    const restored = SearchIndex.deserialize(index.serialize());
    expect(restored.search("compose")).toEqual(index.search("compose"));
    restored.remove("obs_1");
    expect(restored.search("compose")).toEqual([]);
  });

  it("keeps the same word boundaries with or without a path in the text", () => {
    const text = "(café)\tcache--miss,\u00a0हिन्दी; v２_flag™Δίκη?!";
    const words = ["café", "cache", "miss", "हिन्दी", "v2_flag", "Δίκη"];
    const path = "tools\\release-a/task-42.ts";
    expect(queryKeywords(text)).toEqual(words);
    expect(queryKeywords(path + "... " + text)).toEqual([path, ...words]);
    expect(queryKeywords("---, !! …")).toEqual([]);

    index.add(makeObs({ narrative: text, files: [] }));
    index.add(makeObs({ id: "obs_2", narrative: path + "... " + text, files: [] }));
    for (const word of words) expect(index.search(word), word).toHaveLength(2);
    expect(index.search(path).map(hit => hit.obsId)).toEqual(["obs_2"]);
  });

  it("separates hyphenated prose after a dotted name", () => {
    index.add(makeObs({ narrative: "Node.js-powered services" }));
    expect(index.search("node.js")).toHaveLength(1);
    expect(index.search("powered")).toHaveLength(1);
  });

  it("keeps mixed-script words searchable alongside literal filenames", () => {
    index.add(makeObs({ files: ["src/应用.ts"], narrative: "cache.메모리 프로젝트Node.js" }));
    index.add(makeObs({ id: "obs_other", files: ["src/应用.tsx"] }));
    expect(index.search("应用")).toHaveLength(2);
    expect(index.search("应用.ts").map(hit => hit.obsId)).toEqual(["obs_1"]);
    expect(index.search("메모리")).toHaveLength(1);
    expect(index.search("node.js")).toHaveLength(1);
  });

  it("preserves literal filename extensions and hyphens in prose", () => {
    index.add(makeObs({ narrative: "Edit C:\\src\\auth-gateway.cs.", files: [] }));
    index.add(makeObs({ id: "obs_other", narrative: "Edit src/auth-gateway.c and src/gateway.cs.", files: [] }));
    expect(index.search("auth-gateway.cs").map(hit => hit.obsId)).toEqual(["obs_1"]);
    expect(index.search("src/auth-gateway.c").map(hit => hit.obsId)).toEqual(["obs_other"]);
    expect(index.search("gateway.cs").map(hit => hit.obsId)).toEqual(["obs_other"]);
  });

  it("ranks the complete path first without leaking out-of-scope hits", () => {
    index.add(makeObs({ id: "obs_old", files: ["vendor/src/auth.ts"] }), "observation", "other");
    index.add(makeObs({ id: "mem_new", files: ["server/src/auth.ts"] }), "memory", "current");
    index.add(makeObs({ id: "obs_full", files: ["src/auth.ts"] }), "observation", "current");
    expect(index.search("src/auth.ts", 1)[0]?.obsId).toBe("obs_full");
    const accepts = index.scopeFilter("current");
    expect(index.search("auth.ts", 1, "memory", accepts).map(hit => hit.obsId)).toEqual(["mem_new"]);
    expect(index.search("auth.ts", 1, "observation", accepts).map(hit => hit.obsId)).toEqual(["obs_full"]);
  });

  it("keeps path lookups current on replacement, restoration, removal and clear", () => {
    index.add(makeObs());
    index.add(makeObs({ id: "obs_copy" }));
    index.add(makeObs({ files: ["src/next.ts"] }));
    expect(index.search("auth.ts").map(hit => hit.obsId)).toEqual(["obs_copy"]);
    const restored = SearchIndex.deserialize(index.serialize());
    expect(restored.search("next.ts")).toEqual(index.search("next.ts"));
    restored.remove("obs_copy");
    index.restoreFrom(restored);
    expect(index.search("auth.ts")).toEqual([]);
    expect(index.search("next.ts")).toHaveLength(1);
    index.clear();
    index.add(makeObs());
    expect(index.search("next.ts")).toEqual([]);
    expect(index.search("auth.ts")).toHaveLength(1);
  });

  it("rejects corrupt snapshots before an invalid posting or score can affect ranking", () => {
    index.add(makeObs({ id: "row", title: "cobalt" }));
    const encoded = index.serialize();
    const missing = JSON.parse(encoded);
    missing.inverted[0][1].push("orphan");
    const invalidLength = JSON.parse(encoded);
    delete invalidLength.entries[0][1].termCount;
    const invalidFrequency = JSON.parse(encoded);
    invalidFrequency.docTerms[0][1][0][1] = "not a count";
    for (const damaged of [missing, invalidLength, invalidFrequency]) {
      const recovered = SearchIndex.deserialize(JSON.stringify(damaged));
      expect(recovered.search("cobalt", 1)).toEqual([]);
      expect(recovered.size).toBe(0);
    }
    const stale = JSON.parse(encoded);
    stale.totalDocLength = 0;
    expect(SearchIndex.deserialize(JSON.stringify(stale)).search("cobalt")).toEqual(index.search("cobalt"));
  });

  it("keeps older spaced-path matches visible after adding a file to a v5 snapshot", () => {
    const path = "src/Acme Project/auth.ts";
    const terms = ["src/acme", "project/auth.ts"];
    const snapshot = SearchIndex.deserialize(JSON.stringify({
      v: 5,
      entries: [["old-target", { sessionId: "ses_1", termCount: terms.length }]],
      inverted: terms.map(term => [term, ["old-target"]]),
      docTerms: [["old-target", terms.map(term => [term, 1])]],
    }));
    snapshot.add(makeObs({ id: "new-target", files: [path] }));
    for (const loaded of [snapshot, SearchIndex.deserialize(snapshot.serialize())]) {
      index.restoreFrom(loaded);
      for (const candidate of [loaded, index]) {
        expect(candidate.search(path).map(hit => hit.obsId).sort()).toEqual(["new-target", "old-target"]);
        expect(candidate.search(path, 20, "all", id => id === "old-target").map(hit => hit.obsId)).toEqual(["old-target"]);
      }
    }
    index.clear();
    index.add(makeObs({ id: "target", files: [path] }));
    index.add(makeObs({ id: "other", files: ["src/Acme Project/work.ts"] }));
    expect(index.search(path).map(hit => hit.obsId)).toEqual(["target"]);
  });

  it("upgrades v4 whole-token stems without giving new paths the same fallback", () => {
    const rows = [
      ["api", "cache/retri"],
      ["other", "other/retri"],
      ["relative", "./src/cach"],
      ["windows", "jobs\\provid"],
      ["http", "http/2.0"],
      ["secure", "https/2.0"],
      ["different", "http/20.0"],
      ["file", "http/2.ts"],
    ];
    const snapshot = SearchIndex.deserialize(JSON.stringify({
      v: 4,
      entries: rows.map(([id]) => [id, { obsId: id, sessionId: "ses", termCount: 1 }]),
      inverted: rows.map(([id, term]) => [term, [id]]),
      docTerms: rows.map(([id, term]) => [id, [[term, 1]]]),
      totalDocLength: rows.length,
    }));
    snapshot.add(makeObs({ id: "path", title: "New file", files: ["HTTP/2.1", "cache/retri"] }));
    for (const loaded of [snapshot, SearchIndex.deserialize(snapshot.serialize())]) {
      index.restoreFrom(loaded);
      for (const [query, id] of [
        ["cache/retries", "api"], ["./src/cache", "relative"], ["jobs\\provider", "windows"],
        ["HTTP/2", "http"], ["HTTPS/2", "secure"], ["HTTP/2.1", "path"],
      ]) {
        expect(index.search(query).map(hit => hit.obsId), query).toEqual([id]);
      }
      expect(index.search("./HTTP/2")).toEqual([]);
      index.remove("api");
      index.remove("http");
      expect(index.search("cache/retries")).toEqual([]);
      expect(index.search("HTTP/2")).toEqual([]);
    }
  });

  it("keeps v3 snapshots searchable with their original stemmed extensions", () => {
    const terms = ["src/middleware/auth.t", "src\\jobs\\worker.t", "src/blob", "hash.t", "src/tool.ts.", "express.js."];
    const snapshot = SearchIndex.deserialize(JSON.stringify({
      v: 3,
      entries: [["obs_1", { obsId: "obs_1", sessionId: "ses_1", termCount: terms.length }]],
      inverted: terms.map(term => [term, ["obs_1"]]),
      docTerms: [["obs_1", terms.map(term => [term, 1])]],
      totalDocLength: terms.length,
    }));
    index.restoreFrom(SearchIndex.deserialize(snapshot.serialize()));
    for (const query of ["src/middleware/auth.ts", "auth.ts", "src\\jobs\\worker.ts", "jobs/worker.ts", "src/blob-hash.ts", "src/tool.ts.", "express.js"]) {
      expect(index.search(query).map(hit => hit.obsId)).toEqual(["obs_1"]);
    }
    index.remove("obs_1");
    expect(index.search("worker.ts")).toEqual([]);
  });

  it("finds a Windows path ending in a period in a v3 snapshot without matching other directories", () => {
    const rows = [
      ["jobs", "src\\jobs\\worker.ts."],
      ["other", "src\\otherjobs\\worker.ts."],
      ["extension", "src\\jobs\\worker.tsx."],
    ];
    index.restoreFrom(SearchIndex.deserialize(JSON.stringify({
      v: 3,
      entries: rows.map(([id]) => [id, { obsId: id, sessionId: "ses", termCount: 1 }]),
      inverted: rows.map(([id, term]) => [term, [id]]),
      docTerms: rows.map(([id, term]) => [id, [[term, 1]]]),
      totalDocLength: rows.length,
    })));
    for (const query of ["src\\jobs\\worker.ts.", "src/jobs/worker.ts", "jobs/worker.ts"]) {
      expect(index.search(query).map(hit => hit.obsId), query).toEqual(["jobs"]);
    }
    expect(index.search("worker.ts").map(hit => hit.obsId).sort()).toEqual(["jobs", "other"]);
    index.remove("jobs");
    expect(index.search("jobs/worker.ts")).toEqual([]);
    expect(SearchIndex.deserialize(index.serialize()).search("worker.ts").map(hit => hit.obsId)).toEqual(["other"]);
  });

  it("ignores trailing periods on single terms and keeps interior dots", () => {
    index.add(makeObs({ narrative: "Pinned v1.2" }));
    expect(index.search("JWT.")).toEqual(index.search("JWT"));
    expect(index.search("v1.2...")).toEqual(index.search("v1.2"));
    expect(index.search("v1.2...")).toHaveLength(1);
  });

  it("scores exact matches higher than prefix matches", () => {
    index.add(
      makeObs({
        id: "obs_exact",
        title: "redis cache",
        narrative: "Set up redis caching layer",
        concepts: ["redis"],
        facts: ["Added redis"],
        files: ["src/redis.ts"],
      }),
    );
    index.add(
      makeObs({
        id: "obs_prefix",
        title: "redistool handler",
        narrative: "Set up redistool for ops",
        concepts: ["redistool"],
        facts: ["Added redistool"],
        files: ["src/redistool.ts"],
      }),
    );
    const results = index.search("redis");
    const exact = results.find((r) => r.obsId === "obs_exact");
    const prefix = results.find((r) => r.obsId === "obs_prefix");
    expect(exact).toBeDefined();
    expect(prefix).toBeDefined();
    expect(exact!.score).toBeGreaterThanOrEqual(prefix!.score);
  });

  it("never writes merged prefix frequencies back into the index", () => {
    index.add(makeObs({ id: "a", title: "quartzite" }));
    index.add(makeObs({ id: "b", title: "quartzite quartzone quartzone" }));
    index.add(makeObs({ id: "c", title: "quartzone" }), "memory");
    const before = index.serialize();
    const exact = index.search("quartzite");
    const hits = index.search("quartz");
    expect(hits.map(hit => hit.obsId).sort()).toEqual(["a", "b", "c"]);
    expect(index.search("quartz", 5, "memory")).toEqual(hits.filter(hit => hit.obsId === "c"));
    expect(index.search("quartzite")).toEqual(exact);
    expect(index.serialize()).toBe(before);

    index.remove("b");
    index.remove("c");
    const [literal] = index.search("quartzite");
    expect(index.search("quartz")).toEqual([{ ...literal, score: literal.score / 2 }]);
    index.add(makeObs({ id: "a", title: "granite" }));
    expect(index.search("quartz")).toEqual([]);
  });

  it("streams disjoint literal and prefix hits with the same scores and ties as a filtered search", () => {
    for (let i = 0; i < 60; i++) {
      index.add(makeObs({
        id: "ticket_" + i,
        narrative: ["comet", "cometary", "comet cometary", "cometary cometside"][i % 4],
      }));
    }
    const reference = index.search("comet", 60, "all", () => true);
    expect(new Set(reference.map(hit => hit.obsId)).size).toBe(60);
    for (const k of [1, 3, 11, 30, 59, 60]) {
      expect(index.search("comet", k)).toEqual(reference.slice(0, k));
    }
    const seen: string[] = [];
    const kept = index.search("comet", 5, "all", id => {
      seen.push(id);
      return id.endsWith("1");
    });
    expect(kept).toEqual(reference.filter(hit => hit.obsId.endsWith("1")).slice(0, 5));
    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);
  });

  it("keeps a rare completion below equally long literal hits in a skewed corpus", () => {
    for (let i = 0; i < 20; i++) {
      index.add(makeObs({ id: "exact" + i, narrative: "port" }));
    }
    index.add(makeObs({ id: "other", narrative: "portico" }));
    const hits = index.search("port", 21);
    expect(hits.at(-1)?.obsId).toBe("other");
    expect(hits[0].score).toBeGreaterThan(hits[20].score);
    expect(SearchIndex.deserialize(index.serialize()).search("port", 21)).toEqual(hits);
  });

  it("does not enumerate the vocabulary again after a single edit", () => {
    index.add(makeObs({ title: "configparser" }));
    expect(index.search("configp")).toHaveLength(1);
    const keys = vi.spyOn(index["invertedIndex"], "keys");
    try {
      index.add(makeObs({ title: "configloader" }));
      expect(index.search("configp")).toHaveLength(0);
      expect(index.search("configl")).toHaveLength(1);
      expect(keys).not.toHaveBeenCalled();
    } finally {
      keys.mockRestore();
    }
  });

  it("keeps prefix ranking and scope identical to a rebuilt index across page splits and deletions", () => {
    const add = (i: number) => {
      const title = "zzprefix" + String((i * 509) % 1201).padStart(4, "0");
      index.add(makeObs({ id: "doc" + i, title }), "memory", i % 2 ? "ui" : "api");
    };
    const verify = (count: number) => {
      const rebuilt = SearchIndex.deserialize(index.serialize());
      const hits = index.search("zzprefix", 1500);
      expect(hits).toHaveLength(count);
      expect(hits).toEqual(rebuilt.search("zzprefix", 1500));
      expect(index.search("zzprefix0", 17, "memory", index.scopeFilter("ui"))).toEqual(
        rebuilt.search("zzprefix0", 17, "memory", rebuilt.scopeFilter("ui")),
      );
    };
    for (let i = 0; i < 600; i++) add(i);
    verify(600);
    for (let i = 600; i < 1200; i++) add(i);
    verify(1200);
    for (let i = 0; i < 1000; i++) index.remove("doc" + i);
    index.add(makeObs({ id: "doc1000", title: "replacement" }), "memory", "api");
    verify(199);
    const snapshot = SearchIndex.deserialize(index.serialize());
    index.clear();
    verify(0);
    add(3);
    verify(1);
    index.restoreFrom(snapshot);
    verify(199);
  });

  it("scores partial terms by distinct matching documents across layers", () => {
    index.add(makeObs({ id: "a", narrative: "portico portrait" }), "memory");
    index.add(makeObs({ id: "b", narrative: "portrait garden" }), "memory");
    index.add(makeObs({ id: "c", narrative: "portrait window" }));
    const hits = index.search("port");
    expect(hits).toHaveLength(3);
    expect(hits[0].score).toBeGreaterThan(0);
    expect(hits[0].score).toBeCloseTo(hits[1].score);
    expect(index.search("port", 2, "memory")).toEqual(hits.filter((h) => h.obsId !== "c"));
    index.remove("a");
    expect(index.search("port").map((hit) => hit.obsId)).toEqual(["b", "c"]);
  });

  it("keeps early ties and late winners after filtering without loading losing rows twice", () => {
    for (let i = 0; i < 120; i++) {
      const title = "cobalt ".repeat(1 + Math.floor(i / 10));
      index.add(makeObs({ id: "doc" + i, title }));
    }
    const allowed = (id: string) => Number(id.slice(3)) % 3 !== 0;
    const all = index.search("cobalt", Infinity, "all", allowed);
    expect(all.slice(0, 3).map(hit => hit.obsId)).toEqual(["doc110", "doc112", "doc113"]);
    const reads = vi.spyOn(index["entries"], "get");
    try {
      const first = index.search("cobalt", 3, "all", allowed);
      expect(first).toEqual(all.slice(0, 3));
      // One scoring read per match plus a session lookup for each returned hit.
      expect(reads.mock.calls.length).toBeLessThanOrEqual(index.size + first.length);
    } finally {
      reads.mockRestore();
    }
    for (const limit of [0, 1, 7, 40, 81, 2.5, -1]) {
      expect(index.search("cobalt", limit, "all", allowed)).toEqual(all.slice(0, limit));
    }
  });

  it("respects limit", () => {
    for (let i = 0; i < 30; i++) {
      index.add(makeObs({ id: `obs_${i}`, title: `auth feature ${i}` }));
    }
    expect(index.search("auth", 5).length).toBe(5);
  });

  it("does not let multiple prefix variants outweigh an exact term", () => {
    const common = { title: "", subtitle: "", concepts: [], facts: [], files: [] };
    index.add(makeObs({ ...common, id: "exact", narrative: "redis alpha beta gamma" }));
    index.add(makeObs({ ...common, id: "prefix", narrative: "redistool redisproxy rediscache redisserver" }));
    const hits = index.search("redis");
    expect(hits.map((hit) => hit.obsId)).toEqual(["exact", "prefix"]);
    expect(hits[0].score).toBeGreaterThan(hits[1].score);
  });

  it("does not add prefix bonuses to a document already matching the exact term", () => {
    const common = { title: "", subtitle: "", concepts: [], facts: [], files: [] };
    index.add(makeObs({ ...common, id: "exact", narrative: "redis alpha beta gamma" }));
    index.add(makeObs({ ...common, id: "other", narrative: "redistool redisproxy rediscache redisserver" }));
    const before = index.search("redis").find((hit) => hit.obsId === "exact")!.score;
    index.add(makeObs({ ...common, id: "exact", narrative: "redis redismonitor redislogger redisclient" }));
    const after = index.search("redis").find((hit) => hit.obsId === "exact")!.score;
    expect(after).toBeCloseTo(before);
    expect(SearchIndex.deserialize(index.serialize()).search("redis")).toEqual(index.search("redis"));
  });

  it("clears the index", () => {
    index.add(makeObs());
    index.clear();
    expect(index.size).toBe(0);
    expect(index.search("auth")).toEqual([]);
  });

  // Regression coverage: deleted docs must not keep occupying result
  // slots after remove(). Without remove(), a limit-capped search can
  // return fewer live results than requested because the slot is held
  // by a doc that no longer exists in storage.
  describe("remove", () => {
    it("drops a removed doc from search results", () => {
      index.add(makeObs({ id: "obs_a", title: "jose for JWT" }));
      index.add(
        makeObs({ id: "obs_b", title: "JWT tokens expire after 30 minutes" }),
      );
      expect(index.search("jose jwt", 1)[0].obsId).toBe("obs_a");

      index.remove("obs_a");

      // With limit=1, the survivor must now surface instead of getting
      // masked by the deleted doc's slot.
      const after = index.search("jose jwt", 1);
      expect(after).toHaveLength(1);
      expect(after[0].obsId).toBe("obs_b");
      expect(index.size).toBe(1);
    });

    it("is a no-op for unknown ids", () => {
      index.add(makeObs({ id: "obs_a" }));
      expect(() => index.remove("does_not_exist")).not.toThrow();
      expect(index.size).toBe(1);
      expect(index.search("auth")).toHaveLength(1);
    });

    it("cleans up empty posting lists and the prefix cache", () => {
      index.add(
        makeObs({
          id: "obs_a",
          concepts: ["unique_concept_xyz"],
        }),
      );
      index.add(makeObs({ id: "obs_b", title: "completely different" }));
      expect(index.search("unique_")).toHaveLength(1);

      index.remove("obs_a");

      expect(index.search("unique_concept_xyz")).toEqual([]);
      expect(index.search("unique_")).toEqual([]);
    });

    it("keeps scoring consistent after add/remove/add cycles", () => {
      // totalDocLength bookkeeping desync would skew BM25 normalization
      // (docLen / avgDocLen). Round-trip add → remove → re-add and
      // confirm size + retrievability hold.
      const obs = makeObs({ id: "obs_a" });
      index.add(obs);
      expect(index.size).toBe(1);
      index.remove("obs_a");
      expect(index.size).toBe(0);
      index.add(obs);
      expect(index.size).toBe(1);
      expect(index.search("auth")[0].obsId).toBe("obs_a");
    });

    it("survives serialize/deserialize after removes", () => {
      index.add(makeObs({ id: "obs_a", title: "alpha doc" }));
      index.add(makeObs({ id: "obs_b", title: "beta doc" }));
      index.remove("obs_a");

      const restored = SearchIndex.deserialize(index.serialize());
      expect(restored.size).toBe(1);
      expect(restored.search("alpha")).toEqual([]);
      expect(restored.search("beta")).toHaveLength(1);
    });
  });

  it("returns empty for empty query", () => {
    index.add(makeObs());
    expect(index.search("")).toEqual([]);
  });

  it("searches across multiple fields", () => {
    index.add(
      makeObs({ id: "obs_file", title: "something", files: ["auth.ts"] }),
    );
    expect(index.search("auth").length).toBe(1);
  });

  it("does not let question words match otherwise unrelated documents", () => {
    index.add(makeObs({ id: "obs_decoy", narrative: "Where can I find the instructions you gave me" }));
    index.add(makeObs({ id: "obs_key", narrative: "Terraform credentials for deployment" }));

    expect(index.search("Where can I see the Terraform credentials").map((r) => r.obsId)).toEqual(["obs_key"]);
    expect(index.search("where").map((r) => r.obsId)).toEqual(["obs_decoy"]);
  });

  it("retains acronyms and falls back to literal terms for all-stopword queries", () => {
    index.add(makeObs({ id: "obs_policy", narrative: "IT policy" }));
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from" }));

    expect(index.search("how do I find IT", 1)[0]?.obsId).toBe("obs_policy");
    expect(index.search("who are we and where are we from", 1)[0]?.obsId).toBe("obs_phrase");
  });

  it("normalizes Unicode casing consistently between queries and documents", () => {
    index.add(makeObs({ id: "obs_city", narrative: "İstanbul" }));

    expect(index.search("İstanbul").map((r) => r.obsId)).toEqual(["obs_city"]);
  });

  it("falls back to literal terms when an all-stopword query ends with a period", () => {
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from?" }));

    expect(index.search("who are we and where are we from.").map((r) => r.obsId)).toEqual(["obs_phrase"]);
  });

  it("retains acronyms followed by sentence punctuation", () => {
    index.add(makeObs({ id: "obs_policy", narrative: "IT policy" }));

    expect(index.search("Where can I find support for IT.").map((r) => r.obsId)).toEqual(["obs_policy"]);
  });

  it("ignores punctuation-only keywords in an all-stopword query", () => {
    index.add(makeObs({ id: "obs_phrase", narrative: "who are we and where are we from" }));

    expect(index.search("who are we .. where are we from ..")).toEqual(
      index.search("who are we where are we from"),
    );
    expect(index.search("who are we .. where are we from ..").map((r) => r.obsId)).toEqual(["obs_phrase"]);
  });

  it("keeps literal terms when only one keyword would remain", () => {
    index.add(makeObs({ id: "obs_command", narrative: "Schedule a job with at" }));

    expect(index.search("How do I use at?").map((r) => r.obsId)).toEqual(["obs_command"]);
  });

  it("does not let question words outrank a single matching keyword", () => {
    index.add(makeObs({ id: "obs_decoy", narrative: "where is the" }));
    index.add(makeObs({ id: "obs_dashboard", narrative: "dashboard" }));

    expect(index.search("Where is the dashboard?").map((r) => r.obsId)).toEqual(["obs_dashboard"]);
  });

  it("handles multiple query terms", () => {
    index.add(
      makeObs({
        id: "obs_both",
        title: "redis cache",
        narrative: "Set up redis and cache layer",
        concepts: ["redis", "cache"],
        facts: ["Added caching"],
        files: ["src/cache.ts"],
      }),
    );
    index.add(
      makeObs({
        id: "obs_one",
        title: "redis only",
        narrative: "Set up redis connection",
        concepts: ["redis"],
        facts: ["Added redis"],
        files: ["src/redis.ts"],
      }),
    );
    const results = index.search("redis cache");
    expect(results[0].obsId).toBe("obs_both");
    expect(results[0].score).toBeGreaterThan(results[1].score);
  });

  it("indexes and finds non-ASCII (Greek) text", () => {
    index.add(
      makeObs({
        id: "obs_greek",
        title: "Προβολή μνήμης",
        narrative: "Δοκιμάζουμε αναζήτηση σε ελληνικά",
        concepts: ["δοκιμή", "μνήμη"],
      }),
    );
    const results = index.search("μνήμη");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_greek");
  });

  it("tokenizes mixed ASCII and non-ASCII (Greek) queries", () => {
    index.add(
      makeObs({
        id: "obs_mixed",
        title: "JWT middleware ρύθμιση",
        narrative: "Configured JWT with ελληνικά σχόλια",
        concepts: ["auth", "jwt", "ρύθμιση"],
      }),
    );
    const results = index.search("JWT ρύθμιση");
    expect(results.length).toBe(1);
    expect(results[0].obsId).toBe("obs_mixed");
  });

  it("segments Chinese (Han) text into words", () => {
    index.add(
      makeObs({
        id: "obs_zh",
        title: "项目记忆存储",
        narrative: "我们正在测试中文分词",
        concepts: ["项目", "记忆"],
      }),
    );
    const results = index.search("项目");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_zh");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("segments Japanese (kana + kanji) text into words", () => {
    index.add(
      makeObs({
        id: "obs_ja",
        title: "プロジェクト記憶",
        narrative: "日本語の分かち書きをテストしています",
        concepts: ["プロジェクト", "記憶"],
      }),
    );
    const results = index.search("プロジェクト");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_ja");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("segments Korean (Hangul) syllable blocks into words", () => {
    index.add(
      makeObs({
        id: "obs_ko",
        title: "프로젝트 메모리 저장소",
        narrative: "한국어 검색을 테스트합니다",
        concepts: ["프로젝트", "메모리"],
      }),
    );
    const results = index.search("메모리");
    expect(results.length).toBeGreaterThan(0);
    const hit = results.find((r) => r.obsId === "obs_ko");
    expect(hit).toBeDefined();
    expect(hit!.score).toBeGreaterThan(0);
  });

  it("preserves source order across mixed CJK and non-CJK runs", () => {
    expect(segmentCjk("hello 项目 world")).toEqual(["hello", "项目", "world"]);
    expect(segmentCjk("abc 메모리 def 项目 ghi")).toEqual([
      "abc",
      "메모리",
      "def",
      "项目",
      "ghi",
    ]);
    expect(segmentCjk("leading 项目")).toEqual(["leading", "项目"]);
    expect(segmentCjk("项目 trailing")).toEqual(["项目", "trailing"]);
  });

  it("segments adjacent Han, kana and Hangul in source order", () => {
    expect(segmentCjk("项目메모리测试")).toEqual(["项目", "메모리", "测试"]);
    expect(segmentCjk("日本語メモ메모리")).toEqual([
      ...segmentCjk("日本語メモ"),
      "메모리",
    ]);
    expect(segmentCjk("𠮷한")).toEqual(["𠮷", "한"]);
    expect(segmentCjk("项目ㅁ测试")).toEqual(["项目", "ㅁ", "测试"]);
  });

  it.each([
    ["项目메모리", ["项目", "메모리"]],
    ["메모리项目", ["메모리", "项目"]],
    ["项目메모리测试", ["项目", "메모리", "测试"]],
    ["日本語メモ메모리", ["日本語", "메모리"]],
    ["메모리日本語のメモ", ["메모리", "日本語", "メモ"]],
    ["日한", ["日", "한"]],
    ["한メ", ["한", "メ"]],
    ["ㅁ日", ["ㅁ", "ᄆ", "日"]],
  ])("finds a memory titled %s by each script", (title, queries) => {
    index.add(
      makeObs({
        id: "note",
        title,
        subtitle: "",
        narrative: "",
        facts: [],
        concepts: [],
        files: [],
      }),
      "memory",
    );

    for (const query of queries) {
      expect(index.search(query).map(({ obsId }) => obsId), query).toEqual(["note"]);
    }
    expect(index.search("不存在")).toEqual([]);
  });

  it("keeps single-character CJK terms without indexing other one-letter words", () => {
    index.add(makeObs({ title: "日 한 メ x" }));
    for (const query of ["日", "한", "メ"]) {
      expect(index.search(query).map(({ obsId }) => obsId), query).toEqual(["obs_1"]);
    }
    expect(index.search("x")).toEqual([]);
  });

  it("keeps single-character CJK terms when selecting query keywords", () => {
    index.add(makeObs({ title: "日한" }));
    expect(index.search("alpha beta gamma delta 日").map(({ obsId }) => obsId)).toEqual(["obs_1"]);
  });

  it("does not let single-character CJK terms trigger keyword selection", () => {
    index.add(makeObs({ id: "literal", title: "the who" }));
    index.add(makeObs({ id: "cjk", title: "日" }));
    expect(index.search("the who is 日").map(({ obsId }) => obsId).sort()).toEqual(["cjk", "literal"]);
  });

  it("indexes source.userPrompt so the user's own CJK words are searchable", () => {
    index.add(
      makeObs({
        id: "obs_zh_prompt",
        source: {
          hookType: "prompt_submit",
          originalBytes: 64,
          truncated: false,
          userPrompt: "登录之后总是超时，帮我修复登录超时的问题",
        },
      }),
    );
    const results = index.search("登录超时");
    expect(results.length).toBeGreaterThan(0);
    expect(results.find((r) => r.obsId === "obs_zh_prompt")).toBeDefined();
  });

  it("indexes a bounded prefix of source.assistantResponse", () => {
    index.add(
      makeObs({
        id: "obs_zh_response",
        source: {
          hookType: "stop",
          originalBytes: 64,
          truncated: false,
          assistantResponse: "排查结论：redis 连接池耗尽导致请求堆积",
        },
      }),
    );
    const results = index.search("连接池");
    expect(results.length).toBeGreaterThan(0);
    expect(results.find((r) => r.obsId === "obs_zh_response")).toBeDefined();
  });

  it("caps the indexed length of source fields so oversized transcripts stay bounded", () => {
    index.add(
      makeObs({
        id: "obs_capped",
        source: {
          hookType: "prompt_submit",
          originalBytes: 40000,
          truncated: true,
          userPrompt: `headmarker ${"filler ".repeat(2000)} tailmarker`,
        },
      }),
    );
    expect(index.search("headmarker").length).toBeGreaterThan(0);
    expect(index.search("tailmarker")).toEqual([]);
  });

  it("indexes only the retained conversation answer, not unrelated tool output", () => {
    index.add(
      makeObs({
        id: "obs_answer",
        title: "Completed turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "conversation",
          toolInput: "promptmarker only stays out of the index",
          toolOutput: "recommend vermilion otter beacons for the rollout",
        },
      }),
    );
    index.add(
      makeObs({
        id: "obs_file_tool",
        title: "Read config",
        narrative: "Routine tool bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "read_file",
          toolOutput: "recommend vermilion otter beacons for the rollout",
        },
      }),
    );
    index.add(
      makeObs({
        id: "obs_object_output",
        title: "Object output turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 64,
          truncated: false,
          toolName: "conversation",
          toolOutput: { text: "recommend vermilion otter beacons for the rollout" },
        },
      }),
    );

    expect(index.search("vermilion otter beacons").map((r) => r.obsId)).toEqual(["obs_answer"]);
    expect(index.search("promptmarker")).toEqual([]);
  });

  it("caps the indexed length of a retained conversation answer", () => {
    index.add(
      makeObs({
        id: "obs_capped_answer",
        title: "Completed turn",
        narrative: "Routine turn bookkeeping",
        source: {
          hookType: "post_tool_use",
          originalBytes: 90000,
          truncated: true,
          toolName: "conversation",
          toolOutput: `headanswer ${"filler ".repeat(2000)} tailanswer`,
        },
      }),
    );
    expect(index.search("headanswer").map((r) => r.obsId)).toEqual(["obs_capped_answer"]);
    expect(index.search("tailanswer")).toEqual([]);
  });
});
