import { assert, assertEquals, assertThrows } from "@std/assert";
import { check, decode } from "./library.ts";

const HERE = new URL(".", import.meta.url).pathname;
const TEXT = Deno.readTextFileSync(`${HERE}library.json`);

type Json = {
  things: Record<string, Record<string, string[] | "number">>;
  // deno-lint-ignore no-explicit-any
  skills: any[];
};
// The real library after one edit.
const edited = (edit: (l: Json) => void): string => {
  const l: Json = JSON.parse(TEXT);
  edit(l);
  return JSON.stringify(l);
};
const skill = (l: Json, id: string) => {
  const s = l.skills.find((s) => s.id === id);
  assert(s, `no skill ${id} in library.json`);
  return s;
};
const drop = (l: Json, id: string) => {
  skill(l, id);
  l.skills = l.skills.filter((s) => s.id !== id);
};
const stepsOf = (text: string, id: string): string[][] => {
  const p = check(decode(text)).plans.find((p) => p.whole.id === id);
  assert(p, `no plan for ${id}`);
  return p.cases.map((c) => [...p.first, ...c.steps].map((s) => s.atom.id));
};

Deno.test("library: the real one is tidy, and each whole skill has steps", () => {
  const { stdout, stderr, code } = new Deno.Command(Deno.execPath(), {
    args: ["run", "--cached-only", "--allow-read", `${HERE}library.ts`],
  }).outputSync();
  assertEquals(new TextDecoder().decode(stderr), "");
  assertEquals(code, 0);
  assert(new TextDecoder().decode(stdout).includes("Bake a loaf from flour"));
});

Deno.test("library: a loose goal takes the quick method, and an age forces an order", () => {
  assertEquals(stepsOf(TEXT, "sketch-a-plot")[0][0], "tape-sides");
  assert(stepsOf(TEXT, "survey-a-plot")[0].includes("level-station"));
  // One minute of tourniquet does not last from the vein hunt to the tubes.
  const blood = stepsOf(TEXT, "draw-blood")[0];
  assertEquals(blood.filter((s) => s === "tie-tourniquet").length, 2);
  assert(blood.indexOf("end-draw") < blood.indexOf("label-tubes"));
  // Flour is a given, so bread needs no mill.
  assert(!stepsOf(TEXT, "bake-bread")[0].includes("mill-wheat"));
});

Deno.test("library: the chance is the worst case's, and the practice is every case's", () => {
  const p = check(decode(TEXT)).plans.find((p) =>
    p.whole.id === "fix-a-circuit"
  )!;
  assertEquals(p.cases.length, 3);
  const all = [.99, .98, .95, .9, .9, .98, .99].reduce((a, b) => a * b);
  assertEquals(p.success.toFixed(6), all.toFixed(6));
  assertEquals(p.practice, 20 + 60 + 120 + 240 + 20 + 120 + 300 + 45 + 10);
});

const UNTIDY: [string, (l: Json) => void, string][] = [
  [
    "a missing step",
    (l) => drop(l, "knead-dough"),
    "bake-bread: no route when it starts with",
  ],
  [
    "a case that no skill serves",
    (l) => {
      l.things.circuit.fault = [...l.things.circuit.fault, "water"];
      skill(l, "fix-a-circuit").given.circuit.fault.push("water");
    },
    "fix-a-circuit: no route when it starts with breaker.locked no, circuit.fault water",
  ],
  [
    "cases that nobody can tell apart",
    (l) => drop(l, "locate-fault"),
    "fix-a-circuit: no skill that it can reach tells its cases apart by circuit.fault",
  ],
  [
    "a skill that tells the wrong property",
    (l) => skill(l, "locate-fault").tells = { circuit: ["live"] },
    "fix-a-circuit: no skill that it can reach tells its cases apart by circuit.fault",
  ],
  [
    "a skill that tells too late",
    (l) => skill(l, "locate-fault").given.circuit.fault_age_min = [5, 30],
    "fix-a-circuit: no skill that it can reach tells",
  ],
  [
    "a search with too many orders",
    (l) => {
      for (let i = 0; i < 17; i++) {
        l.things[`peg${i}`] = { set: ["yes"] };
        l.skills.push({
          id: `set-${i}`,
          title: `Set peg ${i}`,
          given: { paper: {} },
          makes: { [`peg${i}`]: { set: "yes" } },
          costs: { success: .9, minutes: 1 },
          practice_minutes: 5,
        });
      }
      l.skills.push({
        id: "set-all",
        title: "Set each peg",
        given: { paper: {} },
        makes: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`peg${i}`, { set: "yes" }]),
        ),
      });
    },
    "set-all: expected a route to",
  ],
  [
    "a skill on no route",
    (l) => drop(l, "sketch-a-plot"),
    "tape-sides: on no route",
  ],
  [
    "too many cases",
    (l) => {
      const marks = Array.from({ length: 7 }, (_, i) => `m${i}`);
      l.things.paper.mark = marks;
      skill(l, "locate-fault").tells = { circuit: ["fault"], paper: ["mark"] };
      skill(l, "locate-fault").given.paper = {};
      skill(l, "fix-a-circuit").given.paper = { mark: marks };
      skill(l, "fix-a-circuit").makes.paper = { mark: "m0" };
      for (const m of marks.slice(1)) {
        l.skills.push({
          id: `rub-${m}`,
          title: `Rub out ${m}`,
          given: { paper: { mark: m } },
          makes: { paper: { mark: "m0" } },
          costs: { success: .9, minutes: 1 },
          practice_minutes: 5,
        });
      }
    },
    "fix-a-circuit: expected at most 6 cases in one skill",
  ],
  [
    "a step that other steps already do",
    (l) =>
      l.skills.push({
        id: "meal-to-parts",
        title: "Make parts from meal",
        given: skill(l, "wheat-to-bread").given,
        makes: skill(l, "sift-flour").makes,
        costs: { success: .9, minutes: 1 },
        practice_minutes: 5,
      }),
    "meal-to-parts: not atomic, since clean-wheat > mill-wheat > sift-flour",
  ],
  [
    "a twin",
    (l) => l.skills.push({ ...skill(l, "wedge-clay"), id: "knead-clay" }),
    "knead-clay: the same given and output as wedge-clay",
  ],
  [
    "a tolerance that nobody asks for",
    (l) => {
      l.things.clay.shine_pct = "number";
      skill(l, "cut-off").makes.clay.shine_pct = [0, 5];
    },
    "cut-off: makes clay.shine_pct, which no skill asks for",
  ],
  [
    "a word that nobody uses",
    (l) => (l.things.clay.shape as string[]).push("bowl"),
    'clay.shape: the word "bowl", which no skill uses',
  ],
  [
    "two names for one thing",
    (l) => {
      l.things.tube = {};
      skill(l, "draw-blood").given.tube = {};
    },
    "tube: the same name as tubes",
  ],
  [
    "a given with too many varying properties",
    (l) => {
      const clay = skill(l, "throw-a-cylinder").given.clay;
      for (const p of ["colour", "smell"]) {
        l.things.clay[p] = ["a", "b"];
        clay[p] = ["a", "b"];
      }
    },
    "throw-a-cylinder: expected at most 3 properties with several cases in one given, received 4",
  ],
  [
    "a skill that needs too many things",
    (l) =>
      Object.assign(skill(l, "power-up").given, {
        wheel: {},
        oven: {},
        tape: {},
        paper: {},
        jar: {},
        tin: {},
      }),
    "power-up: expected at most 6 things in the given of an atomic skill, received 8",
  ],
];
for (const [name, edit, want] of UNTIDY) {
  Deno.test(`library: fails on ${name}`, () => {
    const { problems } = check(decode(edited(edit)));
    assert(problems.some((p) => p.startsWith(want)), problems.join("\n"));
  });
}

Deno.test("library: a step spoils what it does not keep", () => {
  // Planing to a thickness spoils a smooth face, so the smoothing comes after.
  const oil = stepsOf(TEXT, "oil-a-board")[0];
  assert(
    oil.indexOf("plane-to-thickness") < oil.indexOf("smooth-with-plane"),
    oil.join(),
  );
  const { problems } = check(
    decode(edited((l) => delete skill(l, "smooth-with-plane").keeps)),
  );
  assert(
    problems.some((p) => p.startsWith("oil-a-board: no route")),
    problems.join("\n"),
  );
});

Deno.test("library: what a step uses up is gone", () => {
  // One board makes a stool, and the same board cannot also be a panel.
  const text = edited((l) => {
    const both = structuredClone(skill(l, "make-a-stool"));
    both.id = "stool-and-panel";
    both.makes = { ...both.makes, ...skill(l, "glue-a-panel").makes };
    Object.assign(both.given, { wood_glue: {}, clamps: {}, scraper: {} });
    l.skills.push(both);
  });
  assert(
    check(decode(text)).problems.some((p) =>
      p.startsWith("stool-and-panel: no route")
    ),
  );
});

Deno.test("library: a skill that only some cases allow leaves a working plan", () => {
  const text = edited((l) => {
    l.things.circuit.reach = ["easy", "hard"];
    skill(l, "fix-a-circuit").given.circuit.reach = ["easy", "hard"];
    l.skills.push({
      ...skill(l, "splice-wire"),
      id: "clip-wire",
      title: "Clip a broken wire that is easy to reach",
      given: {
        circuit: { fault: "break", reach: "easy", live: "no" },
        breaker: { locked: "yes" },
        tools: {},
      },
      costs: { success: .9, minutes: 3 },
    });
  });
  // Nobody tells how easy the reach is, so the plan works for both.
  assertEquals(
    stepsOf(text, "fix-a-circuit"),
    stepsOf(TEXT, "fix-a-circuit"),
  );
});

Deno.test("library: a word, a unit, or a key that is not listed stops the read", () => {
  for (
    const [edit, want] of [
      [
        (l) => skill(l, "cut-off").given.clay.shape = "tube",
        'cut-off.given.clay.shape: expected one of lump, collapsed, ball, centred, opened, cylinder, received "tube"',
      ],
      [
        (l) => l.things.clay.height = "number",
        "things.clay.height: expected a name that ends in a unit",
      ],
      [
        (l) => skill(l, "cut-off").chance = .5,
        "cut-off: expected only the keys",
      ],
      [
        (l) => skill(l, "bake-bread").makes = {},
        "bake-bread.makes: expected at least one thing",
      ],
      [
        (l) => skill(l, "open-clay").makes.clay.floor_mm = [9, 6],
        "open-clay.makes.clay.floor_mm: expected [lowest, highest]",
      ],
    ] as [(l: Json) => void, string][]
  ) {
    assertThrows(() => decode(edited(edit)), Error, want);
  }
});
