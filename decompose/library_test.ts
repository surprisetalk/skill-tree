import { assert, assertEquals, assertThrows } from "@std/assert";
import { check, coverage, decode, type Plan } from "./library.ts";

const HERE = new URL(".", import.meta.url).pathname;
const TEXT = Deno.readTextFileSync(`${HERE}library.json`);

// Both runs start here, so that they overlap with the tests below.
const run = (file: string) =>
  new Deno.Command(Deno.execPath(), {
    args: ["run", "--cached-only", "--allow-read", `${HERE}${file}`],
  }).output();
const LISTED = run("library.ts"), VIEWED = run("viewer.ts");

const REAL = check(decode(TEXT)).plans;
const routeOf = (p: Plan): string[][] =>
  p.cases.map((c) => [...p.first, ...c.steps].map((s) => s.move.atom.id));

type Json = {
  // deno-lint-ignore no-explicit-any
  things: any;
  // deno-lint-ignore no-explicit-any
  skills: any[];
};
// The real library after one edit, less the whole skills that it cannot touch,
// and their steps: solving each of them again would slow every test with each new
// trade.
// NOTE: What is left has problems of its own, such as a thing whose users are
// gone, so a test looks for the one problem that it means. A test of "on no
// route" takes the full library. A new step that makes a shortcut for a step
// which it shares no thing with goes unseen; the test of the real library sees
// it. Alternative: check all of it each time. Then the suite takes over 10 s.
const touches = (p: Plan): string[] => [
  p.whole.id,
  ...[...p.first, ...p.cases.flatMap((c) => c.steps)].flatMap(({ move }) =>
    move.plan ? touches(move.plan) : [move.atom.id]
  ),
];
const edited = (edit: (l: Json) => void): string => {
  const l: Json = JSON.parse(TEXT);
  const was = new Map(l.skills.map((s) => [s.id, JSON.stringify(s)]));
  edit(l);
  const now = new Map(l.skills.map((s) => [s.id, JSON.stringify(s)]));
  const changed = (id: string) => was.get(id) !== now.get(id);
  const far = new Set(
    REAL.filter((p) => !touches(p).some(changed)).map((p) => p.whole.id),
  );
  const near = new Set(
    REAL.filter((p) => !far.has(p.whole.id)).flatMap(touches),
  );
  for (const p of REAL) {
    if (!far.has(p.whole.id)) continue;
    for (const id of touches(p)) if (!near.has(id)) far.add(id);
  }
  // A step for any thing works on the edited one too.
  for (const s of l.skills) {
    if (/^[A-Z]$/.test(Object.keys(s.makes ?? {})[0])) far.delete(s.id);
  }
  // Another skill may now do the work of an edited one, with the steps before it.
  const wanted = new Set<string>();
  const names = (s: Json["skills"][0]) =>
    [s.given, s.makes].flatMap((side) => Object.keys(side ?? {}));
  for (const s of l.skills) {
    if (changed(s.id)) { for (const n of names(s)) wanted.add(n); }
  }
  for (const [id, text] of was) {
    if (changed(id)) { for (const n of names(JSON.parse(text))) wanted.add(n); }
  }
  for (const s of l.skills) {
    if (names(s).some((n) => wanted.has(n))) far.delete(s.id);
  }
  for (let size = -1; size !== wanted.size;) {
    size = wanted.size;
    for (const s of l.skills) {
      if (!s.costs || !Object.keys(s.makes ?? {}).some((n) => wanted.has(n))) {
        continue;
      }
      far.delete(s.id);
      for (const n of names(s)) wanted.add(n);
    }
  }
  l.skills = l.skills.filter((s) => !far.has(s.id));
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
  const p = (text === TEXT ? REAL : check(decode(text)).plans)
    .find((p) => p.whole.id === id);
  assert(p, `no plan for ${id}`);
  return routeOf(p);
};

Deno.test("library: the real one is tidy, and each whole skill has steps", async () => {
  const { stdout, stderr, code } = await LISTED;
  assertEquals(new TextDecoder().decode(stderr), "");
  assertEquals(code, 0);
  assert(new TextDecoder().decode(stdout).includes("Bake a loaf from flour"));
});

Deno.test("library: its skills cover 80% of the Common Core standards", () => {
  for (const [name, c] of Object.entries(coverage(decode(TEXT)))) {
    assert(
      c.missing.length <= 0.2 * c.all,
      `expected skills for 80% of ${c.all} ${name} standards, received none for ${c.missing.length}. Write skills for some of: ${
        c.missing.join(", ")
      }`,
    );
  }
});

Deno.test("library: a code that is no standard stops the count", () => {
  for (const code of ["4.NF.Z.9", "4.NF.B.3", "W.4.1", "L.4.1.a"]) {
    assertThrows(
      () =>
        coverage(decode(edited((l) => {
          skill(l, "bake-bread").covers = [code];
        }))),
      Error,
      `received ${code}`,
    );
  }
});

Deno.test("viewer: each link of the page leads to a section", async () => {
  const { stdout, stderr, code } = await VIEWED;
  assertEquals(new TextDecoder().decode(stderr), "");
  assertEquals(code, 0);
  const html = new TextDecoder().decode(stdout);
  const all = (re: RegExp) => [...html.matchAll(re)].map((m) => m[1]);
  const ids = all(/<section id="([^"]+)"/g),
    { things, skills } = JSON.parse(TEXT);
  // One more for the big picture.
  assertEquals(ids.length, skills.length + Object.keys(things).length + 1);
  // The map shows each whole skill once.
  const map = html.match(/<div id="map"[^]*?<\/div><!--map-->/)![0];
  assertEquals(
    [...map.matchAll(/ href="#([^"]+)"/g)].map((m) => m[1]).sort(),
    REAL.map((p) => p.whole.id).sort(),
  );
  // The big picture shows each whole skill and each thing once.
  const picture = html.match(/<section id="picture"[^]*?<!--picture-->/)![0];
  assertEquals(
    [...picture.matchAll(/ data-id="([^"]+)"/g)].map((m) => m[1]).sort(),
    [
      ...REAL.map((p) => p.whole.id),
      ...Object.keys(things).map((t) => `thing-${t}`),
    ].sort(),
  );
  const missing = new Set(all(/ href="#([^"]+)"/g)).difference(new Set(ids));
  assertEquals([...missing], []);
  assert(!/undefined|NaN|\[object/.test(html));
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
  const p = REAL.find((p) => p.whole.id === "fix-a-circuit")!;
  assertEquals(p.cases.length, 3);
  const all = [.99, .98, .95, .9, .9, .98, .99, .99].reduce((a, b) => a * b);
  assertEquals(p.success.toFixed(6), all.toFixed(6));
  assertEquals(p.practice, 20 + 60 + 120 + 240 + 20 + 120 + 300 + 45 + 10 + 2);
});

const UNTIDY: [string, (l: Json) => void, string][] = [
  [
    "a missing step",
    (l) => drop(l, "knead-dough"),
    'bake-bread: no route at {"F":450}',
  ],
  [
    "a case that no skill serves",
    (l) => {
      l.things.circuit.fault = [...l.things.circuit.fault, "water"];
      skill(l, "fix-a-circuit").given.circuit.fault.push("water");
    },
    "fix-a-circuit: no route when it starts with circuit.fault water",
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
    (l) => skill(l, "locate-fault").with.circuit.fault_age_min = [5, 30],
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
          with: { paper: {} },
          makes: { [`peg${i}`]: { set: "yes" } },
          costs: { success: .9, minutes: 1 },
          practice_minutes: 5,
        });
      }
      l.skills.push({
        id: "set-all",
        title: "Set each peg",
        field: "food",
        with: { paper: {} },
        makes: Object.fromEntries(
          Array.from({ length: 17 }, (_, i) => [`peg${i}`, { set: "yes" }]),
        ),
      });
    },
    "set-all: expected a route to",
  ],
  [
    "too many cases",
    (l) => {
      const marks = Array.from({ length: 7 }, (_, i) => `m${i}`);
      l.things.paper.mark = marks;
      skill(l, "locate-fault").tells = { circuit: ["fault"], paper: ["mark"] };
      skill(l, "locate-fault").with.paper = {};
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
        given: { grain: { g: 540, stones: [1, null] } },
        with: { kitchen_tools: {}, strainer: { hole_mm: [0, .5] } },
        makes: { flour: { g: 450, grain_mm: [0, .5] } },
        costs: { success: .9, minutes: 1 },
        practice_minutes: 5,
      }),
    "meal-to-parts: not atomic, since pick-stones > mill-wheat > sift-flour",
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
    "a new state that keeps the old count of wrong steps",
    (l) => delete skill(l, "weave-ends").makes.swatch.steps_wrong,
    "weave-ends: sets the state of swatch and keeps the steps_wrong",
  ],
  [
    "a `you` that grew too big",
    (l) => {
      for (let i = 0; i < 18; i++) l.things.you[`act${i}`] = ["done"];
    },
    "you: expected at most 18 properties of you",
  ],
  [
    "a step that wipes out an earlier fault",
    (l) => delete skill(l, "hover-in-water").given.you.steps_wrong,
    "hover-in-water: wipes out the steps_wrong of the step that set you.dive",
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
      skill(l, "power-up").with = {
        wheel: {},
        tape: {},
        glass_jar: {},
        dish: {},
        ruler: {},
      },
    "power-up: expected at most 6 things that an atomic skill needs, received 7",
  ],
];
for (const [name, edit, want] of UNTIDY) {
  Deno.test(`library: fails on ${name}`, () => {
    const { problems } = check(decode(edited(edit)));
    assert(problems.some((p) => p.startsWith(want)), problems.join("\n"));
  });
}

Deno.test("library: fails on a skill on no route", () => {
  // Two whole skills are enough, and the rest take seconds to plan.
  const l: Json = JSON.parse(TEXT);
  l.skills = l.skills.filter((s) =>
    !("field" in s) || ["sketch-a-plot", "survey-a-plot"].includes(s.id)
  );
  const flagged = () =>
    check(decode(JSON.stringify(l))).problems.some((p) =>
      p.startsWith("tape-sides: on no route")
    );
  assert(!flagged());
  drop(l, "sketch-a-plot");
  assert(flagged());
});

Deno.test("library: a step loses what it does not keep", () => {
  // Planing to a thickness spoils a smooth face, so the smoothing comes after.
  const oil = stepsOf(TEXT, "oil-a-board")[0];
  assert(
    oil.indexOf("plane-to-thickness") < oil.indexOf("smooth-with-plane"),
    oil.join(),
  );
  // Planing also takes off the line, so sawing to that line has no route.
  const text = edited((l) => {
    skill(l, "crosscut").given.board.surface = "smooth";
    skill(l, "knife-line").with.board.surface = "oiled";
  });
  assert(
    check(decode(text)).problems.some((p) =>
      p.startsWith("cut-to-size: no route")
    ),
  );
});

Deno.test("library: a given runs out", () => {
  const { problems } = check(decode(edited((l) => {
    skill(l, "make-a-stool").given.sandpaper.count = 3;
    skill(l, "bake-bread").given.flour.g = "F-20";
  })));
  // Smoothing takes 3 sheets, and the edges take 1.
  for (const id of ["make-a-stool", "bake-bread"]) {
    assert(
      problems.some((p) => p.startsWith(`${id}: no route`)),
      problems.join("\n"),
    );
  }
  const uses = REAL.find((p) => p.whole.id === "wheat-to-bread")!.uses;
  assertEquals(uses.get("grain g"), 540);
});

Deno.test("library: two of a kind take twice the time, and the same practice", () => {
  const p = REAL.find((p) => p.whole.id === "glue-a-panel")!;
  // 2 × flatten 20, 2 × square 8, match 10, glue 6, wait 45, unclamp 3.
  assertEquals(p.minutes, 40 + 16 + 10 + 6 + 3);
  assertEquals(p.least, p.minutes + 45);
  assertEquals(
    p.success.toFixed(6),
    (.85 ** 4 * .8 * .9 * .97).toFixed(6),
  );
  assertEquals(p.practice, 600 + 360 + 300 + 60 + 10);
});

Deno.test("library: a size of the goal sets the size of each step", () => {
  // A leg cut for another height does not fit.
  const { problems } = check(decode(edited((l) => {
    skill(l, "list-cuts").makes.measurements.leg_mm = "H-30";
  })));
  assert(
    problems.some((p) => p.startsWith("make-a-stool: no route")),
    problems.join("\n"),
  );
  const p = REAL.find((p) => p.whole.id === "cut-to-size")!;
  const saw = p.cases[0].steps.at(-1)!.move;
  assertEquals(saw.atom.id, "crosscut");
  assertEquals(saw.makes[0].props.get("long_mm"), { lo: 349, hi: 351 });
});

// A small library: [id, minutes, skill], and a whole skill has 0 minutes.
// deno-lint-ignore no-explicit-any
type Small = [string, number, any][];
const small = (things: Json["things"], skills: Small) =>
  check(decode(JSON.stringify({
    things,
    skills: skills.map(([id, minutes, s]) => ({
      id,
      title: id,
      ...s,
      ...minutes
        ? {
          costs: {
            success: .9,
            [
              Object.keys(s.makes ?? {}).some((n) => things[n]?.min)
                ? "per_min"
                : "minutes"
            ]: minutes,
          },
          practice_minutes: 1,
        }
        : { field: "food" },
    })),
  })));
const LAMP = { lamp: { fault: ["a", "b"], lit: ["yes"] } };
const FIX: Small = [
  ["look", 1, { with: { lamp: {} }, tells: { lamp: ["fault"] } }],
  ["fix-a", 1, {
    given: { lamp: { fault: "a" } },
    makes: { lamp: { lit: "yes" } },
  }],
  ["fix-b", 1, {
    given: { lamp: { fault: "b" } },
    makes: { lamp: { lit: "yes" } },
  }],
];
const NO_ROUTE: [string, Json["things"], Small][] = [
  ["one wheel makes one cart", { body: {}, wheel: {}, cart: {} }, [
    ["w", 0, {
      given: { body: { count: 2 }, wheel: {} },
      makes: { cart: { count: 2 } },
    }],
    ["build", 1, { given: { body: {}, wheel: {} }, makes: { cart: {} } }],
  ]],
  ["the last of three loaves waits too long", {
    dough: {},
    loaf: { poke: ["slow"], place: ["oven"] },
  }, [
    ["w", 0, {
      given: { dough: { count: 3 } },
      makes: { loaf: { count: 3, place: "oven" } },
    }],
    ["proof", 1, {
      given: { dough: {} },
      makes: { loaf: { poke: "slow" } },
    }],
    ["load", 4, {
      given: { loaf: { poke: "slow", poke_age_min: [0, 5] } },
      makes: { loaf: { place: "oven" } },
    }],
  ]],
  // The dip is made 1 minute after the sauce, so it is 4 minutes old when the
  // sauce is ready, and it keeps for 2.
  ["a dip made early goes off while its sauce cools", {
    sauce: { hot: ["yes"] },
    dip: { fresh: ["yes"] },
    plate: {},
  }, [
    ["w", 0, { makes: { plate: {} } }],
    ["cook", 3, { makes: { sauce: { hot: "yes" } } }],
    ["mix", 1, {
      with: { sauce: { hot: "yes", hot_age_min: [1, 1] } },
      makes: { dip: { fresh: "yes" } },
    }],
    ["serve", 1, {
      given: {
        sauce: { hot: "yes", hot_age_min: [6, 8] },
        dip: { fresh: "yes", fresh_age_min: [0, 2] },
      },
      makes: { plate: {} },
    }],
  ]],
  // The look needs both, so case a needs an old f and case b an old h.
  ["one time before the look has to serve each case", {
    ...LAMP,
    f: { f: ["yes"] },
    h: { h: ["yes"] },
  }, [
    ["w", 0, {
      given: { lamp: { fault: ["a", "b"] } },
      makes: { lamp: { lit: "yes" } },
    }],
    ["make-f", 1, { makes: { f: { f: "yes" } } }],
    ["make-h", 1, { makes: { h: { h: "yes" } } }],
    ["look", 1, {
      with: { lamp: {}, f: {}, h: {} },
      tells: { lamp: ["fault"] },
    }],
    ["fix-a", 1, {
      given: { lamp: { fault: "a" } },
      with: {
        f: { f: "yes", f_age_min: [10, null] },
        h: { h: "yes", h_age_min: [0, 2] },
      },
      makes: { lamp: { lit: "yes" } },
    }],
    ["fix-b", 1, {
      given: { lamp: { fault: "b" } },
      with: {
        f: { f: "yes", f_age_min: [0, 2] },
        h: { h: "yes", h_age_min: [10, null] },
      },
      makes: { lamp: { lit: "yes" } },
    }],
  ]],
  // Each step makes the other's output fresh, and the iron never gets old.
  ["two steps that renew each other come to an end", {
    iron: { hot: ["yes"], clean: ["yes"] },
    pad: { warm: ["yes"] },
    joint: {},
  }, [
    ["w", 0, { given: { iron: {} }, makes: { joint: {} } }],
    ["heat", 3, {
      given: { iron: {} },
      makes: { iron: { hot: "yes" }, pad: { warm: "yes" } },
    }],
    ["wipe", 1, {
      given: { iron: { hot: "yes", hot_age_min: [0, 4] } },
      makes: { iron: { clean: "yes" } },
      keeps: { iron: ["hot"] },
    }],
    ["reheat", 2, {
      given: { iron: { clean: "yes", clean_age_min: [0, 4] } },
      makes: { iron: { hot: "yes" } },
    }],
    ["solder", 1, {
      given: {
        iron: {
          hot: "yes",
          clean: "yes",
          hot_age_min: [20, null],
          clean_age_min: [0, 4],
        },
        pad: { warm: "yes" },
      },
      makes: { joint: {} },
    }],
  ]],
  ["each of two lamps has its own fault", LAMP, [
    ["w", 0, {
      given: { lamp: { count: 2, fault: ["a", "b"] } },
      makes: { lamp: { count: 2, lit: "yes" } },
    }],
    ...FIX,
  ]],
  ["a board is not a leg", {
    tree: {},
    board: { len_mm: "number" },
    leg: "board",
  }, [
    ["w", 0, { given: { tree: {} }, makes: { leg: { len_mm: 300 } } }],
    ["mill", 1, { given: { tree: {} }, makes: { board: { len_mm: 300 } } }],
  ]],
  ["a loose line is not on the board", { board: {}, pen: {}, line: {} }, [
    ["w", 0, {
      given: { board: {} },
      with: { pen: {} },
      makes: { board: {}, line: { on: "board" } },
    }],
    ["draw", 1, { with: { pen: {} }, makes: { line: {} } }],
  ]],
  ["a borrowed strap comes back untied", {
    strap: { tied: ["yes"] },
    vein: {},
  }, [
    ["w", 0, { with: { strap: {} }, makes: { vein: {} } }],
    ["tie", 1, { given: { strap: {} }, makes: { strap: { tied: "yes" } } }],
    ["find", 1, { with: { strap: { tied: "yes" } }, makes: { vein: {} } }],
  ]],
  ["what is left of a rod has lost its line", {
    rod: { mm: "number" },
    pen: {},
    peg: {},
    line: {},
    shelf: {},
  }, [
    ["w", 0, {
      given: { rod: { mm: 1000 }, pen: {} },
      makes: { peg: {}, shelf: {} },
    }],
    ["draw", 1, {
      given: { pen: {} },
      with: { rod: { mm: 1000 } },
      makes: { line: { on: "rod" } },
    }],
    ["cut", 1, { given: { rod: { mm: 600 } }, makes: { peg: {} } }],
    ["mount", 1, {
      given: { rod: { mm: 400 }, line: { on: "rod" } },
      with: { peg: {} },
      makes: { shelf: {} },
    }],
  ]],
  ["hot oil is not new oil", {
    oil: { g: "number", hot: ["yes"], clear: ["yes"] },
    chips: {},
    soup: {},
  }, [
    ["w", 0, {
      given: { oil: { g: 20, clear: "yes" } },
      makes: { chips: {}, soup: {} },
    }],
    ["fry", 1, {
      given: { oil: { g: 20 } },
      makes: { oil: { hot: "yes" }, chips: {} },
      keeps: { oil: "rest" },
    }],
    ["boil", 1, {
      given: { oil: { g: 20, clear: "yes" } },
      with: { chips: {} },
      makes: { soup: {} },
    }],
  ]],
  ["a borrowed board comes back with no line on it", {
    board: {},
    line: {},
    note: {},
  }, [
    ["w", 0, { with: { board: {} }, makes: { note: {} } }],
    ["draw", 1, { with: { board: {} }, makes: { line: { on: "board" } } }],
    ["read", 1, {
      with: { board: {}, line: { on: "board" } },
      makes: { note: {} },
    }],
  ]],
];
for (const [name, things, skills] of NO_ROUTE) {
  Deno.test(`library: ${name}`, () => {
    const { plans, problems } = small(things, skills);
    assertEquals(plans.length, 0);
    assert(problems.some((p) => p.startsWith("w: no ")), problems.join("\n"));
  });
}

Deno.test("library: a borrowed thing can be read, marked, and cut to size", () => {
  const steps = (things: Json["things"], skills: Small) => {
    const { plans, problems } = small(things, skills);
    assertEquals(plans.length, 1, problems.join("\n"));
    return plans[0].cases.map((c) =>
      [...plans[0].first, ...c.steps].map((s) => s.move.atom.id).join()
    );
  };
  // Examine someone, and write it down.
  assertEquals(
    steps({ patient: { fever: ["yes", "no"] }, chart: { ok: ["yes"] } }, [
      ["w", 0, {
        with: { patient: { fever: ["yes", "no"] } },
        makes: { chart: { ok: "yes" } },
      }],
      ["look", 1, { with: { patient: {} }, tells: { patient: ["fever"] } }],
      ...["yes", "no"].map((f): Small[0] => [`note-${f}`, 1, {
        with: { patient: { fever: f } },
        makes: { chart: { ok: "yes" } },
      }]),
    ]),
    ["look,note-yes", "look,note-no"],
  );
  const line = {
    with: { board: {} },
    makes: { line: { on: "board", at_mm: 600 } },
  };
  assertEquals(
    steps({ board: {}, line: { at_mm: "number" } }, [
      ["w", 0, line],
      ["draw", 1, line],
    ]),
    ["draw"],
  );
  assertEquals(
    steps({ rod: { mm: "number" }, line: { at_mm: "number" }, peg: {} }, [
      ["w", 0, { given: { rod: { mm: 1000 } }, makes: { peg: {} } }],
      ["draw", 1, {
        with: { rod: {} },
        makes: { line: { on: "rod", at_mm: 600 } },
      }],
      ["cut", 1, {
        given: { rod: { mm: 600 }, line: { on: "rod", at_mm: 600 } },
        makes: { peg: {} },
      }],
    ]),
    ["draw,cut"],
  );
  // A board of 500 to 600 mm does not come back as one of 520.
  const { plans } = small({ board: { len_mm: "number" }, chip: {} }, [
    ["w", 0, {
      with: { board: { len_mm: [500, 600] } },
      makes: { chip: {} },
    }],
    ["saw", 1, {
      given: { board: { len_mm: [500, 600] } },
      makes: { board: { len_mm: 520 }, chip: {} },
    }],
  ]);
  assertEquals(plans.length, 0);
});

Deno.test("library: glue that is too old stays too old after a look at the lamp", () => {
  const lib = (hi: number) =>
    small({ ...LAMP, glue: { mixed: ["yes"] }, jig: {} }, [
      ["w", 0, {
        given: { lamp: { fault: ["a", "b"] } },
        makes: { lamp: { lit: "yes" } },
      }],
      ["mix", 1, { makes: { glue: { mixed: "yes" } } }],
      ["set", 100, {
        with: { glue: { mixed: "yes", mixed_age_min: [0, 5] } },
        makes: { jig: {} },
      }],
      ["look", 1, { with: { lamp: {}, jig: {} }, tells: { lamp: ["fault"] } }],
      ...["a", "b"].map((f): Small[0] => [`fix-${f}`, 1, {
        given: { lamp: { fault: f } },
        with: { glue: { mixed: "yes", mixed_age_min: [0, hi] } },
        makes: { lamp: { lit: "yes" } },
      }]),
    ]).plans.length;
  assertEquals([lib(50), lib(200)], [0, 1]);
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
        "bake-bread: expected makes with at least one thing",
      ],
      [
        (l) => skill(l, "open-clay").makes.clay.floor_mm = [9, 6],
        "open-clay.makes.clay.floor_mm: expected [lowest, highest]",
      ],
      [
        (l) => l.things.grain.weight_g = "number",
        "things.grain: expected either g or weight_g",
      ],
      [
        (l) => skill(l, "mill-wheat").with.flour = {},
        "mill-wheat.makes: expected a thing that `with` does not name",
      ],
      [
        (l) => skill(l, "unclamp").makes.X.count = 2,
        'unclamp.keeps: expected no "rest" and no amount',
      ],
      [
        (l) => skill(l, "wipe-on-oil").keeps.oil = ["g"],
        "wipe-on-oil.keeps: expected a thing in both given and makes",
      ],
      [
        (l) => skill(l, "knife-line").with.board.count = 2,
        "knife-line.line.on: expected one thing, and not several at once",
      ],
      [
        (l) => {
          const s = skill(l, "crosscut");
          s.makes = { line: { on: "board", at_mm: "L±0.5" } };
          delete s.keeps;
        },
        "crosscut.line.on: expected a thing that is there and lies on nothing",
      ],
      [
        (l) => skill(l, "mill-wheat").given.grain.g = "M-400",
        'mill-wheat.given.grain.g: expected an amount above 0 at {"M":250}',
      ],
      [
        (l) => skill(l, "crosscut").makes.board.long_mm = ["2*L", "L+90"],
        'crosscut.makes.board.long_mm: expected a lowest below its highest at {"L":1200}',
      ],
      [
        (l) => skill(l, "unclamp").given = { panel: {} },
        "unclamp.makes: expected a one-letter noun",
      ],
      [
        (l) => skill(l, "judge-clay").with.clay.count = 1.5,
        "judge-clay.with.clay.count: expected a whole number above 0",
      ],
      [
        (l) => skill(l, "crosscut").makes.board.long_mm = "Q±1",
        'crosscut.makes.board.long_mm: expected a size listed in "for", received "Q"',
      ],
      [
        (l) => skill(l, "crosscut").makes.board.long_mm = "L*L",
        "crosscut.makes.board.long_mm: expected a sum",
      ],
    ] as [(l: Json) => void, string][]
  ) {
    assertThrows(() => decode(edited(edit)), Error, want);
  }
});

Deno.test("library: one skill serves several sizes and kinds of thing in one route", () => {
  const speeds = REAL.find((p) => p.whole.id === "drive-across-town")!.cases[0]
    .steps.filter((s) => s.move.atom.id === "hold-lane")
    .map((s) => s.move.makes[0].props.get("speed_kmh"));
  assert(new Set(speeds.map((v) => JSON.stringify(v))).size > 1);
  const lent = (id: string, step: string) =>
    REAL.find((p) => p.whole.id === id)!.cases[0].steps
      .find((s) => s.move.atom.id === step)!.move.with
      .map((p) => p.noun);
  assert(lent("reconcile-account", "match-lines").includes("statement"));
  assert(
    lent("reconcile-receivables", "reconcile-account").includes("subledger"),
  );
  // Nobody starts a mower on a lawn with stones, or trims beside a running one.
  for (const steps of stepsOf(TEXT, "mow-a-lawn")) {
    assert(steps.indexOf("clear-lawn") < steps.indexOf("start-mower"));
    assert(steps.indexOf("stop-mower") < steps.indexOf("trim-fringe"));
  }
  assertEquals(
    stepsOf(TEXT, "bake-bread")[0].filter((s) => s === "light-oven").length,
    1,
  );
});

const DRIVE = {
  road: {},
  drive: {
    min: "number",
    touches: "count",
    fast_s: "number",
    cars_met: "count",
    cars_missed: "count",
    cars_false: "count",
  },
};
const T = { T: [10, 60] };
const steer: Small[0] = ["steer", 10, {
  for: T,
  with: { road: {} },
  makes: { drive: { min: "T", touches: [0, "0.1*T"] } },
}];
const pace: Small[0] = ["pace", 10, {
  for: T,
  with: { road: {} },
  makes: { drive: { min: "T", fast_s: [0, "T"] } },
}];
const both = { min: "T", touches: [0, "0.1*T"], fast_s: [0, "T"] };
const drive = (makes: Json["things"]): Small[0] => [
  "w",
  0,
  { for: T, with: { road: {} }, makes: { drive: makes } },
];
const BOTH: Small[0] = ["both", 10, {
  for: T,
  with: { road: {} },
  makes: { drive: both },
}];

Deno.test("library: mistakes of two stretches never add up to one", () => {
  // Ten minutes of steering, then ten of watching the speed.
  const apart = small(DRIVE, [drive(both), steer, pace]);
  assertEquals(apart.plans, []);
  assert(apart.problems.some((p) => p.startsWith("w: no route")));

  const { plans: [p], problems } = small(DRIVE, [
    drive(both),
    steer,
    pace,
    BOTH,
  ]);
  // Neither part is a stray skill, nor "both" with extra steps.
  assert(!problems.some((p) => /no smaller|on no route|not atomic/.test(p)));
  assertEquals(routeOf(p), [["both"]]);
  // Each part is practice, and no step: 35 minutes are 3.5 times 10.
  assertEquals([p.minutes, p.practice], [35, 3]);
  assertEquals(p.success.toFixed(6), (.9 ** 3.5).toFixed(6));
});

Deno.test("library: each mistake of a list is avoided alone first", () => {
  const without = (edit: (s: Small[0][2]) => void) => {
    const part = structuredClone(pace);
    edit(part[2]);
    return small(DRIVE, [drive(both), steer, part, BOTH]).problems;
  };
  const want = "both: no smaller skill, as long and as strict, avoids fast_s";
  for (
    const problems of [
      small(DRIVE, [drive(both), steer, BOTH]).problems,
      // Looser than the whole, and too short for it.
      without((s) => s.makes.drive.fast_s = [0, "2*T"]),
      without((s) => s.for = { T: [1, 5] }),
      without((s) => s.for = { T: [10, 11] }),
    ]
  ) assert(problems.some((p) => p.startsWith(want)), problems.join("\n"));
});

Deno.test("library: a stretch of one fixed length has parts, and no lump of steps", () => {
  const fixed = (id: string, makes: Json["things"], n = 10): Small[0] => [
    id,
    10,
    { with: { road: {} }, makes: { drive: { min: n, ...makes } } },
  ];
  const lib = (n: number) =>
    small(DRIVE, [
      ["w", 0, fixed("", { touches: 0, fast_s: 0 })[2]],
      fixed("steer", { touches: 0 }),
      fixed("pace", { fast_s: 0 }, n),
      fixed("both", { touches: 0, fast_s: 0 }),
    ]).problems.filter((p) => p.includes("no smaller skill")).length;
  assertEquals([lib(10), lib(5)], [0, 1]);

  const lump = small({ ...DRIVE, car: { place: ["kerb", "street"] } }, [
    ["w", 0, {
      given: { car: { place: "kerb" } },
      makes: { drive: { min: 10, touches: 0 } },
    }],
    ["start", 1, {
      given: { car: { place: "kerb" } },
      makes: { car: { place: "street" } },
    }],
    ["go", 10, {
      with: { car: { place: "street" } },
      makes: { drive: { min: 10, touches: 0 } },
    }],
    ["lump", 10, {
      given: { car: { place: "kerb" } },
      makes: { drive: { min: 10, touches: [0, 1] } },
    }],
  ]).problems;
  assert(lump.some((p) => p.startsWith("lump: not atomic, since start > go")));
});

Deno.test("library: one watch does not mind two toddlers", () => {
  const { problems } = check(decode(edited((l) => {
    skill(l, "mind-a-toddler").given.child.count = 2;
  })));
  assert(
    problems.some((p) => p.startsWith("mind-a-toddler: no route")),
    problems.join("\n"),
  );
});

Deno.test("library: a practice drive meets as many hazards as the real one", () => {
  const { problems } = check(decode(edited((l) => {
    skill(l, "spot-hazards").makes.drive.hazards_met = ["0.01*T", null];
  })));
  assert(
    problems.some((p) => p.includes("as strict, avoids hazards")),
    problems.join("\n"),
  );
});

Deno.test("library: a stretch that a cheat could pass stops the read", () => {
  const event = {
    min: "T",
    cars_met: ["0.5*T", null],
    cars_missed: 0,
    cars_false: [0, "0.1*T"],
  };
  const read = (makes: Json["things"], more: Json["things"] = {}) => () =>
    small(DRIVE, [["w", 10, {
      for: T,
      with: { road: {} },
      makes: { drive: makes },
      ...more,
    }]]);
  read(event)();
  for (
    const [run, want] of [
      [read({ touches: 0 }), "drive.min: expected one number of minutes"],
      [read({ min: "T" }), "expected at least one mistake"],
      // A quiet road, and a driver who brakes for each shadow.
      [read({ min: "T", cars_missed: 0 }), "cars_met as [least, null]"],
      [read({ ...event, cars_missed: [0, "T"] }), "cars_missed below that"],
      [read({ min: "T", cars_false: 0 }), "cars_missed below that"],
      // Fast for each second of the way.
      [read({ min: "T", fast_s: [0, "60*T"] }), "below the whole stretch"],
      [read({ ...event, cars_met: [0, null] }), "expected a mistake, as 0"],
      [
        read({ min: "T", cars_met: ["T", null], cars_missed: 0 }),
        "cars_missed below that",
      ],
      // One slip in 10 minutes is not one slip in an hour.
      [read({ min: "T", touches: [0, 1] }), "a limit that grows with min"],
      [read({ min: "T", touches: [1, "T"] }), "expected a mistake, as 0"],
      // A stretch that a later step carries over would add up after all.
      [
        read(event, { with: { drive: { touches: 0 } }, makes: { road: {} } }),
        "a stretch of time only in makes",
      ],
    ] as [() => void, string][]
  ) assertThrows(run, Error, want);
});

Deno.test("library: steps overlap when neither needs the other", () => {
  // A feeds C and E, B feeds C, and D feeds E.
  const { plans: [p] } = small(
    { a: {}, b: {}, d: {}, c: {}, e: {} },
    [
      ["w", 0, { makes: { c: {}, e: {} } }],
      ["make-a", 10, { makes: { a: {} } }],
      ["make-b", 7, { makes: { b: {} } }],
      ["make-d", 6, { makes: { d: {} } }],
      ["join-c", 1, { with: { a: {} }, given: { b: {} }, makes: { c: {} } }],
      ["join-e", 1, { with: { a: {} }, given: { d: {} }, makes: { e: {} } }],
    ],
  );
  assertEquals([p.minutes, p.least], [25, 11]);

  const at = (id: string) => REAL.find((p) => p.whole.id === id)!;
  const pasta = at("serve-pasta");
  // The sauce takes 40 of these minutes, and the pasta cooks meanwhile.
  assert(pasta.least < pasta.minutes);
  const steps = pasta.cases[0].steps;
  const place = (id: string) => steps.findIndex((s) => s.move.atom.id === id);
  assert(!steps[place("drain-pasta")].after.has(place("mind-a-sauce")));
  assert(steps[place("plate-pasta")].after.has(place("mind-a-sauce")));
});

Deno.test("library: a whole skill is one step of a bigger one", () => {
  const dinner = REAL.find((p) => p.whole.id === "serve-a-roast-dinner")!;
  const steps = dinner.cases[0].steps.map((s) => s.move.atom.id);
  for (const id of ["roast-a-chicken", "roast-potatoes", "cook-carrots"]) {
    assert(steps.includes(id));
  }
  // Nobody has apples here, so a pie is no way to a hot oven.
  assert(steps.includes("light-oven"));

  const last = (things: Json["things"], skills: Small) => {
    const { plans, problems } = small(things, skills);
    return plans.at(-1) ?? problems.join("\n");
  };
  const things = {
    oven: { off: ["yes"] },
    dough: {},
    pie: { hot: ["yes"], cut: ["yes"] },
    pan: { clean: ["yes"] },
  };
  const bake: Small = [
    ["bake", 0, {
      given: { dough: {}, oven: {} },
      makes: { pie: { cut: "yes" }, oven: { off: "yes" } },
    }],
    ["heat", 5, {
      given: { dough: {}, oven: {} },
      makes: { pie: { hot: "yes" }, oven: { off: "yes" } },
    }],
    ["cut", 20, {
      given: { pie: { hot: "yes" } },
      makes: { pie: { cut: "yes" } },
      keeps: { pie: ["hot"] },
    }],
  ];
  const meal = (age: [number, number | null]): Small => [
    bake[0],
    ["meal", 0, {
      given: { dough: {}, oven: {} },
      makes: { pan: { clean: "yes" }, pie: { cut: "yes" } },
    }],
    ...bake.slice(1),
    ["wash", 15, {
      given: { oven: { off: "yes", off_age_min: age } },
      makes: { pan: { clean: "yes" } },
    }],
  ];
  // The oven is free 20 minutes before the pie is cut.
  const p = last(things, meal([0, 2]));
  assert(typeof p !== "string", String(p));
  assertEquals(p.cases[0].steps.map((s) => s.move.atom.id), ["bake", "wash"]);
  assertEquals([p.minutes, p.least], [40, 25]);
  const old = last(things, meal([30, null]));
  assert(typeof old !== "string" && old.least === 50);

  // A whole skill draws its own line, so a board with a line on it is no start.
  const drawn = last({ board: {}, line: {}, y: {}, z: {} }, [
    ["mark-y", 0, { with: { board: {} }, makes: { y: {} } }],
    ["w", 0, { with: { board: {} }, makes: { y: {}, z: {} } }],
    ["draw", 1, { with: { board: {} }, makes: { line: { on: "board" } } }],
    ["cut-y", 10, {
      given: { line: { on: "board" } },
      with: { board: {} },
      makes: { y: {} },
    }],
    ["cut-z", 10, {
      given: { line: { on: "board" } },
      with: { board: {} },
      makes: { z: {} },
    }],
  ]);
  assert(typeof drawn !== "string" && drawn.least === 22);

  const names = (p: ReturnType<typeof last>) =>
    typeof p === "string" ? p : p.cases[0].steps.map((s) => s.move.atom.id);
  // Nobody bakes a pie to heat an oven for toast.
  const hot = { oven: { hot: ["yes"] }, dough: {}, bread: {}, toast: {} };
  assertEquals(
    names(last({ ...hot, pie: {} }, [
      ["pie", 0, {
        given: { dough: {}, oven: {} },
        makes: { pie: {}, oven: { hot: "yes" } },
      }],
      ["toast", 0, {
        given: { dough: {}, bread: {}, oven: {} },
        makes: { toast: {} },
      }],
      ["light", 2, { given: { oven: {} }, makes: { oven: { hot: "yes" } } }],
      ["bake", 60, {
        given: { dough: {} },
        with: { oven: { hot: "yes" } },
        makes: { pie: {} },
      }],
      ["toast-it", 3, {
        given: { bread: {} },
        with: { oven: { hot: "yes" } },
        makes: { toast: {} },
      }],
    ])),
    ["light", "toast-it"],
  );

  // Two toddlers are not one toddler, for a whole skill too.
  const watch = { min: 10, missed_calls: 0 };
  const two = last(
    { toddler: {}, watch: { min: "number", missed_calls: "count" } },
    [
      ["one", 0, { with: { toddler: {} }, makes: { watch } }],
      ["two", 0, { with: { toddler: { count: 2 } }, makes: { watch } }],
      ["mind", 10, { with: { toddler: {} }, makes: { watch } }],
    ],
  );
  assert(typeof two !== "string" && two.whole.id === "one");

  // One sheet of four is one sheet, and a skill for two toddlers minds two.
  const sheet = last(
    { paper: {}, toddler: {}, watch: { min: "number", missed_calls: "count" } },
    [
      ["w", 0, {
        given: { paper: { count: 4 } },
        with: { toddler: { count: 2 } },
        makes: { watch },
      }],
      ["mind", 10, {
        given: { paper: { count: 1 } },
        with: { toddler: { count: 2 } },
        makes: { watch },
      }],
    ],
  );
  assert(typeof sheet !== "string", String(sheet));

  // A search that gives up is a problem of its own skill, and of no other.
  const n = 14;
  const all = Array.from({ length: n }, (_, i) => `t${i}`);
  const many = small(
    {
      m: {},
      never: {},
      ...Object.fromEntries(all.map((t) => [t, { done: ["yes"] }])),
    },
    [
      ["bad", 0, {
        given: Object.fromEntries(all.map((t) => [t, {}])),
        makes: { m: {}, never: {} },
      }],
      ["good", 0, { makes: { m: {} } }],
      ["quick", 1, { makes: { m: {} } }],
      ...all.map((t): Small[0] => [`do-${t}`, 1, {
        given: { [t]: {} },
        makes: { [t]: { done: "yes" } },
      }]),
      ["finish", 1, {
        given: Object.fromEntries(all.map((t) => [t, { done: "yes" }])),
        with: { m: {} },
        makes: { never: {} },
      }],
    ],
  );
  assert(many.plans.some((p) => p.whole.id === "good"));
  assert(many.problems.some((p) => /^bad: .*states/.test(p)));
  assert(!many.problems.some((p) => p.startsWith("good:")));
});

Deno.test("library: steps that share one thing wait for each other", () => {
  const least = (things: Json["things"], skills: Small) => {
    const { plans: [p], problems } = small(things, skills);
    assert(p, problems.join("\n"));
    return p.least;
  };
  // Both cuts need a line in the same place, so the second is drawn later.
  assertEquals(
    least({ board: {}, line: { at_mm: "number" }, y: {}, z: {} }, [
      ["w", 0, { with: { board: {} }, makes: { y: {}, z: {} } }],
      ["draw", 1, {
        for: { N: [1, 8] },
        with: { board: {} },
        makes: { line: { on: "board", at_mm: "N" } },
      }],
      ["cut-y", 10, {
        given: { line: { on: "board", at_mm: 3 } },
        with: { board: {} },
        makes: { y: {} },
      }],
      ["cut-z", 10, {
        given: { line: { on: "board", at_mm: 5 } },
        with: { board: {} },
        makes: { z: {} },
      }],
    ]),
    22,
  );
  // Nobody shaves rods that are melted; two cooks do share their flour.
  const two = (one: Json["things"], other: Json["things"]) =>
    least({ rod: { g: "number" }, y: {}, z: {} }, [
      ["w", 0, {
        given: { rod: { count: 2, g: 6 } },
        makes: { y: {}, z: {} },
      }],
      ["shave", 5, { given: { rod: one }, makes: { y: {} } }],
      ["melt", 5, { given: { rod: other }, makes: { z: {} } }],
    ]);
  assertEquals([two({ g: 1 }, { count: 2 }), two({ g: 1 }, { g: 2 })], [10, 5]);
  // The tip dries out during the first joint.
  assertEquals(
    least({ tip: { wet: ["yes"] }, y: {}, z: {} }, [
      ["w", 0, { makes: { y: {}, z: {} } }],
      ["tin", 1, { makes: { tip: { wet: "yes" } } }],
      ["re-tin", 1, { given: { tip: {} }, makes: { tip: { wet: "yes" } } }],
      ...["y", "z"].map((n, i): Small[0] => [`solder-${n}`, 5, {
        with: {
          tip: { wet: "yes", wet_age_min: [0, 2] },
          ...i ? { y: {} } : {},
        },
        makes: { [n]: {} },
      }]),
    ]),
    12,
  );
});
