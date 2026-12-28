import { describe, expect, it } from "vitest";
import { SearchIndex } from "../src/state/search-index.js";

function addNote(index: SearchIndex, id: string, narrative: string) {
  index.add({
    id, sessionId: id, narrative, timestamp: "2026-01-01T00:00:00Z", type: "discovery",
    title: "", facts: [], concepts: [], files: [], importance: 5,
  });
}

function indexNotes(notes: Record<string, string> = {
  subject: "lighthouse permit",
  context: "many she her with about",
  file: "src/web/about.ts",
  suffix: "hereafter withdrawal",
  framing: "name likely types passed since",
}) {
  const index = new SearchIndex();
  for (const [id, narrative] of Object.entries(notes)) addNote(index, id, narrative);
  return index;
}

describe("question focus in keyword search", () => {
  it("uses the subject of a plain question while preserving the original keyword search", () => {
    const index = indexNotes();
    const question = "How many lighthouse permits did she get";
    expect(index.search(question + "?")).toEqual(index.search("lighthouse permits get"));
    expect(index.search(question + "？")).toEqual(index.search("lighthouse permits get"));
    expect(index.search(question).map(row => row.obsId)).toContain("context");
  });

  it("keeps short questions, literal syntax, paths and acronyms intact", () => {
    const index = indexNotes();
    for (const query of [
      "What about her permit", "How many permits", "Does HER lighthouse permit work",
      'What about "lighthouse" permits', "What about web/about.ts permits",
      "What about lighthouse_permit dates", "What about lighthouse-permit dates",
      "What about 'lighthouse' permits", "What about 's' lighthouse permits",
      "What about Rosa's permit when she moved", "What about Rosa's web/about.ts permit",
    ]) {
      const original = index.search(query);
      expect(original.map(row => row.obsId)).toContain("context");
      expect(index.search(query + "?")).toEqual(original);
    }
  });

  it.each(["'", "’"])("focuses possessive questions with %s and respects scope", apostrophe => {
    const index = indexNotes();
    const question = "How many of Rosa" + apostrophe + "s lighthouse permits were about her?";
    expect(index.search(question)).toEqual(index.search("Rosa lighthouse permits"));
    expect(index.search(question, 5, "all", id => id === "context")).toEqual([]);
    expect(index.search(question.slice(0, -1)).map(row => row.obsId)).toContain("context");
  });

  it("distinguishes question framing from names, likelihood and literal acronyms", () => {
    const index = indexNotes();
    const expected = index.search("lighthouse permit");
    expect(index.search("What is the name of the lighthouse permit?")).toEqual(expected);
    expect(index.search("What would likely permit a lighthouse?")).toEqual(expected);
    expect(index.search("What would a lighthouse permit likely be?")).toEqual(expected);
    expect(index.search("What would a lighthouse be likely to permit?")).toEqual(expected);
    expect(index.search("Which types of lighthouse permits?")).toEqual(expected);
    expect(index.search("How many days have passed since the lighthouse permit?")).toEqual(index.search("days lighthouse permit"));
    for (const q of [
      "What is the name of the permit?", "What is the NAME of the lighthouse permit?",
      "Which lighthouse permit is likely?", "Who changed the lighthouse permit name?",
      "What is the name of the 'lighthouse' permit?",
      "How many tests have passed since the lighthouse permit?",
      "How many days have passed since the lighthouse permit passed?",
      "What is the name of Rosa's lighthouse permit?",
    ]) expect(index.search(q).map(row => row.obsId)).toContain("framing");
  });

  it("ranks the requested fact above a match on a medial adverb", () => {
    const index = indexNotes({
      schedule: "Likely schedule for a lighthouse permit",
      date: "The lighthouse permit expires on May 20.",
    });
    for (const question of [
      "When would the lighthouse permit likely expire?",
      "Would the lighthouse permit likely expire？",
    ]) {
      expect(index.search(question, 1)[0]?.obsId, question).toBe("date");
    }
  });

  it("ranks a detailed expiry date above a short approval prediction", () => {
    const index = indexNotes({
      approval: "Lighthouse permit: approval likely in June",
      expiry: "The lighthouse permit expires on May 20. A renewal requires a signed inspection report, confirmation of insurance, a current site plan and an application fee.",
    });
    const query = "When would the lighthouse permit likely expire?";
    expect(index.search(query, 1)[0]?.obsId).toBe("expiry");
    expect(index.search(query)).toEqual(index.search("When would the lighthouse permit expire?"));
  });

  it("keeps rare hints behind subject matches and available within the requested scope", () => {
    const index = indexNotes({
      flag: "likely is enabled in production",
      schedule: "The rollout starts on Friday",
      other: "The rollout ends on Monday",
    });
    const query = "When would the rollout likely happen?";
    expect(index.search(query, 1)[0]?.obsId).toBe("schedule");
    expect(index.search(query).map(row => row.obsId)).toEqual(["schedule", "other", "flag"]);
    expect(index.search(query, 1, "all", id => id === "flag")[0]?.obsId).toBe("flag");
    expect(index.search(query, 1, "memory")).toEqual([]);
  });

  it("keeps the same subject order when a hint can be skipped at the result limit", () => {
    const index = indexNotes({ first: "Apply today", second: "Likely apply", hint: "Downtime likely" });
    const query = "When would we next likely apply?";
    const subjects = index.search("next apply");
    expect(index.search(query, 1)).toEqual(subjects.slice(0, 1));
    expect(index.search(query, 2)).toEqual(subjects);
    expect(index.search(query, 3).map(row => row.obsId)).toEqual(["first", "second", "hint"]);
    expect(index.search(query, 1, "all", id => id === "hint")[0]).toMatchObject({ obsId: "hint", score: 0 });
  });

  it("distinguishes Mark as a name from the verb in a flag assignment", () => {
    const index = indexNotes({ person: "Mark arrives tomorrow", guess: "The train will likely arrive late" });
    expect(index.search("When would Mark likely arrive?")).toEqual(index.search("When would Mark arrive?"));
  });

  it.each([
    ["Which build would the release team mark likely stable?", "The release team marks build 42 stable after canary checks pass"],
    ["Which records would we archive likely first?", "Archive the invoice records first"],
    ["How many files would they delete likely first？", "Delete three temporary files first"],
    ["What would they label likely ready?", "Label the migration ready after testing"],
  ])("keeps the requested object ahead of predictions and flag notes for %s", (query, subject) => {
    const index = indexNotes({ weather: "Rain is likely tomorrow.", flag: "likely is enabled", subject });
    expect(index.search(query, 1)[0]?.obsId).toBe("subject");
    expect(index.search(query, 1, "all", id => id === "weather")[0]?.score).toBe(0);
  });

  it("distinguishes a requested build from a request about the flag itself", () => {
    const index = indexNotes({
      build: "The release team marks build 42 stable after canary checks pass",
      flag: "Raise likely after the rollout",
    });
    expect(index.search("Which build would the release team mark likely stable?", 1)[0]?.obsId).toBe("build");
    expect(index.search("When would the release team mark likely stable?", 1)[0]?.obsId).toBe("flag");
  });

  it("keeps a probable setting distinct from a named flag in both questions and notes", () => {
    const index = indexNotes({
      cli: "Pass --likely on the command line",
      thermostat: "The thermostat is set to 68 degrees in winter",
      forecast: "The likely setting for the thermostat is 68 degrees",
    });
    for (const question of [
      "What is the likely setting for the thermostat?",
      "What is the likely setting when the thermostat restarts?",
      "What is a likely setting for the thermostat?",
    ]) {
      expect(index.search(question, 2)).toEqual(index.search("setting thermostat", 2));
      expect(index.search(question, 1, "all", id => id !== "forecast")[0]?.obsId).toBe("thermostat");
    }
    expect(index.search("Which likely flag would fail validation?", 1)[0]?.obsId).toBe("cli");
  });

  it("distinguishes the time of an action from its object", () => {
    const index = indexNotes({
      monitoring: "Turn monitoring off at maintenance time",
      policy: "Likely is disabled at 9 PM after the canary passes",
    });
    for (const prefix of ["What time", "Which day", "What date", "What time of day"]) {
      expect(index.search(`${prefix} would we turn likely off?`, 1)[0]?.obsId, prefix).toBe("policy");
    }
    expect(index.search("Which monitoring service would we turn likely off?", 1)[0]?.obsId).toBe("monitoring");
    addNote(index, "policy", "Turn the likely setting off after the canary passes");
    expect(index.search("What time would we turn the likely setting off?", 1)[0]?.obsId).toBe("policy");
  });

  it.each([
    "The release team sets the flags.likely field after canary checks pass",
    "settings.flags.likely",
    "Set likely=true after the canary passes",
    "Set likely true after the canary passes",
    "Set likely to high after the canary passes",
    "The operator sets likely high after the canary passes",
    "The team set likely high after the canary passes",
    "Rosa set likely high after the canary passes",
    "We set likely high after the canary passes",
    "The likely setting for the thermostat is 68. Enable the likely flag.",
    'The rollout config contains {"likely": true}',
    "Pass --likely on the command line",
    "Enable the likely flag after canary checks pass",
  ])("prioritizes flag evidence in %s across filtering and restore", policy => {
    const index = indexNotes({
      weather: "Rain is likely tomorrow.",
      team: "The release team set a true deadline",
      policy,
    });
    const query = "When would the release team set likely true?";
    for (const current of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(current.search(query, 1)[0]?.obsId).toBe("policy");
      expect(current.search(query, 1, "all", id => id !== "policy")[0]?.obsId).toBe("team");
      expect(current.search(query, 1, "all", id => id === "policy")[0]?.obsId).toBe("policy");
      expect(current.search(query, 1, "memory")).toEqual([]);
    }
  });

  it.each([
    "Rain is likely tomorrow.", "We will likely flag this issue", "This flag likely needs testing",
    "The monitor will flag likely spam", "Disable likely errors in the output", "Downtime likely: false alarm",
    "Check src/flags.likely.json and --likely-mode",
    "See config.likely/README.md", "See config.likely\\README.md", "See config.likely/",
    "The likely setting for the thermostat is 68 degrees",
    "The training set likely stable after testing",
    "The network switch likely stable after testing",
  ])("keeps normal BM25 ranking for %s", forecast => {
    const index = indexNotes({ forecast, team: "The release team set a true deadline" });
    expect(index.search("When would the release team set likely true?")).toEqual(index.search("release team set likely true"));
  });

  it("limits qualified identifiers to flag questions and clears their evidence on replacement", () => {
    const query = "When would the release team set likely true?";
    const index = indexNotes({ policy: "settings.flags.likely", team: "The release team set a true deadline" });
    expect(index.search(query, 1)[0]?.obsId).toBe("policy");
    expect(index.search("Which likely flag would fail validation?", 1)[0]?.obsId).toBe("policy");
    expect(index.search("settings.flags.likely", 1)[0]?.obsId).toBe("policy");
    expect(index.search("liked")).toEqual([]);
    addNote(index, "policy", "Rain is likely tomorrow");
    expect(index.search(query, 1)[0]?.obsId).toBe("team");
    index.remove("policy");
    expect(index.search(query).map(row => row.obsId)).toEqual(["team"]);
  });

  it.each([
    ["the team", "set", "high"],
    ["the release team", "mark", "ready"],
    ["our operators", "switch", "low"],
    ["Rosa", "set", "medium"],
    ["the team", "mark", "deprecated"],
    ["the maintainer", "set", "critical"],
  ])("recognizes a flag assignment by %s using %s and %s", (actor, action, value) => {
    const index = indexNotes({
      policy: "Raise likely after canary checks pass",
      meeting: `${actor} meets to review the quarterly release and update everyone on progress.`,
    });
    const query = `When would ${actor} ${action} likely ${value}?`;
    expect(index.search(query, 1)[0]?.obsId).toBe("policy");
    expect(index.search(query, 1, "all", id => id !== "policy")[0]?.obsId).toBe("meeting");
    addNote(index, "generic", "Pass --likely when running the diagnostic");
    addNote(index, "policy", `${action} likely ${value} after canary checks pass`);
    for (const current of [index, SearchIndex.deserialize(index.serialize())]) {
      expect(current.search(query, 1)[0]?.obsId).toBe("policy");
      expect(current.search(query, 1, "all", id => id !== "policy")[0]?.obsId).toBe("generic");
    }
  });

  it.each([
    ["the training set", "change"],
    ["the network switch", "survive"],
    ["our release label", "arrive"],
    ["the archive", "fail"],
  ])("keeps likely secondary when %s is the subject of %s", (subject, verb) => {
    const index = indexNotes({ hint: "likely", subject: `${subject} will ${verb} after the release` });
    const hits = index.search(`When would ${subject} likely ${verb}?`);
    expect(hits[0]?.obsId).toBe("subject");
    expect(hits.find(hit => hit.obsId === "hint")?.score).toBe(0);
  });

  it.each(["switch", "network switch"])("treats likely as an adverb after the subject %s", subject => {
    const index = indexNotes({
      hint: "likely",
      update: "Switch: firmware update likely in June",
      failure: "The switch fails above 85 degrees. The cooling fan must run continuously in the enclosed rack.",
    });
    expect(index.search(`When would the ${subject} likely fail?`, 1)[0]?.obsId).toBe("failure");
  });

  it.each([
    "we most likely apply", "they both likely reply", "the network switch likely comply",
    "we next likely apply", "they then likely reply", "we now likely comply", "we first likely rally",
  ])(
    "keeps the adverb secondary when the verb ends in ly in %s", clause => {
      const index = indexNotes({
        hint: "Downtime likely",
        action: `On June 1 we will ${clause.split(" ").at(-1)} after the project team approves the schedule.`,
      });
      const query = `When would ${clause}?`;
      expect(index.search(query, 1)[0]?.obsId).toBe("action");
      expect(index.search(query)[1]).toMatchObject({ obsId: "hint", score: 0 });
      expect(index.search(query, 1, "all", id => id === "hint")[0]).toMatchObject({ obsId: "hint", score: 0 });
    },
  );

  it("prioritizes the subject when likely follows a pronoun directly", () => {
    const index = indexNotes({
      delays: "Likely airport delays due to fog",
      hotel: "Our hotel is close to the airport",
    });
    for (const clause of ["we likely be", "I likely stay", "they likely end up"]) {
      const query = "How close to the airport would " + clause + "?";
      expect(index.search(query, 1)[0]?.obsId, query).toBe("hotel");
    }
  });

  it("keeps flag-only matches alongside other matches and inside a scope", () => {
    const index = indexNotes({
      flag: "likely is enabled in production",
      schedule: "The rollout starts on Friday",
    });
    for (const query of [
      "When would the rollout set likely true?",
      "During the rollout when would we set likely false?",
      "When would the rollout mark likely active?",
    ]) {
      expect(index.search(query).map(row => row.obsId).sort(), query).toEqual(["flag", "schedule"]);
      expect(index.search(query, 1, "all", id => id === "flag")[0]?.obsId, query).toBe("flag");
      expect(index.search(query, 1, "all", id => id === "schedule")[0]?.obsId, query).toBe("schedule");
    }
    expect(index.search("When would we set likely false?").map(row => row.obsId)).toEqual(["flag"]);
    expect(index.search("rollout set likely true").map(row => row.obsId)).toEqual(["schedule", "flag"]);
    expect(index.search("When would the rollout set likely true?").map(row => row.obsId)).toEqual(["flag", "schedule"]);
  });

  it("prefers a literal flag to a tied stem match regardless of insertion order", () => {
    for (const notes of [{ stem: "liked", other: "liked", flag: "likely" }, { flag: "likely", stem: "liked", other: "liked" }]) {
      const index = indexNotes(notes);
      expect(index.search("When would the team set likely high?", 1)[0]?.obsId).toBe("flag");
    }
  });

  it.each([
    "When would we mark likely active?",
    "When would we set likely active?",
  ])("ranks the named flag above its state for %s", query => {
    const index = indexNotes({
      state: "The rollout is active while production metrics are collected",
      flag: "The rollout policy enables likely after canary checks pass",
    });
    expect(index.search(query, 1)[0]?.obsId).toBe("flag");
  });

  it.each([
    ["When would we consider likely active?", "active"],
    ["When would we deem likely active?", "active"],
    ["When would we switch likely off?", "off"],
    ["When would we set likely high?", "high"],
    ["When would they mark likely ready?", "ready"],
    ["When would they suspend likely temporarily?", "temporarily"],
  ])("ranks the flag above a shorter state-only match for %s", (query, state) => {
    const index = indexNotes({
      rollout: `The rollout is ${state}`,
      flag: "Treat likely as on after canary checks pass.",
    });
    expect(index.search(query, 1)[0]?.obsId).toBe("flag");
    expect(index.search(query, 1, "all", id => id === "rollout")[0]?.obsId).toBe("rollout");
  });

  it("uses the requested state to distinguish policies for the same flag", () => {
    const index = indexNotes({
      rollout: "The rollout is active and the fallback is inactive",
      active: "Treat likely as active after canary checks pass.",
      inactive: "Treat likely as inactive after canary checks fail.",
    });
    for (const state of ["active", "inactive"]) {
      const query = `When would we consider likely ${state}?`;
      expect(index.search(query, 1)[0]?.obsId).toBe(state);
      expect(index.search(query).at(-1)?.obsId).toBe("rollout");
    }
  });

  it.each([
    "When would we disable likely permanently?",
    "When would the team disable likely permanently?",
    "When would they archive likely permanently?",
    "When would I remove likely permanently?",
    "When would we deactivate likely permanently?",
  ])("recognizes the flag before a trailing modifier in %s", query => {
    const index = indexNotes({
      flag: "likely is enabled in production",
      state: "The cache size remains permanently fixed at the configured value in all environments unless the operator changes the project defaults",
      other: "It was permanently removed from service",
    });
    expect(index.search(query, 1)[0]?.obsId).toBe("flag");
    expect(index.search(query, 1, "all", id => id !== "flag")[0]?.obsId).toBe("other");
  });

  it("does not promote a stem collision as a named flag after an index restore", () => {
    const index = indexNotes({
      preference: "I liked it",
      rollout: "The rollout is active",
      policy: "Treat likely as on after canary checks pass.",
    });
    const query = "When would we consider likely active?";
    const restored = SearchIndex.deserialize(index.serialize());
    for (const current of [index, restored]) {
      expect(current.search(query, 1)[0]?.obsId).toBe("policy");
      expect(current.search(query, 1, "all", id => id === "preference")[0]?.obsId).toBe("preference");
    }
  });

  it("keeps the full weight of other words with the same stem as likely", () => {
    const index = indexNotes({ preference: "liked", food: "curry" });
    const query = "What would people who liked curry likely order?";
    expect(index.search(query)).toEqual(index.search(query.replace("likely ", "")));
  });

  it("keeps a literal likely hint even in questions about hypothetical changes", () => {
    const index = indexNotes();
    for (const query of [
      "Which likely flag would fail validation?",
      "Would the likely flag fail validation?",
      "Would likely flag fail validation?",
      "Would likely be a useful branch hint?",
      "What would change the likely branch hint?",
      "Which likely flag would likely fail validation?",
      "What would LIKELY permit a lighthouse?",
      "How would I deploy Likely on staging?",
      "Which lighthouse permit would be likely?",
      "What would the staging URL for Likely be?",
      "What would Likely deploy on staging?",
      "When would we enable the likely flag?",
      "Why would we set likely true?",
      "What would the default value of likely be?",
      "How would the server handle my likely hint?",
      "When would the staging service Likely restart?",
      "Which lighthouse permit would use the field 'likely'?",
    ]) {
      expect(index.search(query).map(row => row.obsId), query).toContain("framing");
    }
  });

  it("keeps longer words that begin with a removable term and respects scope filters", () => {
    const index = indexNotes();
    const results = index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "suffix");
    expect(results.map(row => row.obsId)).toEqual(["suffix"]);
    expect(index.search("What did she say about withdrawal hereafter?", 10, "all", id => id === "context")).toEqual([]);
  });
});
