// The library of testable skills. A skill is a function from things to things;
// library.json holds them, and this file finds the steps of each whole skill.
// The readme's section "The skill library" explains the format.
//   deno run --allow-read decompose/library.ts
//
// NOTE: A skill with no `costs` is whole: its steps, chance, and minutes are
// searched, not stored. A skill with `costs` is atomic. Alternative: store the
// steps. Then a step and its reason drift apart.
// NOTE: What `given` names is gone afterwards, and only what `makes` names is
// there; `with` comes back unchanged. So a planed board loses its smooth face
// and the line on it. Alternative: things last until a skill says that it
// spoils them. An author who forgets one then gets a wrong route; here they get
// no route.
// NOTE: A route is a straight line that passes or fails. "Within two tries" is
// one skill with one chance, and a failed state is one more case of a given.
// Alternative: retries. A count of tries then starts again at each one.

type Range = { lo: number; hi: number };
type Val = { words: string[] } | Range;
// c + the sum of n × size: "0.7*F" is { c: 0, of: { F: 0.7 } }.
type Sum = { c: number; of: Record<string, number> };
type RawVal = { words: string[] } | { lo: Sum; hi: Sum };
type Sizes = Record<string, number>;
// V is RawVal with sizes left open, and Val with each size filled in.
type Pattern<V> = {
  noun: string;
  props: Map<string, V>;
  // The minutes since a property was made.
  ages: Map<string, Range>;
  // The noun that this one lies on.
  on: string | null;
};
type Skill = {
  id: string;
  title: string;
  sizes: Map<string, Range>;
  given: Pattern<RawVal>[];
  with: Pattern<RawVal>[];
  makes: Pattern<RawVal>[];
};
type Atom = Skill & {
  // The properties that a remade thing carries over; REST is all of them.
  keeps: Map<string, string[]>;
  // The properties whose value the skill finds out: [noun, property].
  tells: [string, string][];
  success: number;
  minutes: number;
  practice: number;
  tips: string[];
};
type Thing = {
  kind: string;
  props: Map<string, string[] | "number" | "count">;
};
export type Library = {
  things: Map<string, Thing>;
  wholes: Skill[];
  atoms: Atom[];
};
// An atom with its nouns and sizes filled in.
type Move = {
  atom: Atom;
  given: Pattern<Val>[];
  with: Pattern<Val>[];
  makes: Pattern<Val>[];
  keeps: Map<string, string[]>;
  tells: [string, string][];
};
type Item = {
  props: Map<string, Val>;
  ages: Map<string, number>;
  // What lies on it, by noun.
  on: Map<string, Item>;
};
// NOTE: One item per noun, so a second leg is `count: 2`, and a top beside a leg
// is a noun of its own kind. Alternative: a bag of items. The search then tries
// each pairing.
type State = Map<string, Item>;
type Step = { move: Move; wait: number; times: number };
type Case = { when: string; steps: Step[] };
export type Plan = {
  whole: Skill;
  sizes: Sizes;
  // The steps before the cases part, up to the skill that tells them apart.
  first: Step[];
  cases: Case[];
  success: number;
  minutes: number;
  practice: number;
  // What the longest case takes from the given, by noun and unit.
  uses: Map<string, number>;
};

// NOTE: These limits keep a skill small enough to test by hand, and the search
// small enough to run in the pre-commit hook. Taylor asked for a failure, not a
// warning. Alternative: raise a limit when a skill hits it. Split the skill
// first, or add a skill that tidies the given into one state.
const LIMITS = {
  "properties with several cases in one given": 3,
  "cases in one skill": 6,
  "steps in one route": 18,
  "sizes in one skill": 3,
  "things that an atomic skill needs": 6,
  "properties that an atomic skill needs": 8,
  "things made by one skill": 3,
  "properties of one thing": 9,
  "words for one property": 8,
  "tips on one skill": 4,
};
const UNITS = ["mm", "cm", "g", "c", "s", "pct", "x", "mohm", "kg", "deg"];
// A given takes these away from what is there. "weight_g" only describes.
const AMOUNTS = ["count", "g", "mm"];
const AGE = "_age_min";
const REST = "rest";
const TOLD = "told";
const MAX_STATES = 10_000;
const MAX_MOVES = 1_000;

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
  const keys = (at: string, r: Record<string, unknown>, ok: string[]) => {
    for (const k of Object.keys(r)) {
      if (!ok.includes(k)) fail(at, `only the keys ${ok.join(", ")}`, k);
    }
  };
  const name = (at: string, v: string): string =>
    /^[a-z][a-z0-9_]*$/.test(v) && v !== TOLD
      ? v
      : fail(at, "a name in lowercase_words", v);

  // "0.7*F+20" as a sum, with each size listed in `for`.
  const sum = (at: string, v: unknown, sizes: Map<string, Range>): Sum => {
    if (typeof v === "number") return { c: v, of: {} };
    const out: Sum = { c: 0, of: {} };
    const s = string(at, v).replaceAll(" ", "");
    const terms = s.match(/[+-]?[^+-]+/g) ?? [];
    if (terms.join("") !== s) fail(at, 'a sum such as "0.7*F+20"', v);
    for (const term of terms) {
      const m = term.match(
        /^([+-]?)(?:(\d+(?:\.\d+)?)(?:\*([A-Z]))?|([A-Z]))$/,
      );
      if (!m) return fail(at, 'a sum such as "0.7*F+20"', v);
      const n = Number(m[2] ?? 1) * (m[1] === "-" ? -1 : 1);
      const size = m[3] ?? m[4];
      if (!size) out.c += n;
      else if (sizes.has(size)) out.of[size] = (out.of[size] ?? 0) + n;
      else fail(at, `a size listed in "for"`, size);
    }
    return out;
  };
  const times = (s: Sum, n: number, plus = 0): Sum => ({
    c: s.c * n + plus,
    of: Object.fromEntries(Object.entries(s.of).map(([k, x]) => [k, x * n])),
  });
  // 5, "L", "L±1", "L±2%", or [lowest, highest] with null for an open end.
  const range = (
    at: string,
    v: unknown,
    sizes: Map<string, Range>,
  ): { lo: Sum; hi: Sum } => {
    if (Array.isArray(v)) {
      if (v.length !== 2) return fail(at, "[lowest, highest]", v);
      const lo = v[0] === null
        ? { c: -Infinity, of: {} }
        : sum(at, v[0], sizes);
      const hi = v[1] === null ? { c: Infinity, of: {} } : sum(at, v[1], sizes);
      const [a, b] = [lo, hi].map((x) => Object.keys(x.of).length);
      return (!a && !b && lo.c > hi.c) || (v[0] === null && v[1] === null)
        ? fail(at, "[lowest, highest]", v)
        : { lo, hi };
    }
    const [base, off, more] = String(v).split("±");
    const mid = sum(at, typeof v === "number" ? v : base, sizes);
    if (off === undefined) return { lo: mid, hi: mid };
    const m = off.match(/^\s*(\d+(?:\.\d+)?)(%?)\s*$/);
    if (!m || more !== undefined) return fail(at, '"L±1" or "L±2%"', v);
    const n = Number(m[1]);
    return m[2]
      ? { lo: times(mid, 1 - n / 100), hi: times(mid, 1 + n / 100) }
      : { lo: times(mid, 1, -n), hi: times(mid, 1, n) };
  };

  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (e) {
    fail("the file", `JSON (${(e as Error).message})`, "a syntax error");
  }
  const root = record("the file", json);
  keys("the file", root, ["things", "skills"]);

  const things: Library["things"] = new Map();
  const listed = Object.entries(record("things", root.things));
  for (const [t, ps] of listed) {
    name("things", t);
    if (typeof ps === "string") continue;
    const props: Thing["props"] = new Map();
    for (const [p, v] of Object.entries(record(t, ps))) {
      const at = `things.${t}.${p}`;
      name(at, p);
      if (p.endsWith(AGE) || p === "on") {
        fail(at, `a name other than "on" and "…${AGE}"`, p);
      }
      if (
        v === "number" && !AMOUNTS.includes(p) &&
        !UNITS.includes(p.split("_").slice(1).at(-1)!)
      ) fail(at, `a name that ends in a unit (${UNITS.join(", ")})`, p);
      props.set(p, v === "number" || v === "count" ? v : strings(at, v));
    }
    // Several of a kind is a property that anything can have.
    if (!props.has("count")) props.set("count", "count");
    things.set(t, { kind: t, props });
  }
  for (const [t, kind] of listed) {
    if (typeof kind !== "string") continue;
    const base = things.get(kind);
    if (!base || base.kind !== kind) {
      fail(`things.${t}`, "a thing that is no kind of another", kind);
    }
    things.set(t, { kind, props: base!.props });
  }

  // A noun of one capital letter is any thing that has the named properties.
  const wild = (noun: string) => /^[A-Z]$/.test(noun);
  const hasProp = (noun: string, p: string) =>
    wild(noun)
      ? [...things.values()].some((t) => t.props.has(p))
      : things.get(noun)?.props.has(p) ?? false;
  const patterns = (
    at: string,
    v: unknown,
    sizes: Map<string, Range>,
    side: "need" | "makes",
  ): Pattern<RawVal>[] =>
    Object.entries(record(at, v)).map(([noun, ps]) => {
      if (!wild(noun) && !things.has(noun)) {
        fail(at, "a thing listed in things", noun);
      }
      const props = new Map<string, RawVal>(), ages = new Map<string, Range>();
      let on: string | null = null;
      for (const [p, x] of Object.entries(record(`${at}.${noun}`, ps))) {
        const here = `${at}.${noun}.${p}`;
        if (p === "on") {
          on = string(here, x);
          continue;
        }
        if (p.endsWith(AGE)) {
          const of = p.slice(0, -AGE.length);
          const r = range(here, x, new Map());
          if (side === "makes" || !hasProp(noun, of)) {
            fail(here, "the age of a listed property, in given or with", p);
          }
          ages.set(of, { lo: r.lo.c, hi: r.hi.c });
          continue;
        }
        if (!hasProp(noun, p)) {
          fail(here, `a property listed in things.${noun}`, p);
        }
        const types = [...things].filter(([t]) => wild(noun) || t === noun)
          .flatMap(([, t]) => t.props.get(p) ?? []);
        if (types.includes("number") || types.includes("count")) {
          props.set(p, range(here, x, sizes));
          continue;
        }
        const words = typeof x === "string" ? [x] : strings(here, x);
        for (const w of words) {
          if (!types.includes(w)) {
            fail(here, `one of ${[...new Set(types)].join(", ")}`, w);
          }
        }
        // In the order of the list, so that twins look alike.
        props.set(p, {
          words: [...new Set(types)].filter((w) => words.includes(w)),
        });
      }
      return { noun, props, ages, on };
    });

  const wholes: Skill[] = [], atoms: Atom[] = [];
  const ids = new Set<string>();
  if (!Array.isArray(root.skills)) fail("skills", "a list", root.skills);
  for (const v of root.skills as unknown[]) {
    const r = record("a skill", v);
    const id = string("a skill's id", r.id);
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(id) || ids.has(id)) {
      fail(id, "a new id in lowercase-with-hyphens", id);
    }
    ids.add(id);
    const whole = r.costs === undefined;
    keys(id, r, [
      ...["id", "title", "for", "given", "with", "makes"],
      ...whole ? [] : ["tells", "keeps", "costs", "practice_minutes", "tips"],
    ]);
    const sizes = new Map(
      Object.entries(record(`${id}.for`, r.for ?? {})).map(([k, x]) => {
        if (!/^[A-Z]$/.test(k)) fail(`${id}.for`, "one capital letter", k);
        const { lo, hi } = range(`${id}.for.${k}`, x, new Map());
        return Number.isFinite(lo.c) && Number.isFinite(hi.c)
          ? [k, { lo: lo.c, hi: hi.c }]
          : fail(`${id}.for.${k}`, "[lowest, highest]", x);
      }),
    );
    const skill: Skill = {
      id,
      title: string(`${id}.title`, r.title),
      sizes,
      given: patterns(`${id}.given`, r.given ?? {}, sizes, "need"),
      with: patterns(`${id}.with`, r.with ?? {}, sizes, "need"),
      makes: patterns(`${id}.makes`, r.makes ?? {}, sizes, "makes"),
    };
    const needs = [...skill.given, ...skill.with];
    const nouns = needs.map((p) => p.noun);
    if (new Set(nouns).size !== nouns.length) {
      fail(id, "each thing in given or in with, not both", nouns);
    }
    for (const p of [...needs, ...skill.makes]) {
      if (p.on && ![...needs, ...skill.makes].some((q) => q.noun === p.on)) {
        fail(`${id}.${p.noun}.on`, "a thing of the same skill", p.on);
      }
    }
    if (r.tells === undefined && !skill.makes.length) {
      fail(id, "makes with at least one thing, or tells", Object.keys(r));
    }
    if (whole) {
      if (needs.some((p) => p.ages.size || p.on)) {
        fail(id, "no age and no `on` in the start of a whole skill", nouns);
      }
      wholes.push(skill);
      continue;
    }
    // The search works back from the goal, so an output has to fix each size.
    for (const size of sizes.keys()) {
      const alone = (s: Sum) => size in s.of && Object.keys(s.of).length === 1;
      if (
        !skill.makes.some((p) =>
          [...p.props.values()].some((x) =>
            "lo" in x && (alone(x.lo) || alone(x.hi))
          )
        )
      ) fail(`${id}.for.${size}`, "a size that one output states alone", size);
    }
    const tells = Object.entries(record(`${id}.tells`, r.tells ?? {})).flatMap(
      ([t, ps]) =>
        strings(`${id}.tells.${t}`, ps).map((p): [string, string] =>
          Array.isArray(things.get(t)?.props.get(p)) &&
            skill.with.some((q) => q.noun === t)
            ? [t, p]
            : fail(`${id}.tells`, "a property in words of a thing in with", p)
        ),
    );
    if (r.tells !== undefined) {
      if (!tells.length || skill.makes.length || skill.given.length) {
        fail(id, "tells and with, and no given or makes", Object.keys(r));
      }
    }
    const costs = record(`${id}.costs`, r.costs);
    keys(`${id}.costs`, costs, ["success", "minutes"]);
    atoms.push({
      ...skill,
      keeps: new Map(
        Object.entries(record(`${id}.keeps`, r.keeps ?? {})).map(([t, ps]) => {
          if (
            !skill.given.some((p) => p.noun === t) ||
            !skill.makes.some((p) => p.noun === t)
          ) fail(`${id}.keeps`, "a thing in both given and makes", t);
          if (ps === REST) return [t, [REST]];
          for (const p of strings(`${id}.keeps.${t}`, ps)) {
            if (!hasProp(t, p)) fail(`${id}.keeps.${t}`, "its property", p);
          }
          return [t, ps as string[]];
        }),
      ),
      tells,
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

// ---------- values ----------

// Sums of tolerances leave a last digit: 0.89 × 1348.3 is not quite 1200.
const near = (n: number) => 1e-6 * Math.max(1, Math.abs(n));
const round = (n: number) => Number(n.toPrecision(9));

const within = (a: Val, b: Val): boolean =>
  "words" in a
    ? "words" in b && a.words.every((w) => b.words.includes(w))
    : "lo" in b && a.lo >= b.lo - near(b.lo) && a.hi <= b.hi + near(b.hi);

const total = (s: Sum, sizes: Sizes): number =>
  Object.entries(s.of).reduce((n, [k, x]) => n + x * sizes[k], s.c);

const fill = (
  p: Pattern<RawVal>,
  sizes: Sizes,
  noun: (n: string) => string,
): Pattern<Val> => ({
  noun: noun(p.noun),
  on: p.on && noun(p.on),
  ages: p.ages,
  props: new Map([...p.props].map(([k, v]): [string, Val] => [
    k,
    "words" in v
      ? v
      : { lo: round(total(v.lo, sizes)), hi: round(total(v.hi, sizes)) },
  ])),
});

const sayVal = (v: Val): string =>
  "words" in v
    ? v.words.join(" or ")
    : v.lo === v.hi
    ? `${v.lo}`
    : v.hi === Infinity
    ? `${v.lo} or more`
    : `${v.lo} to ${v.hi}`;
const say = (ps: Pattern<Val>[]): string =>
  ps.flatMap((p) =>
    p.props.size
      ? [...p.props].map(([k, v]) => `${p.noun}.${k} ${sayVal(v)}`)
      : [p.noun]
  ).join(", ");

// ---------- moves ----------

// Each atom that leads to the goal, with its nouns and sizes filled in.
// NOTE: The sizes come from the goal backward: a leg of 300 mm asks for a line at
// 300 mm. Alternative: carry the letters through the search, as a type checker
// does. Then each step solves equations. A thing that a skill reshapes also takes
// its size from the start: a rough board of 25 mm.
function moves(
  lib: Library,
  atoms: Atom[],
  start: State,
  goal: Pattern<Val>[],
): Move[] {
  const nouns = new Set<string>();
  // Each value that some step needs, and the sized skills that led to it.
  // NOTE: A skill never asks for itself at another size. Alternative: let it. A
  // cut asks for a longer board, so for a longer cut, without end.
  const targets = new Map<string, Map<string, { v: Val; via: string[][] }>>();
  let grew = true;
  const want = (ps: Pattern<Val>[], via: string[]) => {
    for (const p of ps) {
      if (!nouns.has(p.noun)) grew = true;
      nouns.add(p.noun);
      for (const [k, v] of p.props) {
        const at = `${p.noun}.${k}`, say = JSON.stringify(v);
        if (!targets.has(at)) targets.set(at, new Map());
        const old = targets.get(at)!.get(say);
        if (old?.via.some((o) => o.every((x) => via.includes(x)))) continue;
        const rest = old?.via.filter((o) => !via.every((x) => o.includes(x)));
        targets.get(at)!.set(say, { v, via: [...rest ?? [], via] });
        grew = true;
      }
    }
  };
  want(goal, []);
  // Each way to read the nouns: a skill on a board works on a leg, and X is
  // anything with the named properties.
  const readings = atoms.flatMap((atom) => {
    const all = [...atom.given, ...atom.with, ...atom.makes];
    let maps: Map<string, string>[] = [new Map()];
    for (const n of new Set(all.map((p) => p.noun))) {
      const props = all.filter((p) => p.noun === n).flatMap((
        p,
      ) => [...p.props.keys()]);
      const as = [...lib.things].filter(([t, { kind, props: has }]) =>
        /^[A-Z]$/.test(n)
          ? props.every((p) => has.has(p))
          : t === n || kind === n
      ).map(([t]) => t);
      maps = maps.flatMap((m) =>
        (n === TOLD ? [TOLD] : as)
          .filter((t) => ![...m.values()].includes(t))
          .map((t) => new Map(m).set(n, t))
      );
    }
    return maps.map((m) => ({ atom, m }));
  });
  const out = new Map<string, Move>();
  while (grew) {
    grew = false;
    for (const { atom, m } of readings) {
      const noun = (n: string) => m.get(n) ?? n;
      const before = new Set(atom.given.map((p) => p.noun));
      if (
        !atom.makes.some((p) =>
          nouns.has(noun(p.noun)) &&
          (!before.has(p.noun) ||
            [...p.props.keys()].some((k) =>
              targets.has(`${noun(p.noun)}.${k}`)
            ))
        )
      ) continue;
      let sizes: { s: Sizes; via: string[] }[] = [{ s: {}, via: [] }];
      for (const [size, { lo, hi }] of atom.sizes) {
        const fits = new Map<number, string[][]>();
        const solve = (v: RawVal, t: Val | undefined, via: string[][]) => {
          if (!("lo" in v) || !t || !("lo" in t)) return;
          // Aim for the middle, or for the closed end of an open range.
          const shut = ([[v.lo, t.lo], [v.hi, t.hi]] as const).filter((
            [s, n],
          ) => Number.isFinite(s.c) && Number.isFinite(n));
          if (
            shut.some(([s]) => Object.keys(s.of).some((o) => o !== size))
          ) return;
          const sum = (f: (e: readonly [Sum, number]) => number) =>
            shut.reduce((n, e) => n + f(e), 0);
          const x = sum(([s]) => s.of[size] ?? 0);
          const n = round(sum(([s, e]) => e - s.c) / x);
          if (x && n >= lo - near(lo) && n <= hi + near(hi)) {
            fits.set(n, [...fits.get(n) ?? [], ...via]);
          }
        };
        for (const p of atom.makes) {
          const to = noun(p.noun);
          for (const [k, v] of p.props) {
            for (const t of targets.get(`${to}.${k}`)?.values() ?? []) {
              const via = t.via.filter((o) => !o.includes(atom.id));
              if (via.length) solve(v, t.v, via);
            }
          }
          for (const g of atom.given.filter((g) => g.noun === p.noun)) {
            for (const [k, v] of g.props) {
              solve(v, start.get(to)?.props.get(k), [[]]);
            }
          }
        }
        sizes = sizes.flatMap((a) =>
          [...fits].flatMap(([n, vias]) =>
            vias.map((via) => ({
              s: { ...a.s, [size]: n },
              via: [...new Set([...a.via, ...via, atom.id])].sort(),
            }))
          )
        );
      }
      for (const { s, via } of sizes) {
        const key = JSON.stringify([atom.id, [...m], s]);
        const move = out.get(key) ?? {
          atom,
          given: atom.given.map((p) => fill(p, s, noun)),
          with: atom.with.map((p) => fill(p, s, noun)),
          makes: atom.makes.map((p) => fill(p, s, noun)),
          keeps: new Map([...atom.keeps].map(([n, ps]) => [noun(n), ps])),
          tells: atom.tells.map(([n, p]) => [noun(n), p]),
        };
        out.set(key, move);
        want([...move.given, ...move.with], via);
        if (out.size > MAX_MOVES) {
          throw new Error(
            `expected at most ${MAX_MOVES} skills with their sizes filled in on the way to ${
              say(goal)
            }, received more, the last ${atom.id} at ${
              JSON.stringify(s)
            }. Split the whole skill, or give its atomic skills fewer sizes.`,
          );
        }
      }
    }
  }
  return [...out.values()];
}

// ---------- search ----------

const countOf = (i: Item): number => {
  const c = i.props.get("count");
  return c && "lo" in c ? c.lo : 1;
};

// The state after a move, or null when the move does not fit.
function apply(
  state: State,
  move: Move,
  tracked: Map<string, number>,
): { state: State; wait: number; times: number } | null {
  const needs = [...move.given, ...move.with];
  const found = new Map<string, Item>();
  const at = (p: Pattern<Val>) =>
    (p.on ? state.get(p.on)?.on : state)?.get(p.noun);
  for (const p of needs) {
    const item = at(p);
    if (!item) return null;
    found.set(p.noun, item);
  }
  // A skill does one thing at a time: on two legs, it runs twice.
  let times = 1;
  const each = [
    ...move.given.filter((p) => !p.props.has("count") && !p.on),
    ...move.with.filter((p) => move.makes.some((m) => m.on === p.noun)),
  ];
  for (const p of each) {
    const n = countOf(found.get(p.noun)!);
    if (n > 1 && times > 1 && n !== times) return null;
    times = Math.max(times, n);
  }
  if (each.some((p) => countOf(found.get(p.noun)!) !== times)) {
    // One tube of glue serves many joints, but one leg does not become two.
    const short = each.filter((p) => countOf(found.get(p.noun)!) !== times);
    if (short.some((p) => move.makes.some((m) => m.noun === p.noun))) {
      return null;
    }
  }
  let wait = 0;
  for (const p of needs) {
    const item = found.get(p.noun)!;
    for (const [k, v] of p.props) {
      const h = item.props.get(k) ??
        (k === "count" ? { lo: 1, hi: 1 } : undefined);
      if (!h) return null;
      if (AMOUNTS.includes(k)) {
        const need = "lo" in v ? v.lo * times : 0;
        if (!("lo" in h) || h.lo < need - near(need)) return null;
      } else if (!within(h, v)) return null;
    }
    // An age that nobody knows fits nothing.
    for (const [k, r] of p.ages) {
      const age = item.ages.get(k);
      if (age === undefined) return null;
      wait = Math.max(wait, r.lo - age);
    }
  }
  wait = round(wait);
  for (const p of needs) {
    for (const [k, r] of p.ages) {
      if (found.get(p.noun)!.ages.get(k)! + wait > r.hi + 1e-6) return null;
    }
  }

  const pass = wait + move.atom.minutes * times;
  const older = (noun: string, i: Item): Item => ({
    props: i.props,
    // Past the highest age that a skill accepts, it is just "too old".
    ages: new Map([...i.ages].map(([k, a]) => [
      k,
      Math.min(round(a + pass), (tracked.get(`${noun}.${k}`) ?? 0) + 1),
    ])),
    on: new Map([...i.on].map(([n, c]) => [n, older(n, c)])),
  });
  const next: State = new Map([...state].map(([n, i]) => [n, older(n, i)]));
  for (const p of move.given) {
    const place = p.on ? next.get(p.on)?.on : next;
    // Gone already, with the thing that it lay on.
    if (!place) continue;
    const item = place.get(p.noun)!;
    const left = [...p.props].flatMap(([k, v]): [string, Range][] => {
      const h = item.props.get(k) ?? { lo: 1, hi: 1 };
      return AMOUNTS.includes(k) && "lo" in v && "lo" in h
        ? [[k, {
          lo: round(h.lo - v.lo * times),
          hi: round(h.hi - v.lo * times),
        }]]
        : [];
    });
    if (left.length && left.every(([, r]) => r.lo > near(r.lo))) {
      place.set(p.noun, { ...item, props: new Map([...item.props, ...left]) });
    } else place.delete(p.noun);
  }
  for (const p of move.makes) {
    const place = p.on ? next.get(p.on)?.on : next;
    if (!place || place.has(p.noun)) return null;
    const old = found.get(p.noun);
    const props = new Map<string, Val>(), ages = new Map<string, number>();
    const keep = move.keeps.get(p.noun) ?? [];
    for (const [k, v] of old?.props ?? []) {
      if (!keep.includes(k) && !(keep[0] === REST)) continue;
      props.set(k, v);
      const age = old!.ages.get(k);
      if (age !== undefined) {
        ages.set(
          k,
          Math.min(round(age + pass), tracked.get(`${p.noun}.${k}`)! + 1),
        );
      }
    }
    if (times > 1 && !p.on) props.set("count", { lo: times, hi: times });
    for (const [k, v] of p.props) {
      props.set(k, v);
      if (tracked.has(`${p.noun}.${k}`)) ages.set(k, 0);
      else ages.delete(k);
    }
    place.set(p.noun, { props, ages, on: new Map() });
  }
  return { state: next, wait, times };
}

// No step edits a map of properties, so each one is written out once.
const written = new WeakMap<Map<string, Val>, string>();
const write = (props: Map<string, Val>): string => {
  let out = written.get(props);
  if (out === undefined) {
    out = [...props].map(([k, v]) =>
      `${k}=${"words" in v ? v.words : `${v.lo}:${v.hi}`}`
    ).sort().join();
    written.set(props, out);
  }
  return out;
};
const key = (state: State, ages: boolean): string =>
  [...state].map(([n, i]) =>
    `${n}{${write(i.props)}}${
      ages && i.ages.size
        ? [...i.ages].map(([k, a]) => `${k}@${a}`).sort().join()
        : ""
    }${i.on.size ? `[${key(i.on, ages)}]` : ""}`
  ).sort().join(";");

const meets = (state: State, goal: Pattern<Val>[]): boolean =>
  goal.every((p) => {
    const item = state.get(p.noun);
    return item !== undefined && [...p.props].every(([k, v]) => {
      const h = item.props.get(k) ??
        (k === "count" ? { lo: 1, hi: 1 } : undefined);
      return h !== undefined && within(h, v);
    });
  });

// The quickest route from a state to a goal, or null.
// NOTE: A wait comes just before the step that needs it. Alternative: a wait at
// any minute. It finds a roast dinner, whose potatoes must start late, but it
// has a state per minute. This one reports "no route" there, never a bad one.
// NOTE: Quickest wins. Alternative: the best chance. It picks the slow method
// each time that a quick one is good enough.
function route(
  lib: Library,
  atoms: Atom[],
  start: State,
  goal: Pattern<Val>[],
): { steps: Step[]; end: State } | null {
  const can = moves(lib, atoms, start, goal);
  const tracked = new Map<string, number>();
  for (const m of can) {
    for (const p of [...m.given, ...m.with]) {
      for (const [k, r] of p.ages) {
        const at = `${p.noun}.${k}`;
        tracked.set(
          at,
          Math.max(tracked.get(at) ?? 0, r.lo, isFinite(r.hi) ? r.hi : 0),
        );
      }
    }
  }
  type Node = { time: number; state: State; steps: Step[] };
  // A binary heap: the quickest node first, then the shortest.
  const queue: Node[] = [];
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
  push({ time: 0, state: start, steps: [] });
  const seen = new Set<string>();
  for (let node = pop(); node; node = pop()) {
    const k = key(node.state, true);
    if (seen.has(k)) continue;
    seen.add(k);
    if (seen.size > MAX_STATES) {
      throw new Error(
        `expected a route to ${
          say(goal)
        } within ${MAX_STATES} states, received none after ${seen.size}. The skills around it leave too many orders open; split the whole skill in two.`,
      );
    }
    if (meets(node.state, goal)) return { steps: node.steps, end: node.state };
    const plain = key(node.state, false);
    for (const move of can) {
      const r = apply(node.state, move, tracked);
      // A step changes something: a pole that stands is not stood up again.
      if (!r || key(r.state, false) === plain) continue;
      if (seen.has(key(r.state, true))) continue;
      push({
        time: round(node.time + r.wait + move.atom.minutes * r.times),
        state: r.state,
        steps: [...node.steps, { move, wait: r.wait, times: r.times }],
      });
    }
  }
  return null;
}

const asState = (ps: Pattern<Val>[]): State =>
  new Map(
    ps.map((p) => [p.noun, { props: p.props, ages: new Map(), on: new Map() }]),
  );

const chance = (steps: Step[]) =>
  steps.reduce((p, s) => p * s.move.atom.success ** s.times, 1);
const minutes = (steps: Step[]) =>
  steps.reduce((m, s) => m + s.wait + s.move.atom.minutes * s.times, 0);

// The steps of a whole skill at one set of sizes, or the reason that it has none.
// NOTE: The chance is the worst case's, never the average: an average of 50%
// can hide "always fixes a break, never a short". Alternative: weigh the cases.
// Nobody knows the weights.
export function plan(lib: Library, whole: Skill, sizes: Sizes): Plan | string {
  const same = (n: string) => n;
  const start = asState(
    [...whole.given, ...whole.with].map((p) => fill(p, sizes, same)),
  );
  // What comes `with` a whole skill comes back as it was.
  const goal = [...whole.makes, ...whole.with].map((p) => fill(p, sizes, same));
  const makers = lib.atoms.filter((a) => !a.tells.length);
  const done = (first: Step[], cases: Case[]): Plan => {
    const slow = cases.toSorted((a, b) => minutes(b.steps) - minutes(a.steps));
    const uses = new Map<string, number>();
    for (const s of [...first, ...slow[0].steps]) {
      for (const p of s.move.given) {
        if (!whole.given.some((g) => g.noun === p.noun)) continue;
        for (const [k, v] of p.props) {
          if (!AMOUNTS.includes(k) || !("lo" in v)) continue;
          const at = `${p.noun} ${k}`;
          uses.set(at, round((uses.get(at) ?? 0) + v.lo * s.times));
        }
      }
    }
    return {
      whole,
      sizes,
      first,
      cases,
      success: chance(first) * Math.min(...cases.map((c) => chance(c.steps))),
      minutes: minutes(first) + minutes(slow[0].steps),
      practice: [
        ...new Set(
          [...first, ...cases.flatMap((c) => c.steps)].map((s) => s.move.atom),
        ),
      ].reduce((n, a) => n + a.practice, 0),
      uses,
    };
  };
  // Each way to fix the named properties to one word.
  // NOTE: List the cases. Alternative: subtract what each route accepts. It
  // scales to a million cases, but only a told property makes a case, and LIMITS
  // stops at 6.
  const split = (state: State, told: [string, string][]) => {
    let out: { when: string; state: State }[] = [{ when: "", state }];
    for (const [n, p] of told) {
      const v = state.get(n)?.props.get(p);
      if (!v || !("words" in v) || v.words.length < 2) continue;
      out = out.flatMap((c) =>
        v.words.map((w) => {
          const item = c.state.get(n)!;
          return {
            when: `${c.when && `${c.when}, `}${n}.${p} ${w}`,
            state: new Map(c.state).set(n, {
              ...item,
              props: new Map(item.props).set(p, { words: [w] }),
            }),
          };
        })
      );
    }
    return out;
  };

  const straight = route(lib, makers, start, goal);
  if (straight) return done([], [{ when: "", steps: straight.steps }]);
  const tellers = lib.atoms.filter((a) => a.tells.length)
    .sort((a, b) => a.minutes - b.minutes);
  // NOTE: One teller, as early as its needs allow. Alternative: a teller at each
  // point of a route. It serves a step whose output varies, and no skill has
  // one yet; "no route" reports it.
  const told: Pattern<RawVal & Val> = {
    noun: TOLD,
    props: new Map(),
    ages: new Map(),
    on: null,
  };
  for (const teller of tellers) {
    const way = route(lib, [...makers, { ...teller, makes: [told] }], start, [
      told,
    ]);
    if (!way) continue;
    way.end.delete(TOLD);
    const cases: Case[] = [];
    for (const c of split(way.end, way.steps.at(-1)!.move.tells)) {
      const r = route(lib, makers, c.state, goal);
      if (!r) break;
      cases.push({ when: c.when, steps: r.steps });
      if (cases.length > LIMITS["cases in one skill"]) break;
    }
    if (
      cases.length > LIMITS["cases in one skill"] ||
      cases.length === split(way.end, way.steps.at(-1)!.move.tells).length
    ) return done(way.steps, cases);
  }
  // Nothing works: say which case fails, or what nobody can tell apart.
  const open = [...start].flatMap(([n, i]) =>
    [...i.props].flatMap(([p, v]): [string, string][] =>
      "words" in v && v.words.length > 1 ? [[n, p]] : []
    )
  );
  const bad = split(start, open).find((c) =>
    !route(lib, makers, c.state, goal)
  );
  return bad
    ? `no route${bad.when && ` when it starts with ${bad.when}`}${
      whole.sizes.size ? ` at ${JSON.stringify(sizes)}` : ""
    }. Add the missing skill, or narrow the given. A step loses each property that it does not keep`
    : `no skill that it can reach tells its cases apart by ${
      open.map((o) => o.join(".")).join(", ")
    }. Add one with "tells", or give it what that skill needs`;
}

// ---------- tidiness ----------

// NOTE: Each whole skill runs at its lowest, middle, and highest sizes.
// Alternative: prove it for each size. That needs algebra; this misses a hole
// between the three.
const samples = (sizes: Map<string, Range>): Sizes[] =>
  (sizes.size ? [0.5, 0, 1] : [0]).map((t) =>
    Object.fromEntries(
      [...sizes].map(([k, r]) => [k, round(r.lo + (r.hi - r.lo) * t)]),
    )
  );

// `plans` holds the middle size of each whole skill.
export function check(lib: Library): { plans: Plan[]; problems: string[] } {
  const problems: string[] = [];
  const limit = (what: keyof typeof LIMITS, at: string, n: number) => {
    if (n > LIMITS[what]) {
      problems.push(
        `${at}: expected at most ${LIMITS[what]} ${what}, received ${n}`,
      );
    }
  };
  // A search that gives up is one more problem, so the others still show.
  const attempt = <T>(at: string, search: () => T): T | null => {
    try {
      return search();
    } catch (e) {
      problems.push(`${at}: ${(e as Error).message}`);
      return null;
    }
  };
  const all: Skill[] = [...lib.wholes, ...lib.atoms];

  const plans: Plan[] = [];
  const onRoute = new Set<string>();
  let failed = false;
  for (const w of lib.wholes) {
    for (const [i, sizes] of samples(w.sizes).entries()) {
      const p = attempt(w.id, () => plan(lib, w, sizes));
      if (p === null || typeof p === "string") {
        if (p) problems.push(`${w.id}: ${p}`);
        failed = true;
        break;
      }
      if (!i) plans.push(p);
      const steps = p.cases.map((c) => [...p.first, ...c.steps]);
      for (const s of steps.flat()) onRoute.add(s.move.atom.id);
      if (!i) {
        limit("cases in one skill", w.id, p.cases.length);
        limit(
          "steps in one route",
          w.id,
          Math.max(...steps.map((s) => s.length)),
        );
        if (!steps.flat().length) {
          problems.push(`${w.id}: makes nothing that its given does not hold`);
        }
      }
    }
  }

  const same = new Map<string, string>();
  for (const s of all) {
    const needs = [...s.given, ...s.with];
    limit("sizes in one skill", s.id, s.sizes.size);
    limit(
      "properties with several cases in one given",
      s.id,
      needs.flatMap((p) => [...p.props.values()]).filter((v) =>
        "words" in v && v.words.length > 1
      ).length,
    );
    limit("things made by one skill", s.id, s.makes.length);
    const twin = JSON.stringify(
      [s.given, s.with, s.makes].map((ps) =>
        ps.map((p) => [p.noun, p.on, [...p.props].sort(), [...p.ages].sort()])
          .sort()
      ),
    );
    if (same.has(twin) && !("tells" in s && (s as Atom).tells.length)) {
      problems.push(`${s.id}: the same given and output as ${same.get(twin)}`);
    }
    same.set(twin, s.id);
  }
  for (const a of lib.atoms) {
    const needs = [...a.given, ...a.with];
    limit("things that an atomic skill needs", a.id, needs.length);
    limit(
      "properties that an atomic skill needs",
      a.id,
      needs.reduce((n, p) => n + p.props.size, 0),
    );
    limit("tips on one skill", a.id, a.tips.length);
    // A whole skill with no plan would put each of its steps here.
    if (!failed && !onRoute.has(a.id)) {
      problems.push(
        `${a.id}: on no route. Add a whole skill that needs it, or delete it`,
      );
    }
    for (const [n, ps] of a.keeps) {
      const made = a.makes.find((p) => p.noun === n)!;
      for (const p of ps) {
        if (made.props.has(p)) {
          problems.push(`${a.id}: keeps ${n}.${p}, which it makes`);
        }
      }
    }
    if (a.tells.length || needs.some((p) => p.on || /^[A-Z]$/.test(p.noun))) {
      continue;
    }
    const sizes = samples(a.sizes)[0];
    const r = attempt(a.id, () =>
      route(
        lib,
        lib.atoms.filter((b) => b !== a && !b.tells.length),
        asState(needs.map((p) => fill(p, sizes, (n) => n))),
        a.makes.filter((p) => !p.on).map((p) => fill(p, sizes, (n) => n)),
      ));
    // One step that does more is another method, such as a tape beside a guess.
    if (r && r.steps.length > 1) {
      problems.push(
        `${a.id}: not atomic, since ${
          r.steps.map((s) => s.move.atom.id).join(" > ")
        } does the same. Delete its costs, or delete it`,
      );
    }
  }

  // The word list: skills join only where they use the same words.
  const kindOf = (n: string) => lib.things.get(n)?.kind ?? n;
  const asked = new Set<string>(), used = new Map<string, Set<string>>();
  const wild = new Set<string>();
  for (const s of all) {
    const atom = "tips" in s;
    for (const p of [...s.given, ...s.with, ...s.makes]) {
      const n = kindOf(p.noun);
      if (!used.has(n)) used.set(n, new Set());
      if (p.on) used.set(kindOf(p.on), used.get(kindOf(p.on)) ?? new Set());
      const wants = !atom || !s.makes.includes(p);
      for (const k of [...p.props.keys(), ...p.ages.keys()]) {
        used.get(n)!.add(k);
        if (wants) asked.add(`${n}.${k}`);
        if (/^[A-Z]$/.test(n)) wild.add(k);
      }
      for (const [k, v] of p.props) {
        if ("words" in v) v.words.forEach((w) => used.get(n)!.add(`${k} ${w}`));
      }
    }
  }
  for (const a of lib.atoms) {
    for (const p of a.makes) {
      for (const k of p.props.keys()) {
        if (k === "count" || wild.has(k)) continue;
        if (!asked.has(`${kindOf(p.noun)}.${k}`)) {
          problems.push(
            `${a.id}: makes ${p.noun}.${k}, which no skill asks for`,
          );
        }
      }
    }
  }
  const names = new Map<string, string>();
  for (const [t, { kind, props }] of lib.things) {
    const plain = t.replaceAll("_", "").replace(/s$/, "");
    if (names.has(plain)) {
      problems.push(`${t}: the same name as ${names.get(plain)}`);
    }
    names.set(plain, t);
    if (kind !== t) {
      if (
        !all.some((s) =>
          [...s.given, ...s.with, ...s.makes].some((p) => p.noun === t)
        )
      ) problems.push(`${t}: a thing that no skill uses`);
      continue;
    }
    limit("properties of one thing", t, props.size - 1);
    if (!used.has(t)) problems.push(`${t}: a thing that no skill uses`);
    for (const [p, type] of props) {
      if (p === "count") continue;
      if (!used.get(t)?.has(p)) {
        problems.push(`${t}.${p}: a property that no skill uses`);
      }
      if (!Array.isArray(type)) continue;
      limit("words for one property", `${t}.${p}`, type.length);
      for (const w of type) {
        if (!used.get(t)?.has(`${p} ${w}`) && !wild.has(p)) {
          problems.push(`${t}.${p}: the word "${w}", which no skill uses`);
        }
      }
    }
  }
  return { plans, problems };
}

if (import.meta.main) {
  const { plans, problems } = check(decode(Deno.readTextFileSync(PATH)));
  const line = (steps: Step[]) =>
    steps.map(({ move, wait, times }) => {
      const kinds = move.given.concat(move.with, move.makes).map((p) => p.noun)
        .filter((n) =>
          !move.atom.given.concat(move.atom.with, move.atom.makes).some((p) =>
            p.noun === n
          )
        );
      const what = [
        ...new Set(kinds),
        ...times > 1 ? [`×${times}`] : [],
      ].join(" ");
      return `${wait ? `(wait ${wait} min) ` : ""}${move.atom.id}${
        what && ` [${what}]`
      }`;
    }).join(" > ");
  for (const p of plans) {
    const at = Object.entries(p.sizes).map(([k, n]) => {
      const r = p.whole.sizes.get(k)!;
      return `${k} ${n} (${r.lo} to ${r.hi})`;
    }).join(", ");
    console.log(
      `\n${p.whole.title}${at && `, at ${at}`}\n  chance ${
        Math.round(p.success * 100)
      }%, ${Math.round(p.minutes)} min, ${p.practice} min of practice`,
    );
    if (p.uses.size) {
      console.log(
        `  uses ${
          [...p.uses].map(([k, n]) => `${k} ${Math.round(n * 10) / 10}`)
            .join(", ")
        }`,
      );
    }
    if (p.first.length) console.log(`  ${line(p.first)}`);
    for (const c of p.cases) {
      console.log(`  ${c.when && `${c.when}: `}${line(c.steps)}`);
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
