// The library of testable skills. A skill is a function from things to things;
// library.json holds them, and this file finds the steps of each whole skill.
//   deno run --allow-read decompose/library.ts
//
// NOTE: A skill with no `costs` is whole: its steps, chance, and minutes are
// searched, not stored. A skill with `costs` is atomic. Alternative: store the
// steps. Then a step and its reason drift apart.
// NOTE: A route is a straight line that passes or fails. "Within two tries" is
// one skill with one chance, and a failed state is one more case of a given.
// Alternative: retries. A count of tries then starts again at each one.

type Val = { words: string[] } | { lo: number; hi: number };
// Keyed "arm.site"; the key "arm" says that the thing is there.
type Box = Map<string, Val>;
type Whole = { id: string; title: string; given: Box; makes: Box };
type Atom = Whole & {
  // The minutes since a property was set, keyed as in Box.
  ages: Map<string, { lo: number; hi: number }>;
  // The properties whose value the skill finds out, and does not change.
  tells: string[];
  // The properties that it leaves alone on a thing that it changes.
  keeps: string[];
  // The given things that are gone afterwards: flour in a dough.
  usesUp: string[];
  success: number;
  minutes: number;
  practice: number;
  tips: string[];
};
export type Library = {
  things: Map<string, Map<string, string[] | "number">>;
  wholes: Whole[];
  atoms: Atom[];
};
type State = { box: Box; ages: Map<string, number> };
type Step = { atom: Atom; wait: number };
type Case = { when: Box; steps: Step[] };
export type Plan = {
  whole: Whole;
  // The steps before the cases part, up to the skill that tells them apart.
  first: Step[];
  cases: Case[];
  success: number;
  minutes: number;
  practice: number;
};

// NOTE: These limits keep a skill small enough to test by hand, and the search
// small enough to run in the pre-commit hook. Taylor asked for a failure, not a
// warning. Alternative: raise a limit when a skill hits it. Split the skill
// first, or add a skill that tidies the given into one state.
const LIMITS = {
  "properties with several cases in one given": 3,
  "cases in one skill": 6,
  "steps in one route": 18,
  "things in the given of an atomic skill": 6,
  "properties in the given of an atomic skill": 8,
  "things made by one skill": 3,
  "properties of one thing": 9,
  "words for one property": 8,
  "tips on one skill": 4,
};
const UNITS = ["mm", "cm", "g", "c", "s", "pct", "x", "mohm", "kg"];
const MAX_STATES = 50_000;
const AGE = "_age_min";

// ---------- decode ----------

const PATH = new URL("./library.json", import.meta.url).pathname;

export function decode(text: string): Library {
  const fail = (at: string, want: string, got: unknown): never => {
    throw new Error(
      `${PATH}: ${at}: expected ${want}, received ${
        JSON.stringify(got)?.slice(0, 120)
      }. Fix that entry.`,
    );
  };
  const record = (at: string, v: unknown): Record<string, unknown> =>
    typeof v === "object" && v !== null && !Array.isArray(v)
      ? v as Record<string, unknown>
      : fail(at, "an object", v);
  const string = (at: string, v: unknown): string =>
    typeof v === "string" && v.trim() === v && v !== ""
      ? v
      : fail(at, "text with no outer spaces", v);
  const strings = (at: string, v: unknown): string[] => {
    if (!Array.isArray(v) || !v.length) return fail(at, "a list of text", v);
    const out = v.map((x) => string(at, x));
    return new Set(out).size === out.length ? out : fail(at, "no repeat", v);
  };
  const number = (at: string, v: unknown, lo: number, hi: number): number =>
    typeof v === "number" && v >= lo && v <= hi
      ? v
      : fail(at, `a number from ${lo} to ${hi}`, v);
  const range = (at: string, v: unknown) =>
    Array.isArray(v) && v.length === 2 &&
      v.every((x) => Number.isFinite(x)) && v[0] <= v[1]
      ? { lo: v[0] as number, hi: v[1] as number }
      : fail(at, "[lowest, highest]", v);
  const keys = (at: string, r: Record<string, unknown>, ok: string[]) => {
    for (const k of Object.keys(r)) {
      if (!ok.includes(k)) fail(at, `only the keys ${ok.join(", ")}`, k);
    }
  };

  const name = (at: string, v: string): string =>
    /^[a-z][a-z0-9_]*$/.test(v) ? v : fail(at, "a name in lowercase_words", v);
  const json = (): unknown => {
    try {
      return JSON.parse(text);
    } catch (e) {
      return fail(
        "the file",
        `JSON (${(e as Error).message})`,
        "a syntax error",
      );
    }
  };
  const root = record("the file", json());
  keys("the file", root, ["things", "skills"]);
  const things: Library["things"] = new Map();
  for (const [t, ps] of Object.entries(record("things", root.things))) {
    name("things", t);
    const props = new Map<string, string[] | "number">();
    for (const [p, v] of Object.entries(record(t, ps))) {
      const at = `things.${t}.${p}`;
      name(at, p);
      if (p.endsWith(AGE)) fail(at, `no ${AGE}: each property has an age`, p);
      if (v === "number" && !UNITS.includes(p.split("_").at(-1)!)) {
        fail(at, `a name that ends in a unit (${UNITS.join(", ")})`, p);
      }
      props.set(p, v === "number" ? v : strings(at, v));
    }
    things.set(t, props);
  }
  const box = (at: string, v: unknown, ages: Atom["ages"] | null): Box => {
    const out: Box = new Map();
    for (const [t, ps] of Object.entries(record(at, v))) {
      const props = things.get(t) ?? fail(at, "a thing listed in things", t);
      out.set(t, { words: ["here"] });
      for (const [p, x] of Object.entries(record(`${at}.${t}`, ps))) {
        const here = `${at}.${t}.${p}`;
        if (p.endsWith(AGE)) {
          const of = p.slice(0, -AGE.length);
          if (!ages || !props.has(of)) {
            fail(here, "an age only in the given of an atomic skill", p);
          }
          ages!.set(`${t}.${of}`, range(here, x));
          continue;
        }
        const type = props.get(p) ??
          fail(here, `a property listed in things.${t}`, p);
        if (type === "number") {
          out.set(`${t}.${p}`, range(here, x));
          continue;
        }
        const words = typeof x === "string" ? [x] : strings(here, x);
        for (const w of words) {
          if (!type.includes(w)) fail(here, `one of ${type.join(", ")}`, w);
        }
        // In the order of the list, so that twins look alike.
        out.set(`${t}.${p}`, { words: type.filter((w) => words.includes(w)) });
      }
    }
    return out.size ? out : fail(at, "at least one thing", v);
  };

  // "arm.site" for each property in { "arm": ["site"] }.
  const listed = (at: string, v: unknown, among: object): string[] => {
    const out = Object.entries(record(at, v)).flatMap(([t, ps]) =>
      strings(`${at}.${t}`, ps).map((p) =>
        things.get(t)?.has(p) && Object.hasOwn(among, t)
          ? `${t}.${p}`
          : fail(at, "a listed property of a thing in the skill", `${t}.${p}`)
      )
    );
    return out.length ? out : fail(at, "at least one thing", v);
  };

  const wholes: Whole[] = [], atoms: Atom[] = [];
  const ids = new Set<string>();
  if (!Array.isArray(root.skills)) fail("skills", "a list", root.skills);
  for (const v of root.skills as unknown[]) {
    const r = record("a skill", v);
    const id = string("a skill's id", r.id);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || ids.has(id)) {
      fail(id, "a new id in lowercase-with-hyphens", id);
    }
    ids.add(id);
    const title = string(`${id}.title`, r.title);
    if (r.costs === undefined) {
      keys(id, r, ["id", "title", "given", "makes"]);
      wholes.push({
        id,
        title,
        given: box(`${id}.given`, r.given, null),
        makes: box(`${id}.makes`, r.makes, null),
      });
      continue;
    }
    keys(id, r, [
      "id",
      "title",
      "given",
      "makes",
      "tells",
      "keeps",
      "uses_up",
      "costs",
      "practice_minutes",
      "tips",
    ]);
    if ((r.makes === undefined) === (r.tells === undefined)) {
      fail(id, "either makes or tells", Object.keys(r));
    }
    const costs = record(`${id}.costs`, r.costs);
    keys(`${id}.costs`, costs, ["success", "minutes"]);
    const ages: Atom["ages"] = new Map();
    atoms.push({
      id,
      title,
      given: box(`${id}.given`, r.given, ages),
      ages,
      makes: r.makes === undefined
        ? new Map()
        : box(`${id}.makes`, r.makes, null),
      tells: r.tells === undefined
        ? []
        : listed(`${id}.tells`, r.tells, r.given as object),
      keeps: r.keeps === undefined
        ? []
        : listed(`${id}.keeps`, r.keeps, r.makes as object ?? {}),
      usesUp: r.uses_up === undefined
        ? []
        : strings(`${id}.uses_up`, r.uses_up).map((t) =>
          Object.hasOwn(r.given as object, t) &&
            !Object.hasOwn(r.makes as object ?? {}, t)
            ? t
            : fail(`${id}.uses_up`, "a given thing that it does not make", t)
        ),
      success: number(`${id}.costs.success`, costs.success, 0.01, 1),
      minutes: number(`${id}.costs.minutes`, costs.minutes, 0.01, 1440),
      practice: number(
        `${id}.practice_minutes`,
        r.practice_minutes,
        1,
        1_000_000,
      ),
      tips: r.tips === undefined ? [] : strings(`${id}.tips`, r.tips),
    });
  }
  return { things, wholes, atoms };
}

// ---------- boxes ----------

const within = (a: Val, b: Val): boolean =>
  "words" in a
    ? "words" in b && a.words.every((w) => b.words.includes(w))
    : "lo" in b && a.lo >= b.lo && a.hi <= b.hi;

const fits = (have: Box, want: Box): boolean =>
  [...want].every(([k, w]) => {
    const h = have.get(k);
    return h !== undefined && within(h, w);
  });

// The part of `box` that `by` accepts, and the pieces that it does not.
// NOTE: Subtract, as Elm does to find a missing case branch. Alternative: list
// each case. Ten properties of four words each have a million.
function cut(box: Box, by: Box): { hit: Box; rest: Box[] } {
  const hit = new Map(box), rest: Box[] = [];
  for (const [k, b] of by) {
    const a = hit.get(k);
    if (!a) continue;
    const outside: Val[] = [];
    if ("words" in a && "words" in b) {
      const no = a.words.filter((w) => !b.words.includes(w));
      if (no.length) outside.push({ words: no });
      hit.set(k, { words: a.words.filter((w) => b.words.includes(w)) });
    } else if ("lo" in a && "lo" in b) {
      if (a.lo < b.lo) outside.push({ lo: a.lo, hi: b.lo });
      if (a.hi > b.hi) outside.push({ lo: b.hi, hi: a.hi });
      hit.set(k, { lo: Math.max(a.lo, b.lo), hi: Math.min(a.hi, b.hi) });
    }
    const inside = hit.get(k)!;
    for (const v of outside) rest.push(new Map(hit).set(k, v));
    hit.set(k, inside);
  }
  return { hit, rest };
}

// One case from inside a box, by the properties that `keys` holds.
const sample = (box: Box, keys: string[]): Box =>
  new Map([...box].map(([k, v]): [string, Val] => {
    if (!keys.includes(k)) return [k, v];
    if ("words" in v) return [k, { words: [v.words[0]] }];
    const mid = (v.lo + v.hi) / 2;
    return [k, { lo: mid, hi: mid }];
  }));

const say = (box: Box): string =>
  [...box].filter(([k]) => k.includes(".")).map(([k, v]) =>
    `${k} ${"words" in v ? v.words.join(" or ") : `${v.lo} to ${v.hi}`}`
  ).join(", ") || "anything";

// ---------- search ----------

const round = (n: number) => Math.round(n * 1000) / 1000;

function after(state: State, { atom, wait }: Step): State {
  const pass = wait + atom.minutes;
  const ages = new Map([...state.ages].map(([k, a]) => [k, round(a + pass)]));
  const box = new Map(state.box);
  // NOTE: A skill that changes a thing forgets each property of it that its
  // given, makes, and keeps do not name: planing to a thickness spoils a smooth
  // face. Alternative: let a skill list what it spoils. An author who forgets
  // one then gets a wrong route; here they get no route.
  for (const k of box.keys()) {
    const thing = k.split(".")[0];
    if (
      atom.usesUp.includes(thing) ||
      (k !== thing && atom.makes.has(thing) && !atom.given.has(k) &&
        !atom.keeps.includes(k))
    ) {
      box.delete(k);
      ages.delete(k);
    }
  }
  for (const [k, v] of atom.makes) {
    box.set(k, v);
    ages.set(k, 0);
  }
  return { box, ages };
}

// The quickest route from a state to a goal, or null.
// NOTE: A wait comes just before the step that needs it. Alternative: a wait at
// any minute. It finds a roast dinner, whose potatoes must start late, but it
// has a state per minute. This one reports "no route" there, never a bad one.
// NOTE: No step runs only to restart an age, so an oven that starts on, for a
// time that nobody knows, gives no route. Alternative: allow it. The bread
// search then passes MAX_STATES.
// NOTE: Quickest wins. Alternative: the best chance. It picks the slow method
// each time that a quick one is good enough.
function route(atoms: Atom[], start: State, goal: Box): Step[] | null {
  // Only the atoms that lead to the goal: a lamp never needs clay.
  const wanted = new Set(goal.keys());
  const useful = new Set<Atom>();
  for (let grew = true; grew;) {
    grew = false;
    for (const a of atoms) {
      if (useful.has(a) || ![...a.makes.keys()].some((k) => wanted.has(k))) {
        continue;
      }
      useful.add(a);
      for (const k of [...a.given.keys(), ...a.ages.keys()]) wanted.add(k);
      grew = true;
    }
  }
  // An age above the highest that a skill accepts is just "too old".
  const oldest = new Map<string, number>();
  for (const a of useful) {
    for (const [k, r] of a.ages) {
      oldest.set(k, Math.max(oldest.get(k) ?? 0, r.hi));
    }
  }
  const tidy = (s: State): State => ({
    box: s.box,
    ages: new Map(
      [...s.ages].filter(([k]) => oldest.has(k)).map((
        [k, a],
      ) => [k, Math.min(a, oldest.get(k)! + 1)]),
    ),
  });
  const key = (s: State) =>
    [...s.box].map(([k, v]) => `${k}=${JSON.stringify(v)}`).sort().join() +
    "|" + [...s.ages].map(([k, a]) => `${k}=${a}`).sort().join();
  type Node = { time: number; state: State; steps: Step[] };
  const queue: Node[] = [{ time: 0, state: tidy(start), steps: [] }];
  const seen = new Set<string>();
  // A binary heap: the quickest node first, then the shortest.
  const before = (a: Node, b: Node) =>
    a.time < b.time || (a.time === b.time && a.steps.length < b.steps.length);
  const push = (n: Node) => {
    let i = queue.push(n) - 1;
    for (let up = (i - 1) >> 1; i && before(n, queue[up]); up = (i - 1) >> 1) {
      queue[i] = queue[up];
      i = up;
    }
    queue[i] = n;
  };
  const pop = (): Node | undefined => {
    const top = queue[0], last = queue.pop();
    if (!last || !queue.length) return last;
    let i = 0;
    for (let kid = 1; kid < queue.length; kid = 2 * i + 1) {
      if (kid + 1 < queue.length && before(queue[kid + 1], queue[kid])) kid++;
      if (!before(queue[kid], last)) break;
      queue[i] = queue[kid];
      i = kid;
    }
    queue[i] = last;
    return top;
  };
  for (let node = pop(); node; node = pop()) {
    const k = key(node.state);
    if (seen.has(k)) continue;
    seen.add(k);
    if (seen.size > MAX_STATES) {
      throw new Error(
        `expected a route to ${
          say(goal)
        } within ${MAX_STATES} states, received none after ${seen.size}. The skills around it leave too many orders open; split the whole skill in two.`,
      );
    }
    if (fits(node.state.box, goal)) return node.steps;
    for (const atom of useful) {
      if (!fits(node.state.box, atom.given)) continue;
      // A step changes something: a dough in its jar does not go in again.
      if (fits(node.state.box, atom.makes)) continue;
      let wait = 0;
      for (const [p, r] of atom.ages) {
        wait = Math.max(wait, r.lo - (node.state.ages.get(p) ?? NaN));
      }
      wait = round(wait);
      // An age that nobody knows (NaN) fits nothing.
      if (
        ![...atom.ages].every(([p, r]) =>
          round(node.state.ages.get(p)! + wait) <= r.hi
        )
      ) continue;
      const step = { atom, wait };
      const next: Node = {
        time: round(node.time + wait + atom.minutes),
        state: tidy(after(node.state, step)),
        steps: [...node.steps, step],
      };
      if (seen.has(key(next.state))) continue;
      push(next);
    }
  }
  return null;
}

// The start boxes from which these steps reach the goal.
function accepts(steps: Step[], goal: Box): Box {
  const need = new Map(goal);
  for (const { atom } of steps.toReversed()) {
    for (const k of atom.makes.keys()) need.delete(k);
    for (const [k, v] of atom.given) {
      const n = need.get(k);
      need.set(
        k,
        n ? cut(new Map([[k, v]]), new Map([[k, n]])).hit.get(k)! : v,
      );
    }
  }
  return need;
}

// A route for each case of a state, where someone can tell only `told` apart.
// `gap` is a case that no route serves.
function cover(
  atoms: Atom[],
  state: State,
  goal: Box,
  told: string[],
): { cases: Case[]; gap: Box | null } {
  const cases: Case[] = [];
  const pieces = [state.box];
  for (let piece = pieces.pop(); piece; piece = pieces.pop()) {
    let steps = route(atoms, { ...state, box: piece }, goal);
    if (!steps) {
      const one = sample(piece, told);
      steps = route(atoms, { ...state, box: one }, goal);
      if (!steps) return { cases, gap: one };
    }
    const { hit, rest } = cut(piece, accepts(steps, goal));
    cases.push({ when: hit, steps });
    pieces.push(...rest);
    if (cases.length > LIMITS["cases in one skill"]) break;
  }
  return { cases, gap: null };
}

const chance = (steps: Step[]) => steps.reduce((p, s) => p * s.atom.success, 1);
const minutes = (steps: Step[]) =>
  steps.reduce((m, s) => m + s.wait + s.atom.minutes, 0);

// The steps of a whole skill, or the reason that it has none.
// NOTE: The chance is the worst case's, never the average: an average of 50%
// can hide "always fixes a break, never a short". Alternative: weigh the cases.
// Nobody knows the weights.
export function plan(atoms: Atom[], whole: Whole): Plan | string {
  const makers = atoms.filter((a) => !a.tells.length);
  const start: State = { box: whole.given, ages: new Map() };
  const done = (first: Step[], cases: Case[]): Plan => ({
    whole,
    first,
    cases,
    success: chance(first) * Math.min(...cases.map((c) => chance(c.steps))),
    minutes: minutes(first) + Math.max(...cases.map((c) => minutes(c.steps))),
    practice: [
      ...new Set(
        [...first, ...cases.flatMap((c) => c.steps)].map((s) => s.atom),
      ),
    ].reduce((n, a) => n + a.practice, 0),
  });
  const steps = route(makers, start, whole.makes);
  if (steps) return done([], [{ when: whole.given, steps }]);
  const tellers = atoms.filter((a) => a.tells.length)
    .sort((a, b) => a.minutes - b.minutes);
  // NOTE: One teller, as early as its given allows. Alternative: a teller at
  // each point of a route. It serves a step whose output varies, and no skill
  // has one yet; "no route" reports it.
  const told: Box = new Map([["told", { words: ["yes"] }]]);
  for (const teller of tellers) {
    const way = route(
      [...makers, { ...teller, makes: told }],
      start,
      told,
    );
    if (!way) continue;
    const first = [
      ...way.slice(0, -1),
      { atom: teller, wait: way.at(-1)!.wait },
    ];
    const state = first.reduce(after, start);
    const { cases, gap } = cover(makers, state, whole.makes, teller.tells);
    if (!gap) return done(first, cases);
  }
  // Nothing works: say which case fails, or what nobody can tell apart.
  const { cases, gap } = cover(makers, start, whole.makes, [
    ...whole.given.keys(),
  ]);
  if (gap) {
    return `no route when it starts with ${
      say(gap)
    }. Add the missing skill, or narrow the given. A step forgets what it does not keep, and a property that is there from the start has an unknown age`;
  }
  const parts = [...whole.given].filter(([k, v]) =>
    cases.some((c) => !within(v, c.when.get(k)!))
  ).map(([k]) => k);
  return `no skill that it can reach tells its cases apart by ${
    parts.join(", ")
  }. Add one with "tells", or give it what that skill needs`;
}

// ---------- tidiness ----------

export function check(lib: Library): { plans: Plan[]; problems: string[] } {
  const problems: string[] = [];
  const limit = (what: keyof typeof LIMITS, at: string, n: number) => {
    if (n > LIMITS[what]) {
      problems.push(
        `${at}: expected at most ${LIMITS[what]} ${what}, received ${n}`,
      );
    }
  };
  const all = [...lib.wholes, ...lib.atoms];
  const count = (b: Box, dot: boolean) =>
    [...b.keys()].filter((k) => k.includes(".") === dot).length;

  // A search that gives up is one more problem, so the others still show.
  const attempt = <T>(at: string, search: () => T): T | null => {
    try {
      return search();
    } catch (e) {
      problems.push(`${at}: ${(e as Error).message}`);
      return null;
    }
  };

  const plans: Plan[] = [];
  for (const w of lib.wholes) {
    const p = attempt(w.id, () => plan(lib.atoms, w));
    if (p === null) continue;
    if (typeof p === "string") {
      problems.push(`${w.id}: ${p}`);
      continue;
    }
    plans.push(p);
    limit("cases in one skill", w.id, p.cases.length);
    limit(
      "steps in one route",
      w.id,
      p.first.length + Math.max(...p.cases.map((c) => c.steps.length)),
    );
  }

  for (const s of all) {
    limit(
      "properties with several cases in one given",
      s.id,
      [...s.given.values()].filter((v) => "words" in v && v.words.length > 1)
        .length,
    );
    limit("things made by one skill", s.id, count(s.makes, false));
    if (s.makes.size && fits(s.given, s.makes)) {
      problems.push(`${s.id}: makes nothing that its given does not hold`);
    }
  }
  const same = new Map<string, string>();
  const onRoute = new Set(
    plans.flatMap((p) => [...p.first, ...p.cases.flatMap((c) => c.steps)])
      .map((s) => s.atom),
  );
  for (const a of lib.atoms) {
    limit(
      "things in the given of an atomic skill",
      a.id,
      count(a.given, false),
    );
    limit(
      "properties in the given of an atomic skill",
      a.id,
      count(a.given, true),
    );
    limit("tips on one skill", a.id, a.tips.length);
    const k = JSON.stringify([
      [...a.given].sort(),
      [...a.ages].sort(),
      [...a.makes].sort(),
      a.tells.toSorted(),
      a.keeps.toSorted(),
      a.usesUp.toSorted(),
    ]);
    const twin = same.get(k);
    if (twin) problems.push(`${a.id}: the same given and output as ${twin}`);
    same.set(k, a.id);
    // A whole skill with no plan would put each of its steps here.
    if (plans.length === lib.wholes.length && !onRoute.has(a)) {
      problems.push(
        `${a.id}: on no route. Add a whole skill that needs it, or delete it`,
      );
    }
    if (a.tells.length) continue;
    const steps = attempt(a.id, () =>
      route(
        lib.atoms.filter((b) => b !== a && !b.tells.length),
        { box: a.given, ages: new Map() },
        a.makes,
      ));
    // One step that does more is another method, such as a tape beside a guess.
    if (steps && steps.length > 1) {
      problems.push(
        `${a.id}: not atomic, since ${
          steps.map((s) => s.atom.id).join(" > ")
        } does the same. Delete its costs, or delete it`,
      );
    }
  }

  for (const a of lib.atoms) {
    for (const k of a.keeps) {
      if (a.given.has(k) || a.makes.has(k)) {
        problems.push(`${a.id}: keeps ${k}, which its given or makes names`);
      }
    }
  }

  // The word list: skills join only where they use the same words.
  const asked = new Set([
    ...lib.atoms.flatMap((a) => [...a.given.keys(), ...a.ages.keys()]),
    ...lib.wholes.flatMap((w) => [...w.makes.keys()]),
  ]);
  for (const a of lib.atoms) {
    for (const k of a.makes.keys()) {
      if (k.includes(".") && !asked.has(k)) {
        problems.push(`${a.id}: makes ${k}, which no skill asks for`);
      }
    }
  }
  const names = new Map<string, string>();
  for (const [t, props] of lib.things) {
    limit("properties of one thing", t, props.size);
    const plain = t.replaceAll("_", "").replace(/s$/, "");
    if (names.has(plain)) {
      problems.push(`${t}: the same name as ${names.get(plain)}`);
    }
    names.set(plain, t);
    if (!all.some((s) => s.given.has(t) || s.makes.has(t))) {
      problems.push(`${t}: a thing that no skill uses`);
    }
    for (const [p, type] of props) {
      const k = `${t}.${p}`;
      const used = all.flatMap((s) =>
        [s.given.get(k), s.makes.get(k)].filter((v) => v !== undefined)
      );
      if (!used.length) problems.push(`${k}: a property that no skill uses`);
      if (type === "number") continue;
      limit("words for one property", k, type.length);
      for (const w of type) {
        if (!used.some((v) => "words" in v && v.words.includes(w))) {
          problems.push(`${k}: the word "${w}", which no skill uses`);
        }
      }
    }
  }
  return { plans, problems };
}

if (import.meta.main) {
  const { plans, problems } = check(decode(Deno.readTextFileSync(PATH)));
  const line = (steps: Step[]) =>
    steps.map((s) => (s.wait ? `(wait ${s.wait} min) ` : "") + s.atom.id)
      .join(" > ");
  for (const p of plans) {
    console.log(
      `\n${p.whole.title}\n  chance ${Math.round(p.success * 100)}%, ${
        Math.round(p.minutes)
      } min, ${p.practice} min of practice`,
    );
    if (p.first.length) console.log(`  ${line(p.first)}`);
    for (const c of p.cases) {
      const when = new Map(
        [...c.when].filter(([k]) => p.first.at(-1)?.atom.tells.includes(k)),
      );
      console.log(`  ${when.size ? `${say(when)}: ` : ""}${line(c.steps)}`);
    }
  }
  if (problems.length) {
    console.error(
      `\n${PATH}: expected a tidy library, received ${problems.length} problems:\n${
        problems.map((p) => `  ${p}.`).join("\n")
      }`,
    );
    Deno.exit(1);
  }
}
