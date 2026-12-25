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

import { gunzipSync } from "node:zlib";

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
  // The Common Core standards that whoever passes it has met.
  covers: string[];
  sizes: Map<string, Range>;
  given: Pattern<RawVal>[];
  with: Pattern<RawVal>[];
  makes: Pattern<RawVal>[];
};
type Whole = Skill & { field: string };
type Atom = Skill & {
  // The properties that a remade thing carries over; REST is all of them.
  keeps: Map<string, string[]>;
  // The properties whose value the skill finds out: [noun, property].
  tells: [string, string][];
  // The chance and the minutes of one run. A stretch has the minutes that it
  // states, and its chance is for each `per` of them.
  success: number;
  minutes: number | null;
  per: number;
  practice: number;
  tips: string[];
  // A whole skill as one step: its plan gives its chance and its minutes.
  whole: Skill | null;
};
type Thing = {
  kind: string;
  props: Map<string, string[] | "number" | "count">;
};
export type Library = {
  things: Map<string, Thing>;
  // Each base thing, with itself and its kinds.
  kinds: Map<string, string[]>;
  wholes: Whole[];
  atoms: Atom[];
};
// An atom with its nouns and sizes filled in.
type Move = {
  atom: Atom;
  success: number;
  // The work, and how long it takes; a whole skill overlaps its own steps.
  minutes: number;
  lasts: number;
  plan: Plan | null;
  given: Pattern<Val>[];
  with: Pattern<Val>[];
  makes: Pattern<Val>[];
  keeps: Map<string, string[]>;
  tells: [string, string][];
};
type Item = {
  props: Map<string, Val>;
  // When each property was set: `young` before the end of its step, and `spread`
  // sooner still for the first of three loaves.
  ages: Map<string, { step: number; end: Moment } & Age>;
  // What lies on it, by noun.
  on: Map<string, Item>;
  // When it was made, when nobody needs it any more, and when the last share of
  // it was taken.
  made: Moment;
  used: Moment;
  took: Moment;
  // The unit of every share so far, or null for none or several.
  unit: string | null;
};
type Age = { young: number; spread: number };
// The soonest that some steps can be over.
type Moment = {
  // From the start.
  at: number;
  // From the end of each step whose output goes off.
  since: Map<number, number>;
  // The steps that it waits for, and how long before its end each one is done
  // with the thing: a pie leaves the oven long before it is cut.
  by: Map<number, number>;
};
// NOTE: One item per noun, so a second leg is `count: 2`, and a top beside a leg
// is a noun of its own kind. Alternative: a bag of items. The search then tries
// each pairing.
type State = Map<string, Item>;
type Run = {
  state: State;
  // When a thing that is not there now went, by noun, or "board/line".
  gone: Map<string, Moment>;
  // Nothing starts before it: the look that tells the cases apart.
  floor: Moment;
  end: Moment;
  work: number;
  steps: Step[];
};
type Step = {
  move: Move;
  times: number;
  // The steps that it needs, by their place in the route.
  after: Map<number, number>;
  // How long after another step it starts.
  waits: ({ step: number; lo: number; hi: number } & Age)[];
};
type Case = { when: string; steps: Step[] };
export type Plan = {
  whole: Skill;
  sizes: Sizes;
  // The steps before the cases part, up to the skill that tells them apart.
  first: Step[];
  cases: Case[];
  success: number;
  // The work, and the soonest that it can be over when steps overlap.
  minutes: number;
  least: number;
  practice: number;
  // What the longest case takes from the given, by noun and unit.
  uses: Map<string, number>;
  // How long before the end each made thing is free, and its ages then.
  outs: Map<string, { free: number; ages: Map<string, Age> }>;
  // Whether it makes more than its goal says: a second pie, or a line.
  spills: boolean;
  // The borrowed things that a step remade, or drew on.
  renews: Set<string>;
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
  // NOTE: Twice as many as a thing, since each is a whole activity, such as a
  // waltz. Alternative: no limit on `you`. Then nothing shows that it grew too big.
  "properties of you": 18,
  "words for one property": 8,
  "tips on one skill": 4,
};
export const UNITS =
  "mm cm m g kg bar c s pct x deg cents ohm mohm kmh mmhg usd"
    .split(
      " ",
    );
// The parts of the map, `viewer.ts`, in its order.
// NOTE: An author picks one field for each whole skill. Alternative: group the
// skills by the steps and things that they share. Most share nothing, and paper,
// tape, and a knife tie the rest into one lump.
export const FIELDS = [
  "food",
  "health and care",
  "building and home",
  "wood and craft",
  "machines and electronics",
  "vehicles and bikes",
  "garden, animals, outdoors",
  "maths and science",
  "language and writing",
  "computing",
  "work and service",
  "sport and games",
  "arts and stage",
];
// A given takes these away from what is there. "weight_g" only describes.
const AMOUNTS = ["count", "g", "mm"];
// A thing with this property is a stretch of time, such as 10 minutes of driving.
const MIN = "min";
const AGE = "_age_min";
const REST = "rest";
export const TOLD = "told";
const MAX_STATES = 10_000;
// Above the limit on a tidy route, so that a longer one still gets its count.
const MAX_STEPS = 24;
const MAX_MOVES = 1_000;
const MAX_WANTS = 5_000;
const MAX_COUNT = 1_000;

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
        v === "number" && !AMOUNTS.includes(p) && p !== MIN &&
        !UNITS.includes(p.split("_").slice(1).at(-1)!)
      ) fail(at, `a name that ends in a unit (${UNITS.join(", ")})`, p);
      props.set(p, v === "number" || v === "count" ? v : strings(at, v));
    }
    // What is left of a rod is no longer as long as the rod.
    for (
      const [amount, whole] of [["mm", "long_mm"], ["g", "weight_g"]]
    ) {
      if (props.has(amount) && props.has(whole)) {
        fail(`things.${t}`, `either ${amount} or ${whole}`, [amount, whole]);
      }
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

  // The sums are linear, so the corners of the size ranges hold the extremes.
  const corners = (sizes: Map<string, Range>): Sizes[] =>
    [...sizes].reduce<Sizes[]>(
      (all, [k, r]) =>
        all.flatMap((c) => [{ ...c, [k]: r.lo }, { ...c, [k]: r.hi }]),
      [{}],
    );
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
        const types = (wild(noun) ? [...things.values()] : [things.get(noun)!])
          .flatMap((t) => t.props.get(p) ?? []);
        if (p === MIN && side === "need") {
          fail(here, "a stretch of time only in makes, as a result", p);
        }
        if (types.includes("number") || types.includes("count")) {
          const { lo, hi } = range(here, x, sizes);
          const exact = JSON.stringify(lo) === JSON.stringify(hi);
          if (
            p === "count" &&
            !(typeof x === "number" && Number.isInteger(x) && x > 0)
          ) fail(here, "a whole number above 0", x);
          if (AMOUNTS.includes(p) && side === "need" && !exact) {
            fail(here, "one amount, since a skill takes a fixed share", x);
          }
          for (const c of corners(sizes)) {
            const [a, b] = [total(lo, c), total(hi, c)];
            if (a > b) {
              fail(
                here,
                `a lowest below its highest at ${JSON.stringify(c)}`,
                x,
              );
            }
            if (AMOUNTS.includes(p) && a <= 0) {
              fail(here, `an amount above 0 at ${JSON.stringify(c)}`, x);
            }
          }
          props.set(p, { lo, hi });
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

  // NOTE: A skill that lasts, such as watching the road, is a stretch of minutes
  // with what has to be there and a limit on each mistake. Alternative: let a
  // hazard interrupt a route. Then each step has a branch for each hazard.
  const checkStretch = (
    at: string,
    p: Pattern<RawVal>,
    sizes: Map<string, Range>,
  ) => {
    const min = p.props.get(MIN);
    if (p.on || p.props.has("count")) fail(at, "no `on` and no count", p.noun);
    if (
      !min || !("lo" in min) ||
      JSON.stringify(min.lo) !== JSON.stringify(min.hi)
    ) return fail(`${at}.${MIN}`, "one number of minutes", [...p.props.keys()]);
    const all = corners(sizes);
    if (all.some((c) => total(min.lo, c) <= 0)) {
      fail(`${at}.${MIN}`, "minutes above 0", "0 or less");
    }
    let mistakes = 0;
    for (const [k, v] of p.props) {
      if (k === MIN) continue;
      const here = `${at}.${k}`;
      const want = "a mistake, as 0 or [0, most], or what must be there, as " +
        "[least, null] above 0";
      if (!("lo" in v)) return fail(here, want, v.words);
      const floor = v.hi.c === Infinity;
      if (
        all.some((c) => floor ? total(v.lo, c) <= 0 : total(v.lo, c) !== 0)
      ) fail(here, want, "another range");
      if (!floor) mistakes++;
      // Ten clean minutes six times over is an hour with six times the slips.
      const rates = all.map((c) =>
        total(floor ? v.lo : v.hi, c) / total(min.lo, c)
      );
      if (Math.max(...rates) - Math.min(...rates) > near(rates[0])) {
        fail(
          here,
          `a limit that grows with ${MIN}, such as "0.1*T"`,
          `${rates.map((x) => round(x)).join(" and ")} a minute`,
        );
      }
      // An hour has 3600 seconds to be wrong in, and no more.
      if (!floor && k.endsWith("_s") && rates.some((x) => x >= 60)) {
        fail(here, "a limit below the whole stretch", "60 s or more a minute");
      }
      // Nobody misses a hazard that never came, or brakes for each shadow.
      const event = k.match(/^(.+)_(met|missed|false)$/)?.[1];
      if (event === undefined) continue;
      const [met, missed, wrong] = ["met", "missed", "false"].map((x) => {
        const v = p.props.get(`${event}_${x}`);
        return v && "lo" in v ? v : undefined;
      });
      if (
        !met || !missed || !wrong || met.hi.c !== Infinity ||
        [missed, wrong].some((v) => v.hi.c === Infinity) ||
        all.some((c) => total(missed.hi, c) >= total(met.lo, c))
      ) {
        fail(
          here,
          `${event}_met as [least, null], ${event}_missed below that, and ${event}_false as [0, most]`,
          [...p.props.keys()],
        );
      }
    }
    if (!mistakes) fail(at, "at least one mistake", [...p.props.keys()]);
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
    const whole = r.costs === undefined;
    keys(id, r, [
      ...["id", "title", "covers", "for", "given", "with", "makes"],
      ...whole
        ? ["field"]
        : ["tells", "keeps", "costs", "practice_minutes", "tips"],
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
      covers: r.covers === undefined ? [] : strings(`${id}.covers`, r.covers),
      sizes,
      given: patterns(`${id}.given`, r.given ?? {}, sizes, "need"),
      with: patterns(`${id}.with`, r.with ?? {}, sizes, "need"),
      // A thing comes before what lies on it.
      makes: patterns(`${id}.makes`, r.makes ?? {}, sizes, "makes")
        .sort((a, b) => Number(a.on !== null) - Number(b.on !== null)),
    };
    const needs = [...skill.given, ...skill.with];
    const nouns = needs.map((p) => p.noun);
    if (new Set(nouns).size !== nouns.length) {
      fail(id, "each thing in given or in with, not both", nouns);
    }
    if (nouns.filter(wild).length > 1) {
      fail(id, "at most one noun of one letter", nouns.filter(wild));
    }
    for (const { noun } of skill.makes) {
      if (skill.with.some((p) => p.noun === noun)) {
        fail(`${id}.makes`, "a thing that `with` does not name", noun);
      }
      if (wild(noun) && (whole || !skill.given.some((p) => p.noun === noun))) {
        fail(
          `${id}.makes`,
          "a one-letter noun that an atomic given names",
          noun,
        );
      }
    }
    // A thing lies on one thing, which lies on nothing.
    for (const p of [...needs, ...skill.makes]) {
      if (!p.on) continue;
      const under = skill.makes.includes(p)
        ? [...skill.with, ...skill.makes]
        : needs;
      const at = `${id}.${p.noun}.on`;
      if (!under.some((q) => q.noun === p.on && !q.on)) {
        fail(at, "a thing that is there and lies on nothing", p.on);
      }
      for (const q of [...needs, ...skill.makes]) {
        const count = q.noun === p.on && q.props.get("count");
        if (count && "lo" in count && count.lo.c > 1) {
          fail(at, "one thing, and not several at once", p.on);
        }
      }
    }
    if (needs.some((p) => things.get(p.noun)?.props.has(MIN))) {
      fail(id, "a stretch of time only in makes, as a result", nouns);
    }
    const stretches = skill.makes.filter((p) =>
      things.get(p.noun)?.props.has(MIN)
    );
    if (!whole && stretches.length > 1) {
      fail(id, "one stretch of time", stretches.map((p) => p.noun));
    }
    for (const p of stretches) checkStretch(`${id}.makes.${p.noun}`, p, sizes);
    if (r.tells === undefined && !skill.makes.length) {
      fail(id, "makes with at least one thing, or tells", Object.keys(r));
    }
    if (whole) {
      if (needs.some((p) => p.ages.size || p.on)) {
        fail(id, "no age and no `on` in the start of a whole skill", nouns);
      }
      const field = string(`${id}.field`, r.field);
      if (!FIELDS.includes(field)) {
        fail(`${id}.field`, `one of: ${FIELDS.join("; ")}`, field);
      }
      wholes.push({ ...skill, field });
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
            skill.with.some((q) => q.noun === t && !q.on)
            ? [t, p]
            : fail(
              `${id}.tells`,
              "a property in words of a thing in with that lies on nothing",
              p,
            )
        ),
    );
    if (r.tells !== undefined) {
      if (!tells.length || skill.makes.length || skill.given.length) {
        fail(id, "tells and with, and no given or makes", Object.keys(r));
      }
    }
    const costs = record(`${id}.costs`, r.costs);
    const lasts = stretches.length > 0;
    keys(`${id}.costs`, costs, ["success", lasts ? "per_min" : "minutes"]);
    atoms.push({
      ...skill,
      keeps: new Map(
        Object.entries(record(`${id}.keeps`, r.keeps ?? {})).map(([t, ps]) => {
          if (
            !skill.given.some((p) => p.noun === t) ||
            !skill.makes.some((p) => p.noun === t)
          ) fail(`${id}.keeps`, "a thing in both given and makes", t);
          const count = skill.makes.find((p) => p.noun === t)!.props
            .get("count");
          const was = skill.given.find((p) => p.noun === t)!.props;
          if (
            count && "lo" in count && count.lo.c > 1 &&
            JSON.stringify(count) !== JSON.stringify(was.get("count")) &&
            (ps === REST ||
              AMOUNTS.some((k) => (ps as string[]).includes(k)))
          ) {
            fail(
              `${id}.keeps`,
              'no "rest" and no amount of a thing that it turns into several',
              t,
            );
          }
          if (ps === REST) return [t, [REST]];
          for (const p of strings(`${id}.keeps.${t}`, ps)) {
            if (!hasProp(t, p)) fail(`${id}.keeps.${t}`, "its property", p);
            if (AMOUNTS.includes(p) && was.has(p)) {
              fail(`${id}.keeps.${t}`, "no amount that it uses up", p);
            }
          }
          return [t, ps as string[]];
        }),
      ),
      tells,
      success: number(`${id}.costs.success`, costs.success, 0.01, 1),
      minutes: lasts
        ? null
        : number(`${id}.costs.minutes`, costs.minutes, 0.01, 1440),
      per: lasts ? number(`${id}.costs.per_min`, costs.per_min, 0.01, 1440) : 1,
      practice: number(
        `${id}.practice_minutes`,
        r.practice_minutes,
        1,
        1_000_000,
      ),
      tips: r.tips === undefined ? [] : strings(`${id}.tips`, r.tips),
      whole: null,
    });
  }
  const kinds = new Map<string, string[]>();
  for (const [t, { kind }] of things) {
    kinds.set(kind, [...kinds.get(kind) ?? [], t]);
  }
  return { things, kinds, wholes, atoms };
}

// ---------- values ----------

// Sums of tolerances leave a last digit: 0.89 × 1348.3 is not quite 1200.
const near = (n: number) => 1e-6 * Math.max(1, Math.abs(n));
const round = (n: number) =>
  Number.isInteger(n) && Math.abs(n) < 1e9 ? n + 0 : Number(n.toPrecision(9));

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
const sayAll = (ps: Pattern<Val>[]): string =>
  ps.flatMap((p) =>
    p.props.size
      ? [...p.props].map(([k, v]) => `${p.noun}.${k} ${sayVal(v)}`)
      : [p.noun]
  ).join(", ");

// ---------- stretches ----------

const lasting = (makes: Pattern<Val>[]): number | undefined => {
  const v = makes.map((p) => p.props.get(MIN)).find((v) => v);
  return v && "lo" in v ? v.lo : undefined;
};
const stretchOf = (a: Atom) => a.makes.find((p) => p.props.has(MIN));
// The fewest and the most minutes of a stretch.
const span = (a: Atom): [number, number] => {
  const all = samples(a.sizes).map((s) =>
    lasting([fill(stretchOf(a)!, s, (n) => n)])!
  );
  return [Math.min(...all), Math.max(...all)];
};
// The mistakes of a stretch. Misses and false alarms are one: a learner trades
// one for the other.
const mistakes = (p: Pattern<RawVal>): Set<string> =>
  new Set(
    [...p.props].flatMap(([k, v]) =>
      k !== MIN && "lo" in v && v.hi.c !== Infinity
        ? [k.replace(/_(missed|false)$/, "")]
        : []
    ),
  );
// The skills that avoid only some of the mistakes of a longer list, for as long
// and as well. A learner passes each one before all of them at once.
// NOTE: The words find the parts. Alternative: a list of parts in each skill. It
// goes stale when a mistake is added.
export function partsOf(lib: Library, atom: Atom): Atom[] {
  const all = stretchOf(atom);
  if (!all) return [];
  const whole = fill(all, samples(atom.sizes)[0], (n) => n);
  const min = lasting([whole])!;
  const wide = mistakes(all);
  return lib.atoms.filter((b) => {
    const p = stretchOf(b);
    if (!p || p.noun !== all.noun) return false;
    const some = mistakes(p);
    if (some.size >= wide.size || [...some].some((m) => !wide.has(m))) {
      return false;
    }
    // Limits grow with the minutes, so one length stands for each.
    const own = fill(p, samples(b.sizes)[0], (n) => n);
    const scale = min / lasting([own])!;
    const [least, most] = span(b), [low, high] = span(atom);
    return least <= low + near(low) && high <= most + near(most) &&
      [...own.props].every(([k, v]) => {
        const limit = whole.props.get(k);
        if (!("lo" in v) || k === MIN) return true;
        if (v.hi === Infinity) {
          return !limit || !("lo" in limit) ||
            v.lo * scale >= limit.lo - near(limit.lo);
        }
        return limit !== undefined && "lo" in limit &&
          v.hi * scale <= limit.hi + near(limit.hi);
      });
  });
}
// Each atomic skill under some steps: inside the whole ones, and the parts.
const under = (lib: Library, steps: Step[]): Set<Atom> => {
  const out = new Set<Atom>();
  const walk = (s: Step) => {
    if (s.move.plan) stepsOf(s.move.plan).forEach(walk);
    else out.add(s.move.atom);
  };
  steps.forEach(walk);
  // A set walks over what is added on the way.
  for (const a of out) for (const b of partsOf(lib, a)) out.add(b);
  return out;
};
const stepsOf = (p: Plan): Step[] => [
  ...p.first,
  ...p.cases.flatMap((c) => c.steps),
];

// ---------- moves ----------

// Each way to read the nouns: a skill on a board works on a leg, and X is
// anything with the named properties. Each search asks again, so it is kept.
type Reading = { atom: Atom; m: Map<string, string>; made: string[] };
const read = new WeakMap<Atom, Reading[]>();
function readingsOf(lib: Library, atom: Atom): Reading[] {
  const old = read.get(atom);
  if (old) return old;
  const all = [...atom.given, ...atom.with, ...atom.makes];
  const needed = new Set(
    [...atom.given, ...atom.with].map((p) => p.noun),
  );
  let maps: Map<string, string>[] = [new Map()];
  for (const n of new Set(all.map((p) => p.noun))) {
    const props = all.filter((p) => p.noun === n).flatMap((
      p,
    ) => [...p.props.keys()]);
    const wild = /^[A-Z]$/.test(n);
    // Only a thing that is there can be a kind of another: a skill that makes a
    // board does not make a leg.
    const as = !wild
      ? needed.has(n) ? lib.kinds.get(n) ?? [n] : [n]
      : [...lib.things].filter(([, { props: has }]) =>
        !has.has(MIN) && props.every((p) => has.has(p))
      ).map(([t]) => t);
    maps = maps.flatMap((m) =>
      (n === TOLD ? [TOLD] : as)
        .filter((t) => ![...m.values()].includes(t))
        .map((t) => new Map(m).set(n, t))
    );
  }
  // The first thing that a whole skill makes is what it is for: nobody bakes a
  // pie to get a hot oven.
  const makes = atom.whole ? atom.makes.slice(0, 1) : atom.makes;
  const out = maps.map((m) => ({
    atom,
    m,
    made: makes.map((p) => m.get(p.noun) ?? p.noun),
  }));
  read.set(atom, out);
  return out;
}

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
  let grew = true, wants = 0;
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
        if (++wants > MAX_WANTS) {
          throw new Error(
            `expected at most ${MAX_WANTS} needs on the way to ${
              sayAll(goal)
            }, received more, the last ${at} ${
              sayVal(v)
            }. Too many sized skills change one property; delete some, or split the whole skill.`,
          );
        }
      }
    }
  };
  want(goal, []);
  const readings = atoms.flatMap((atom) => readingsOf(lib, atom));
  const out = new Map<string, Move>(), done = new Set<Reading>();
  while (grew) {
    grew = false;
    for (const reading of readings) {
      const { atom, m, made } = reading;
      // A skill with no size asks for the same things each time.
      if (done.has(reading) || !made.some((n) => nouns.has(n))) continue;
      const noun = (n: string) => m.get(n) ?? n;
      const before = new Set(atom.given.map((p) => p.noun));
      // NOTE: A step on `you` leads to the goal only by the activity that it
      // makes. Alternative: by `steps_wrong` too, as for any thing. All activities
      // share that count, so juggling would be a step to try in a crane lift.
      if (
        !(atom.whole ? atom.makes.slice(0, 1) : atom.makes).some((p) =>
          nouns.has(noun(p.noun)) &&
          ((!before.has(p.noun) && noun(p.noun) !== "you") ||
            [...p.props.keys()].some((k) =>
              (k !== "steps_wrong" || noun(p.noun) !== "you") &&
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
        const makes = atom.makes.map((p) => fill(p, s, noun));
        const inner = atom.whole && planned(lib, atom.whole, s);
        // No route at this size, so it is no step at this size. `check` reports
        // a failed search under its own skill, at the sizes that it samples.
        if (inner && (!("whole" in inner) || inner.spills)) continue;
        const min = inner?.minutes ?? atom.minutes ?? lasting(makes)!;
        const move: Move = out.get(key) ?? {
          atom,
          // NOTE: An hour is six stretches of 10 minutes in a row, so its chance
          // is multiplied six times. Alternative: a curve for tiredness. Nobody
          // has the numbers; end `for` where people tire.
          success: inner?.success ??
            atom.success ** (atom.minutes === null ? min / atom.per : 1),
          minutes: min,
          lasts: inner?.least ?? min,
          plan: inner,
          given: atom.given.map((p) => fill(p, s, noun)),
          with: atom.with.map((p) => fill(p, s, noun)),
          makes,
          keeps: new Map([...atom.keeps].map(([n, ps]) => [noun(n), ps])),
          tells: atom.tells.map(([n, p]) => [noun(n), p]),
        };
        out.set(key, move);
        if (!atom.sizes.size) done.add(reading);
        want([...move.given, ...move.with], via);
        if (out.size > MAX_MOVES) {
          throw new Error(
            `expected at most ${MAX_MOVES} skills with their sizes filled in on the way to ${
              sayAll(goal)
            }, received more, the last ${atom.id} at ${
              JSON.stringify(s)
            }. Split the whole skill, or give its atomic skills fewer sizes.`,
          );
        }
      }
    }
  }
  // A pie is no way to a hot oven where there are no apples.
  const there = new Set(
    [...start].flatMap(([n, item]) => [n, ...item.on.keys()]),
  );
  const rest = new Set(out.values());
  for (let n = -1; n !== there.size;) {
    n = there.size;
    for (const m of rest) {
      if (![...m.given, ...m.with].every((p) => there.has(p.noun))) continue;
      rest.delete(m);
      m.makes.forEach((p) => there.add(p.noun));
    }
  }
  return [...out.values()].filter((m) => !rest.has(m));
}

// ---------- search ----------

const countOf = (i: Item): number => {
  const c = i.props.get("count");
  return c && "lo" in c ? c.lo : 1;
};

// What the timing of a route depends on, on any thing.
type Scope = {
  // The highest age that a skill accepts of each `ageOf`, and each one whose age
  // some skill asks.
  most: Map<string, number>;
  aged: Set<string>;
  // The nouns that some skill uses up, and that some skill makes.
  spent: Set<string>;
  made: Set<string>;
};
const wholeSteps = new WeakMap<Skill, Atom>();
const asAtom = (w: Skill): Atom => {
  const old = wholeSteps.get(w);
  if (old) return old;
  const out: Atom = {
    ...w,
    keeps: new Map(),
    tells: [],
    success: 1,
    minutes: 0,
    per: 1,
    practice: 0,
    tips: [],
    whole: w,
  };
  wholeSteps.set(w, out);
  return out;
};
const ageOf = (noun: string, k: string): string => `${noun}.${k}`;
const scopes = new WeakMap<Library, Scope>();
function scopeOf(lib: Library): Scope {
  const old = scopes.get(lib);
  if (old) return old;
  const out: Scope = {
    most: new Map(),
    aged: new Set(),
    spent: new Set(),
    made: new Set(),
  };
  // Each skill of the library counts: a later route may ask for the age.
  // NOTE: An age belongs to one property of one thing. Alternative: key it by
  // the property alone. Then an age of one `missed` splits the states of every
  // thing with a `missed`, and each shared name slows the search.
  for (const a of lib.atoms) {
    for (const { m } of readingsOf(lib, a)) {
      for (const p of [...a.given, ...a.with]) {
        for (const [k, r] of p.ages) {
          const at = ageOf(m.get(p.noun)!, k);
          out.aged.add(at);
          if (r.hi === Infinity) continue;
          out.most.set(at, Math.max(out.most.get(at) ?? 0, r.hi));
        }
      }
    }
  }
  for (const a of [...lib.atoms, ...lib.wholes.map((w) => asAtom(w))]) {
    for (const { m } of readingsOf(lib, a)) {
      for (const p of a.given) out.spent.add(m.get(p.noun)!);
      for (const p of a.makes) out.made.add(m.get(p.noun)!);
      // A borrowed strap that is tied and untied again is in use by one step.
      if (a.whole) { for (const p of a.with) out.spent.add(m.get(p.noun)!); }
    }
  }
  scopes.set(lib, out);
  return out;
}

const START: Moment = { at: 0, since: new Map(), by: new Map() };
// The later of two moments. Each one stays a lower bound from each step.
const later = (a: Moment, b: Moment): Moment => {
  if (a === b || b === START) return a;
  if (a === START) return b;
  const since = new Map(a.since);
  for (const [k, n] of b.since) since.set(k, Math.max(since.get(k) ?? n, n));
  const by = new Map(a.by);
  for (const [k, n] of b.by) by.set(k, Math.min(by.get(k) ?? n, n));
  return { at: Math.max(a.at, b.at), since, by };
};
const plus = (m: Moment, n: number): Moment =>
  n === 0 ? m : {
    at: round(m.at + n),
    since: new Map([...m.since].map(([k, x]) => [k, round(x + n)])),
    by: m.by,
  };
const moments = (run: Run, f: (m: Moment) => Moment): Run => {
  const item = (i: Item): Item => ({
    props: i.props,
    ages: new Map([...i.ages].map(([k, a]) => [k, { ...a, end: f(a.end) }])),
    on: new Map([...i.on].map(([n, c]) => [n, item(c)])),
    made: f(i.made),
    used: f(i.used),
    took: f(i.took),
    unit: i.unit,
  });
  return {
    ...run,
    state: new Map([...run.state].map(([n, i]) => [n, item(i)])),
    gone: new Map([...run.gone].map(([n, m]) => [n, f(m)])),
    floor: f(run.floor),
    end: f(run.end),
  };
};

const pathOf = (p: { noun: string; on: string | null }): string =>
  p.on ? `${p.on}/${p.noun}` : p.noun;
const lies = (state: State, p: Pattern<Val>): Item | undefined =>
  (p.on ? state.get(p.on)?.on : state)?.get(p.noun);
const holds = (item: Item, k: string): Val | undefined =>
  item.props.get(k) ?? (k === "count" ? { lo: 1, hi: 1 } : undefined);

// What is there after a move, or null when the move does not fit.
// NOTE: A step starts after the steps that it needs, and not after the ones that
// happen to stand before it. So pasta stays fresh while a sauce simmers.
// Alternative: one clock for the route. Then each pair of dishes needs a rule on
// who can leave which pan. How well a cook overlaps them is part of the whole
// skill, and its trials test it; nothing here checks for a third hand.
function apply(run: Run, move: Move, scope: Scope): Run | null {
  const { state } = run;
  const needs = [...move.given, ...move.with];
  const found = new Map<string, Item>();
  for (const p of needs) {
    const item = lies(state, p);
    if (!item) return null;
    found.set(p.noun, item);
  }
  // A skill does one thing at a time: on two legs, it runs twice. Each thing
  // that it uses up has to be there as often, unless it names an amount.
  const share = (p: Pattern<Val>) => AMOUNTS.some((k) => p.props.has(k));
  const unitOf = (p: Pattern<Val>): string | null => {
    const units = AMOUNTS.filter((k) => p.props.has(k));
    return units.length === 1 ? units[0] : null;
  };
  const holder = (p: Pattern<Val>) => move.makes.some((m) => m.on === p.noun);
  const counts = new Set([
    ...move.given.filter((p) => !share(p)),
    ...move.with.filter(holder),
  ].map((p) => countOf(p.on ? state.get(p.on)! : found.get(p.noun)!)));
  if (counts.size > 1) return null;
  // To mind two toddlers is not to mind one of them, nor each in turn.
  if (
    lasting(move.makes) !== undefined &&
    needs.some((p) => !share(p) && countOf(found.get(p.noun)!) > 1)
  ) return null;
  const times = [...counts][0] ?? 1;
  for (const p of needs) {
    const item = found.get(p.noun)!;
    for (const [k, v] of p.props) {
      const h = holds(item, k);
      if (!h) return null;
      if (AMOUNTS.includes(k)) {
        const need = "lo" in v ? v.lo * times : 0;
        if (!("lo" in h) || h.lo < need - near(need)) return null;
      } else if (!within(h, v)) return null;
    }
    // A whole skill draws its own lines, so it starts on a blank board.
    if (
      move.plan && !p.on &&
      [...item.on.keys()].some((n) =>
        !needs.some((q) => q.on === p.noun && q.noun === n)
      )
    ) return null;
    // An age that nobody knows fits nothing.
    if ([...p.ages.keys()].some((k) => !item.ages.has(k))) return null;
  }
  for (const p of move.makes) {
    const place = p.on ? state.get(p.on)?.on : state;
    if (
      place?.has(p.noun) && !move.given.some((g) => g.noun === p.noun)
    ) return null;
  }

  const renewed = new Set(
    move.with.filter((_, i) => move.plan?.renews.has(move.atom.with[i].noun))
      .map((p) => p.noun),
  );
  let start = run.floor;
  const need = (m: Moment, lo = 0) => start = later(start, plus(m, lo));
  for (const p of move.given) {
    const item = found.get(p.noun)!;
    need(item.made);
    need(item.used);
    // Two cooks can take their grams of flour in any order, but the one who
    // turns the rest into something else comes last.
    if (
      unitOf(p) === null || unitOf(p) !== item.unit ||
      move.makes.some((m) => m.noun === p.noun)
    ) need(item.took);
    for (const c of item.on.values()) {
      [c.made, c.used, c.took].forEach((m) => need(m));
    }
  }
  for (const p of move.with) {
    need(found.get(p.noun)!.made);
    need(found.get(p.noun)!.took);
    if (!renewed.has(p.noun)) continue;
    const item = found.get(p.noun)!;
    need(item.used);
    for (const c of item.on.values()) [c.made, c.used].forEach((m) => need(m));
  }
  for (const p of move.makes) {
    const gone = run.gone.get(pathOf(p));
    if (gone) need(gone);
  }
  if (move.plan) {
    for (const [at, m] of run.gone) {
      if (needs.some((p) => !p.on && at.startsWith(`${p.noun}/`))) need(m);
    }
  }
  // The last run starts after the others.
  const runs = move.lasts * (times - 1);
  const waits: Step["waits"] = [];
  const ends: { step: number; end: Moment; most: number }[] = [];
  for (const p of needs) {
    for (const [k, r] of p.ages) {
      const { step, end, young, spread } = found.get(p.noun)!.ages.get(k)!;
      // The wait says when; the thing itself says after which step.
      need({ ...end, by: new Map() }, r.lo - young);
      waits.push({ step, lo: r.lo, hi: r.hi, young, spread });
      if (r.hi === Infinity) continue;
      ends.push({ step, end, most: r.hi - young - spread - runs });
    }
  }
  if (
    ends.some(({ step, most }) =>
      (start.since.get(step) ?? -Infinity) > most + near(most)
    )
  ) return null;
  // What goes off is made late enough, and so is all that follows from it.
  const me = run.steps.length;
  const goesOff = move.makes.some((p) =>
    [...p.props.keys()].some((k) => scope.most.has(ageOf(p.noun, k)))
  );
  const lasts = move.lasts * times;
  // Seen from the end of this step, its start is some minutes ago.
  const seenFrom: Moment = goesOff
    ? { ...start, since: new Map(start.since).set(me, -lasts) }
    : start;
  let now = run;
  for (const { step, end, most } of ends) {
    const from = plus(seenFrom, -most);
    if (
      from.at <= end.at &&
      [...from.since].every(([k, n]) => n <= (end.since.get(k) ?? -Infinity))
    ) continue;
    now = moments(now, (m) => {
      const n = m.since.get(step);
      return n === undefined ? m : { ...later(m, plus(from, n)), by: m.by };
    });
  }

  const own = { ...plus(start, lasts), by: new Map([[me, 0]]) };
  const end: Moment = goesOff
    ? { ...own, since: new Map(own.since).set(me, 0) }
    : own;
  const next: State = new Map(now.state);
  const gone = new Map(now.gone);
  // The things of a place, as a copy that this step can edit.
  const placeOf = (on: string | null): Map<string, Item> | undefined => {
    const under = on === null ? undefined : next.get(on);
    if (on === null || !under) return on === null ? next : undefined;
    const copy = { ...under, on: new Map(under.on) };
    next.set(on, copy);
    return copy.on;
  };
  const touch = (noun: string, on: string | null) => {
    const place = placeOf(on), item = place?.get(noun);
    if (item) place!.set(noun, { ...item, used: later(item.used, end) });
  };
  for (const p of needs) {
    // A line that is used up leaves its board; the board waits for that.
    if (p.on) touch(p.on, null);
  }
  for (const p of move.with) {
    touch(p.noun, p.on);
    if (!renewed.has(p.noun)) continue;
    // It is as it was, but nobody knows since when, and it lost its lines.
    const item = next.get(p.noun)!;
    next.set(p.noun, { ...item, made: end, ages: new Map(), on: new Map() });
  }
  const was = new Map(
    move.given.map((p) => [p.noun, lies(now.state, p)!]),
  );
  for (const p of move.given) {
    const place = placeOf(p.on);
    // Gone already, with the thing that it lay on.
    if (!place?.has(p.noun)) continue;
    const item = place.get(p.noun)!;
    const left = [...p.props].flatMap(([k, v]): [string, Range][] => {
      const h = holds(item, k)!;
      return AMOUNTS.includes(k) && "lo" in v && "lo" in h
        ? [[k, {
          lo: round(h.lo - v.lo * times),
          hi: round(h.hi - v.lo * times),
        }]]
        : [];
    });
    if (left.length && left.every(([, r]) => r.lo > near(r.lo))) {
      place.set(p.noun, {
        ...item,
        props: new Map([...item.props, ...left]),
        // Two boards of three keep their lines; the rest of a rod may not.
        on: left.every(([k]) => k === "count") ? item.on : new Map(),
        took: later(item.took, end),
        unit: item.took === START || item.unit === unitOf(p) ? unitOf(p) : null,
      });
    } else {
      place.delete(p.noun);
      gone.set(pathOf(p), later(later(item.used, item.took), end));
      // What lay on it can lie on the next one.
      for (const k of gone.keys()) {
        if (k.startsWith(`${p.noun}/`) && !p.on) gone.delete(k);
      }
    }
  }
  for (const [i, p] of move.makes.entries()) {
    const raw = move.atom.makes[i];
    const out = move.plan?.outs.get(pathOf(raw));
    const place = placeOf(p.on);
    if (!place || place.has(p.noun)) return null;
    const old = was.get(p.noun);
    const props = new Map<string, Val>(), ages: Item["ages"] = new Map();
    const keep = move.keeps.get(p.noun) ?? [];
    const used = move.given.find((g) => g.noun === p.noun)?.props;
    for (const [k, v] of old?.props ?? []) {
      if (k === "count" || !(keep.includes(k) || keep[0] === REST)) continue;
      if (AMOUNTS.includes(k) && used?.has(k)) continue;
      props.set(k, v);
      const age = old!.ages.get(k);
      if (age) ages.set(k, age);
    }
    for (const [k, v] of p.props) {
      props.set(k, v);
      const age = move.plan ? out?.ages.get(k) : { young: 0, spread: 0 };
      if (scope.aged.has(ageOf(p.noun, k)) && age) {
        ages.set(k, {
          step: me,
          end,
          young: age.young,
          spread: age.spread + runs,
        });
      } else ages.delete(k);
    }
    const count = p.props.get("count");
    const made = (count && "lo" in count ? count.lo : 1) * (p.on ? 1 : times);
    if (made > MAX_COUNT) {
      throw new Error(
        `expected at most ${MAX_COUNT} of one thing, received ${made} of ${p.noun} from ${move.atom.id}. No quicker route was found; look for a skill that turns a thing into more of the same.`,
      );
    }
    if (made > 1) props.set("count", { lo: made, hi: made });
    gone.delete(pathOf(p));
    place.set(p.noun, {
      props,
      ages,
      on: new Map(),
      made: out?.free
        ? { ...plus(end, -out.free), by: new Map([[me, out.free]]) }
        : end,
      used: START,
      took: START,
      unit: null,
    });
    if (p.on) touch(p.on, null);
  }
  return {
    state: next,
    gone,
    floor: now.floor,
    end: later(now.end, end),
    work: round(run.work + move.minutes * times),
    steps: [...run.steps, { move, times, after: start.by, waits }],
  };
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
const key = (state: State): string =>
  [...state].map(([n, i]) =>
    `${n}{${write(i.props)}}${i.on.size ? `[${key(i.on)}]` : ""}`
  ).sort().join(";");
// What a later step can tell apart, and each number that it wants low: of two
// ways to the same things, one that is no later on any of them is enough.
function sign(run: Run, scope: Scope): { same: string; low: number[] } {
  const items: [string, Item][] = [];
  const walk = (state: State, at: string) => {
    for (const [n, i] of [...state].sort(([a], [b]) => a < b ? -1 : 1)) {
      items.push([`${at}${n}`, i]);
      walk(i.on, `${at}${n}/`);
    }
  };
  walk(run.state, "");
  const ages = items.flatMap(([n, i]) =>
    [...i.ages].sort(([a], [b]) => a < b ? -1 : 1)
      .map(([k, a]) => ({
        at: `${n}.${k}`,
        k: ageOf(n.split("/").at(-1)!, k),
        ...a,
      }))
  );
  const off = ages.filter((a) => scope.most.has(a.k));
  const low = [run.work];
  const add = (m: Moment) => {
    low.push(m.at);
    // Past the highest age that a skill accepts, it is just "too old".
    for (const a of off) {
      low.push(
        Math.min(m.since.get(a.step) ?? -1e6, scope.most.get(a.k)! + 1),
      );
    }
  };
  add(run.end);
  add(run.floor);
  for (const [n, i] of items) {
    add(i.made);
    if (!scope.spent.has(n.split("/").at(-1)!)) continue;
    add(i.used);
    add(i.took);
  }
  for (const a of ages) {
    add(a.end);
    // Either end of it can matter, so ways that differ here stay apart.
    low.push(-a.young, a.young + a.spread);
  }
  const gone = [...run.gone]
    .filter(([n]) => scope.made.has(n.split("/").at(-1)!))
    .sort(([a], [b]) => a < b ? -1 : 1);
  for (const [, m] of gone) add(m);
  return {
    same: [
      key(run.state),
      ages.map((a) => a.at),
      gone.map(([n]) => n),
      items.map(([, i]) => i.unit),
    ].join(
      "|",
    ),
    low,
  };
}

const meets = (state: State, goal: Pattern<Val>[]): boolean =>
  goal.every((p) => {
    const item = lies(state, p);
    return item !== undefined && [...p.props].every(([k, v]) => {
      const h = holds(item, k);
      return h !== undefined && within(h, v);
    });
  });
// Whether each thing that was only borrowed is as it was, and holds only what
// the goal puts there. A range is the same only while no step remakes the thing.
const returned = (state: State, back: State, goal: Pattern<Val>[]): boolean =>
  [...back].every(([n, was]) => {
    const now = state.get(n);
    return now !== undefined &&
      [...now.on.keys()].every((k) =>
        goal.some((p) => p.noun === k && p.on === n)
      ) &&
      (now.props === was.props ||
        (write(now.props) === write(was.props) &&
          [...now.props.values()].every((v) =>
            "words" in v ? v.words.length === 1 : v.lo === v.hi
          )));
  });

// The quickest route from a state to a goal, or null.
// NOTE: Quickest is the lowest of the larger of two times: all the work, and the
// longest chain of steps with its waits. One person can do no better.
// Alternative: the best chance. It picks the slow method each time that a quick
// one is good enough.
function route(
  lib: Library,
  atoms: Atom[],
  begin: Run,
  goal: Pattern<Val>[],
  back: State,
): Run | null {
  const start = begin.state;
  const can = moves(lib, atoms, start, goal);
  const scope = scopeOf(lib);
  // A step changes something: a pole that stands is not stood up again. A tip
  // that dries out is tinned again.
  const fresh = new Set(
    can.filter((move) =>
      move.makes.some((p) =>
        [...p.props.keys()].some((k) => scope.aged.has(ageOf(p.noun, k)))
      )
    ),
  );
  // Nothing makes this part of the goal, so no order of steps will.
  const from = (noun: string, k: string): (Val | undefined)[] => [
    start.get(noun)?.props.get(k),
    ...[...start.values()].map((i) => i.on.get(noun)?.props.get(k)),
    ...can.flatMap((m) =>
      m.makes.filter((p) => p.noun === noun).map((p) => p.props.get(k))
    ),
  ];
  if (
    goal.some((p) =>
      [...p.props].some(([k, v]) =>
        !AMOUNTS.includes(k) && !from(p.noun, k).some((x) => x && within(x, v))
      )
    )
  ) return null;
  // The minutes of each stretch that the goal still lacks. Without them, the
  // search tries each thing that is quicker than a drive before the drive.
  const ahead = (state: State): number =>
    goal.reduce(
      (n, p) => n + (state.has(p.noun) ? 0 : lasting([p]) ?? 0),
      0,
    );
  type Node = { least: number; run: Run };
  const node = (run: Run): Node => ({
    least: Math.max(round(run.work + ahead(run.state)), run.end.at),
    run,
  });
  // A binary heap: the quickest node first, then the least work, then the
  // shortest.
  const queue: Node[] = [];
  const before = (a: Node, b: Node) =>
    (a.least - b.least || a.run.work - b.run.work ||
      a.run.steps.length - b.run.steps.length) < 0;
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
  push(node(begin));
  const seen = new Map<string, number[][]>();
  let states = 0;
  for (let top = pop(); top; top = pop()) {
    const { run } = top;
    const { same, low } = sign(run, scope);
    const others = seen.get(same) ?? [];
    if (others.some((o) => o.every((n, i) => n <= low[i] + near(low[i])))) {
      continue;
    }
    seen.set(same, [...others, low]);
    if (++states > MAX_STATES) {
      throw new Error(
        `expected a route to ${
          sayAll(goal)
        } within ${MAX_STATES} states, received none after ${states}. The skills around it leave too many orders open; split the whole skill in two.`,
      );
    }
    if (meets(run.state, goal) && returned(run.state, back, goal)) return run;
    if (run.steps.length === MAX_STEPS) continue;
    const plain = key(run.state);
    for (const move of can) {
      const r = apply(run, move, scope);
      if (r && (fresh.has(move) || key(r.state) !== plain)) push(node(r));
    }
  }
  return null;
}

const asRun = (state: State): Run => ({
  state,
  gone: new Map(),
  floor: START,
  end: START,
  work: 0,
  steps: [],
});
const asState = (ps: Pattern<Val>[]): State => {
  const out: State = new Map();
  for (const p of ps.toSorted((a, b) => Number(!!a.on) - Number(!!b.on))) {
    (p.on ? out.get(p.on)!.on : out)
      .set(p.noun, {
        props: p.props,
        ages: new Map(),
        on: new Map(),
        made: START,
        used: START,
        took: START,
        unit: null,
      });
  }
  return out;
};

const chance = (steps: Step[]) =>
  steps.reduce((p, s) => p * s.move.success ** s.times, 1);
const minutes = (steps: Step[]) =>
  steps.reduce((m, s) => m + s.move.minutes * s.times, 0);

// When each step of each case ends, at the soonest, or null when no times serve
// them all: each case follows the same steps at the same times up to the look.
// NOTE: Each case finds its steps alone, and then all share one timetable.
// Alternative: search the cases together. It has the states of each one times
// those of the others; this can report "no route" where a slower one would fit.
function together(first: Step[], cases: Step[][]): number[][] | null {
  const all: { s: Step; at: (i: number) => number; told: boolean }[] = [
    ...first.map((s) => ({ s, at: (i: number) => i, told: false })),
  ];
  for (const c of cases) {
    const from = all.length - first.length;
    const at = (i: number) => i < first.length ? i : i + from;
    all.push(...c.map((s) => ({ s, at, told: first.length > 0 })));
  }
  const starts = all.map(() => 0);
  const lasts = (s: Step) => s.move.lasts * s.times;
  const runs = (s: Step) => s.move.lasts * (s.times - 1);
  // Each round settles one more step of a chain; a loop never settles.
  for (let turn = 0; turn <= all.length; turn++) {
    let moved = false;
    const least = (i: number, n: number) => {
      if (n <= starts[i] + near(n)) return;
      starts[i] = n;
      moved = true;
    };
    for (const [j, { s, at, told }] of all.entries()) {
      const after = (i: number, lo: number) =>
        least(j, starts[i] + lasts(all[i].s) + lo);
      if (told) after(first.length - 1, 0);
      for (const [i, free] of s.after) after(at(i), -free);
      for (const w of s.waits) {
        const i = at(w.step), maker = all[i].s;
        after(i, w.lo - w.young);
        if (w.hi === Infinity) continue;
        least(
          i,
          starts[j] + runs(s) + w.young + w.spread - w.hi - lasts(maker),
        );
      }
    }
    if (!moved) {
      const ends = all.map(({ s }, i) => starts[i] + lasts(s));
      let from = first.length;
      return cases.map((c) => {
        from += c.length;
        return [
          ...ends.slice(0, first.length),
          ...ends.slice(from - c.length, from),
        ];
      });
    }
  }
  return null;
}

// The steps of a whole skill at one set of sizes, or the reason that it has none.
// NOTE: The chance is the worst case's, never the average: an average of 50%
// can hide "always fixes a break, never a short". Alternative: weigh the cases.
// Nobody knows the weights.
// NOTE: A whole skill can be one step of each whole skill below it in the file.
// Alternative: of any one. Two that use each other then have no end.
// NOTE: The big steps come first: a skill inside one of them is a step of its own
// only when there is no route without it. Alternative: the quickest of all. It
// mixes the steps of two dishes, and has too many orders to search. So a big step
// can be slower than the few small ones that would do.
export function plan(lib: Library, whole: Skill, sizes: Sizes): Plan | string {
  const out = planned(lib, whole, sizes);
  if (out instanceof Error) throw out;
  return "none" in out ? out.none : out;
}

type Planned = Plan | { none: string } | Error;
const made = new WeakMap<Library, Map<string, Planned>>();
function planned(lib: Library, whole: Skill, sizes: Sizes): Planned {
  const plans = made.get(lib) ?? new Map<string, Planned>();
  made.set(lib, plans);
  const at = JSON.stringify([whole.id, sizes]);
  const old = plans.get(at);
  if (old !== undefined) return old;
  const atoms = lib.atoms.filter((a) => !a.tells.length);
  const big = lib.wholes.slice(0, lib.wholes.findIndex((w) => w === whole)).map(
    asAtom,
  );
  const all = [...atoms, ...big];
  const [given, goal] = [[...whole.given, ...whole.with], whole.makes].map((
    ps,
  ) => ps.map((p) => fill(p, sizes, (n) => n)));
  const attempt = <T>(search: () => T): T | Error => {
    try {
      return search();
    } catch (e) {
      // Only a search that gives up throws a plain error; the rest are bugs.
      if (e instanceof Error && e.constructor === Error) return e;
      throw e;
    }
  };
  const can = attempt(() => moves(lib, all, asState(given), goal));
  const inside = can instanceof Error
    ? new Set<Atom>()
    : under(lib, can.flatMap((m) => m.plan ? stepsOf(m.plan) : []));
  let out: Planned = { none: "" };
  for (const makers of [all.filter((a) => !inside.has(a)), all]) {
    const p = attempt(() => planWith(lib, makers, whole, sizes));
    const now = typeof p === "string" ? { none: p } : p;
    // A search that finds nothing takes no plan away.
    if ("whole" in now || !("whole" in out)) out = now;
    if (!inside.size) break;
    if ("whole" in now && stepsOf(now).some((s) => s.move.plan)) break;
  }
  plans.set(at, out);
  return out;
}

function planWith(
  lib: Library,
  makers: Atom[],
  whole: Skill,
  sizes: Sizes,
): Plan | string {
  const same = (n: string) => n;
  const start = asState(
    [...whole.given, ...whole.with].map((p) => fill(p, sizes, same)),
  );
  // What comes `with` a whole skill comes back as it was.
  const goal = [...whole.makes, ...whole.with].map((p) => fill(p, sizes, same));
  // The borrowed things as a case knows them, unless a step remade them.
  const back = (end: State, now: State): State =>
    new Map(whole.with.map(({ noun }) => {
      const was = start.get(noun)!;
      return [
        noun,
        end.get(noun)?.props === was.props ? now.get(noun)! : was,
      ];
    }));
  const done = (
    first: Step[],
    cases: Case[],
    runs: Run[],
    ends: number[][],
  ): Plan => {
    const steps = [...first, ...cases.flatMap((c) => c.steps)];
    const least = Math.max(0, ...ends.flat());
    // How long before the end a thing was last in use, and its ages: the least
    // and the most of all cases.
    const outOf = (p: Pattern<RawVal>) => {
      const each = runs.map((run, c) => {
        const item = lies(run.state, { ...p, props: new Map() })!;
        const over = [item.made, item.used, item.took].flatMap((m) =>
          [...m.by].map(([i, free]) => ends[c][i] - free)
        );
        const ages = [...item.ages].map(([k, a]): [string, Age] => [k, {
          young: round(least - ends[c][a.step] + a.young),
          spread: a.spread,
        }]);
        return {
          free: round(least - Math.max(0, ...over)),
          ages: new Map(ages),
        };
      });
      const [one, ...others] = each;
      const ages = [...one.ages].flatMap(([k, a]): [string, Age][] => {
        const all = [a, ...others.flatMap((o) => o.ages.get(k) ?? [])];
        if (all.length < each.length) return [];
        const young = Math.min(...all.map((x) => x.young));
        const old = Math.max(...all.map((x) => x.young + x.spread));
        return [[k, { young, spread: round(old - young) }]];
      });
      return {
        free: Math.min(...each.map((e) => e.free)),
        ages: new Map(ages),
      };
    };
    const slow = cases.toSorted((a, b) => minutes(b.steps) - minutes(a.steps));
    const uses = new Map<string, number>();
    // Cleaned wheat is still the start's, and sifted flour is new.
    const own = new Set(whole.given.map((p) => p.noun));
    for (const s of [...first, ...slow[0].steps]) {
      for (const p of s.move.given) {
        if (!own.has(p.noun)) continue;
        for (const [k, v] of p.props) {
          if (!AMOUNTS.includes(k) || !("lo" in v)) continue;
          const at = `${p.noun} ${k}`;
          uses.set(at, round((uses.get(at) ?? 0) + v.lo * s.times));
        }
      }
      const amount = (p?: Pattern<Val>) =>
        !p || AMOUNTS.some((k) => p.props.has(k));
      for (const p of s.move.makes) {
        const was = s.move.given.find((g) => g.noun === p.noun);
        if (amount(p) || amount(was)) own.delete(p.noun);
      }
    }
    return {
      whole,
      sizes,
      first,
      cases,
      success: chance(first) * Math.min(...cases.map((c) => chance(c.steps))),
      minutes: minutes(first) + minutes(slow[0].steps),
      least,
      practice: [...under(lib, steps)].reduce((n, a) => n + a.practice, 0),
      uses,
      outs: new Map(whole.makes.map((p) => [pathOf(p), outOf(p)])),
      spills: runs.some((run) =>
        whole.makes.some((p) => {
          const item = lies(run.state, { ...p, props: new Map() })!;
          return (!p.props.has("count") && countOf(item) > 1) ||
            [...item.on.keys()].some((n) =>
              !whole.makes.some((q) => q.on === p.noun && q.noun === n)
            );
        })
      ),
      renews: new Set(
        steps.flatMap(({ move }) => [
          ...move.given.map((p) => p.on ?? p.noun),
          ...move.makes.flatMap((p) => p.on ?? []),
          ...move.with.filter((_, i) =>
            move.plan?.renews.has(move.atom.with[i].noun)
          ).map((p) => p.noun),
        ]),
      ),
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

  const straight = route(lib, makers, asRun(start), goal, back(start, start));
  if (straight) {
    const cases = [{ when: "", steps: straight.steps }];
    return done([], cases, [straight], together([], [straight.steps])!);
  }
  const tellers = lib.atoms.filter((a) => a.tells.length)
    .sort((a, b) => a.minutes! - b.minutes!);
  // NOTE: One teller, as early as its needs allow. Alternative: a teller at each
  // point of a route. It serves a step whose output varies, and no skill has
  // one yet; "no route" reports it.
  const told: Pattern<RawVal & Val> = {
    noun: TOLD,
    props: new Map(),
    ages: new Map(),
    on: null,
  };
  let clash = "";
  for (const teller of tellers) {
    const way = route(
      lib,
      [...makers, { ...teller, makes: [told] }],
      asRun(start),
      [
        told,
      ],
      new Map(),
    );
    if (!way) continue;
    way.state.delete(TOLD);
    // Nobody acts on a case before the look that tells it.
    way.floor = way.end;
    // Of two lamps, each can have its own fault.
    const tells = way.steps.at(-1)!.move.tells;
    if (tells.some(([n]) => countOf(way.state.get(n)!) > 1)) continue;
    const cases: Case[] = [];
    const runs: Run[] = [];
    for (const c of split(way.state, tells)) {
      const r = route(
        lib,
        makers,
        { ...way, state: c.state },
        goal,
        back(way.state, c.state),
      );
      if (!r) break;
      cases.push({ when: c.when, steps: r.steps.slice(way.steps.length) });
      runs.push(r);
      if (cases.length > LIMITS["cases in one skill"]) break;
    }
    if (
      cases.length <= LIMITS["cases in one skill"] &&
      cases.length < split(way.state, tells).length
    ) continue;
    const ends = together(way.steps, cases.map((c) => c.steps));
    if (ends) return done(way.steps, cases, runs, ends);
    clash = teller.id;
  }
  if (clash) {
    return `no route: no times for the steps before ${clash} serve each case that it tells. Loosen an age, or make the thing that goes off after the look`;
  }
  // Nothing works: say which case fails, or what nobody can tell apart.
  const open = [...start].flatMap(([n, i]) =>
    [...i.props].flatMap(([p, v]): [string, string][] =>
      "words" in v && v.words.length > 1 ? [[n, p]] : []
    )
  );
  const bad = split(start, open).find((c) =>
    !route(lib, makers, asRun(c.state), goal, back(start, c.state))
  );
  return bad
    ? `no route${bad.when && ` when it starts with ${bad.when}`}${
      whole.sizes.size ? ` at ${JSON.stringify(sizes)}` : ""
    }. Add the missing skill, or narrow the given. A step loses each property that it does not keep, and a route ends at ${MAX_STEPS} steps`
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
      for (
        const a of under(lib, steps.flat())
      ) onRoute.add(a.id);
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

  const parts = new Map(lib.atoms.map((a) => [a, partsOf(lib, a)]));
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
    const twin = JSON.stringify([
      [s.given, s.with, s.makes].map((ps) =>
        ps.map((p) => [p.noun, p.on, [...p.props].sort(), [...p.ages].sort()])
          .sort()
      ),
      [...s.sizes],
      "tells" in s ? s.tells : [],
    ]);
    if (same.has(twin)) {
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
    const all = stretchOf(a) && mistakes(stretchOf(a)!);
    if (all && all.size > 1) {
      const alone = new Set(
        parts.get(a)!.flatMap((b) => [...mistakes(stretchOf(b)!)]),
      );
      const never = [...all].filter((m) => !alone.has(m));
      if (never.length) {
        problems.push(
          `${a.id}: no smaller skill, as long and as strict, avoids ${
            never.join(", ")
          } with fewer mistakes to watch. Add one`,
        );
      }
    }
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
    // NOTE: A step that sets a new state counts its own wrong steps, and starts
    // from a clean count unless a whole skill starts there with no count. Alternative: let
    // it keep the count, or ask for none. Then its 0 is an earlier step's, or
    // wipes out an earlier fault. A step that moves on by another property, such
    // as `known`, goes unseen: most of those state their results as properties.
    for (const { noun, props } of a.makes) {
      if (!lib.things.get(noun)?.props.has("steps_wrong")) continue;
      const states = (ps: Map<string, unknown>) =>
        [...ps.keys()].filter((p) =>
          noun === "you"
            ? p !== "steps_wrong" && !p.endsWith("_age_min")
            : p === "state"
        );
      const ps = a.keeps.get(noun) ?? [];
      if (
        states(props).length && !props.has("steps_wrong") &&
        (ps.includes(REST) || ps.includes("steps_wrong"))
      ) {
        problems.push(
          `${a.id}: sets the state of ${noun} and keeps the steps_wrong of an earlier step. Add "steps_wrong": 0 to its makes`,
        );
      }
      const was = a.given.find((p) => p.noun === noun)?.props;
      if (!was || was.has("steps_wrong") || !props.has("steps_wrong")) continue;
      for (const p of states(was)) {
        const from = JSON.stringify(was.get(p));
        if (
          !lib.wholes.some((w) =>
            w.given.some((g) =>
              g.noun === noun && !g.props.has("steps_wrong") &&
              JSON.stringify(g.props.get(p)) === from
            )
          )
        ) {
          problems.push(
            `${a.id}: wipes out the steps_wrong of the step that set ${noun}.${p}. Add "steps_wrong": 0 to its given`,
          );
        }
      }
    }
    if (a.tells.length || needs.some((p) => /^[A-Z]$/.test(p.noun))) {
      continue;
    }
    const sizes = samples(a.sizes)[0];
    const r = attempt(a.id, () =>
      route(
        lib,
        // To drive well is also to stay in the lane, so a part is no shortcut.
        lib.atoms.filter((b) =>
          b !== a && !b.tells.length &&
          !parts.get(b)!.includes(a)
        ),
        asRun(asState(needs.map((p) => fill(p, sizes, (n) => n)))),
        a.makes.map((p) => fill(p, sizes, (n) => n)),
        new Map(),
      ));
    if (r && !r.steps.length) {
      problems.push(`${a.id}: makes nothing that its given does not hold`);
    }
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
  for (const s of all) {
    const atom = "tips" in s;
    for (const p of [...s.given, ...s.with, ...s.makes]) {
      if (p.on) used.set(kindOf(p.on), used.get(kindOf(p.on)) ?? new Set());
      const words = [...p.props].flatMap(([k, v]) =>
        "words" in v ? v.words.map((w) => `${k} ${w}`) : []
      );
      const props = [...p.props.keys(), ...p.ages.keys()];
      const nouns = /^[A-Z]$/.test(p.noun)
        ? [...lib.things].filter(([t, { kind, props: has }]) =>
          t === kind && props.every((k) => has.has(k))
        ).map(([t]) => t)
        : [kindOf(p.noun)];
      for (const n of nouns) {
        used.set(n, new Set([...used.get(n) ?? [], ...props, ...words]));
        const wants = atom ? !s.makes.includes(p) : !s.given.includes(p);
        if (wants) props.forEach((k) => asked.add(`${n}.${k}`));
      }
    }
  }
  for (const a of lib.atoms) {
    for (const p of a.makes.filter((p) => !/^[A-Z]$/.test(p.noun))) {
      for (const k of p.props.keys()) {
        if (k !== "count" && !asked.has(`${kindOf(p.noun)}.${k}`)) {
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
    limit(
      t === "you" ? "properties of you" : "properties of one thing",
      t,
      props.size - 1,
    );
    if (!used.has(t)) problems.push(`${t}: a thing that no skill uses`);
    for (const [p, type] of props) {
      if (p === "count") continue;
      if (!used.get(t)?.has(p)) {
        problems.push(`${t}.${p}: a property that no skill uses`);
      }
      if (!Array.isArray(type)) continue;
      limit("words for one property", `${t}.${p}`, type.length);
      for (const w of type) {
        if (!used.get(t)?.has(`${p} ${w}`)) {
          problems.push(`${t}.${p}: the word "${w}", which no skill uses`);
        }
      }
    }
  }
  return { plans, problems };
}

// ---------- standards ----------

// NOTE: A skill lists the standards that it covers. Alternative: a table of
// standards, each with its skills. A skill that then tests less leaves its claim
// behind in another file.
// NOTE: Literacy counts reading stories (RL) and texts of real life (RI), writing
// (W), and speaking (SL), which hold for any language. The language strand (L) and
// the letter strand (RF) stay out: they test English spelling and grammar.
// Alternative: count them. The library then needs a copy for each language.
// NOTE: The strands for other school subjects (RH, RST, WHST) stay out: they ask
// for the same reading and writing again in history and science class. The anchor
// standards (CCRA) are the headings of all strands. Alternative: count both. One
// skill then counts three times.
// NOTE: "Formal English" in a standard reads as the formal speech of the
// learner's own language, and US founding texts and set authors stay uncovered.
// NOTE: A standard with parts counts only as its parts, and the eight practices,
// which hold for every grade, do not count. Alternative: count each row. A
// parent then counts twice, and nobody can test "make sense of problems".
const STANDARDS = {
  maths: { source: "Common Core Mathematics", codes: /^(?!MP\d$)/ },
  literacy: {
    source: "Common Core English Language Arts",
    codes: /^(RL|RI|W|SL)\./,
  },
};
export function coverage(
  lib: Library,
): Record<keyof typeof STANDARDS, { all: number; missing: string[] }> {
  const path = new URL(
    "../data/learningcommons/graph.jsonl.gz",
    import.meta.url,
  ).pathname;
  const rows = new TextDecoder().decode(gunzipSync(Deno.readFileSync(path)))
    .trimEnd().split("\n").map((l) => JSON.parse(l));
  const sources: string[] = rows.find((r) => r.k === "attributions").statements;
  const claimed = new Set(
    [...lib.wholes, ...lib.atoms].flatMap((s) => s.covers),
  );
  const strange = new Set(claimed);
  const count = ({ source, codes }: { source: string; codes: RegExp }) => {
    const found = new Set<string>(
      rows.filter((r) =>
        r.k === "item" && r.code && r.type !== "Content Standard" &&
        sources[r.attribution].includes(source) && codes.test(r.code)
      ).map((r) => r.code),
    );
    const parents = new Set(
      [...found].flatMap((c) => {
        const parts = c.split(".");
        return parts.map((_, i) => parts.slice(0, i).join("."));
      }),
    );
    const leaves = [...found].filter((c) => !parents.has(c));
    if (!leaves.length) {
      throw new Error(
        `${path}: expected standards whose attribution holds "${source}", received none. Download the extract again: data/download.ts.`,
      );
    }
    for (const c of leaves) strange.delete(c);
    return {
      all: leaves.length,
      missing: leaves.filter((c) => !claimed.has(c)),
    };
  };
  const out = {
    maths: count(STANDARDS.maths),
    literacy: count(STANDARDS.literacy),
  };
  if (strange.size) {
    throw new Error(
      `${PATH}: covers: expected codes of Common Core maths, reading (RL, RI), writing (W), or speaking (SL) standards that have no parts, received ${
        [...strange].join(", ")
      }. Take each code from ${path}.`,
    );
  }
  return out;
}

if (import.meta.main) {
  const lib = decode(Deno.readTextFileSync(PATH));
  const { plans, problems } = check(lib);
  // One line for each chain of steps. `all` are the steps from the start, and the
  // ones before `from` are printed already.
  const lines = (all: Step[], from: number): string[] => {
    const name = (i: number) => {
      const { move: { atom } } = all[i];
      const twins = all.map((s, j) => s.move.atom === atom ? j : -1)
        .filter((j) => j >= 0);
      return twins.length > 1 ? `${atom.id} ${twins.indexOf(i) + 1}` : atom.id;
    };
    const needs = all.map(() => new Set<number>());
    const ends = all.map(() => 0);
    const chains: number[][] = [];
    const text = all.map(({ move, times, after, waits }, i) => {
      const before = new Set([...after.keys(), ...waits.map((w) => w.step)]);
      for (const j of before) for (const k of [j, ...needs[j]]) needs[i].add(k);
      const wait = Math.max(
        0,
        ...waits.map((w) => ends[w.step] + w.lo - w.young),
      );
      ends[i] = Math.max(wait, ...[...after].map(([j, n]) => ends[j] - n)) +
        move.lasts * times;
      if (i < from) return "";
      const direct = [...before].filter((j) =>
        j >= from && ![...before].some((k) => needs[k].has(j))
      ).sort((a, b) => ends[b] - ends[a]);
      const chain = direct.map((j) => chains.find((c) => c.at(-1) === j))
        .find((c) => c);
      const last = chain?.at(-1);
      if (chain) chain.push(i);
      else chains.push([i]);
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
      const notes = [
        ...waits.filter((w) => w.lo > 0 || w.hi < Infinity).map((w) =>
          `${
            w.hi === Infinity
              ? `at least ${w.lo}`
              : w.lo > 0
              ? `${w.lo} to ${w.hi}`
              : `within ${w.hi}`
          } min after ${name(w.step)}`
        ),
        ...direct.filter((j) =>
          j !== last &&
          !waits.some((w) => w.step === j && (w.lo > 0 || w.hi < Infinity))
        )
          .map((j) => `after ${name(j)}`),
      ];
      return `${name(i)}${what && ` [${what}]`}${
        notes.length ? ` (${notes.join(", ")})` : ""
      }`;
    });
    return chains.map((c) => c.map((i) => text[i]).join(" > "));
  };
  for (const p of plans) {
    const at = Object.entries(p.sizes).map(([k, n]) => {
      const r = p.whole.sizes.get(k)!;
      return `${k} ${n} (${r.lo} to ${r.hi})`;
    }).join(", ");
    console.log(
      `\n${p.whole.title}${at && `, at ${at}`}\n  chance ${
        Math.round(p.success * 100)
      }%, ${Math.round(p.minutes)} min of work, at least ${
        Math.round(p.least)
      } min from start to end, ${p.practice} min of practice`,
    );
    if (p.uses.size) {
      console.log(
        `  uses ${
          [...p.uses].map(([k, n]) => `${k} ${Math.round(n * 10) / 10}`)
            .join(", ")
        }`,
      );
    }
    for (const l of lines(p.first, 0)) console.log(`  ${l}`);
    const atoms = stepsOf(p).map((s) => s.move.atom);
    for (const a of new Set(atoms)) {
      const parts = partsOf(lib, a).map((b) => b.id);
      if (parts.length) console.log(`  ${a.id}: first ${parts.join(", ")}`);
    }
    for (const c of p.cases) {
      if (c.when) console.log(`  ${c.when}:`);
      for (const l of lines([...p.first, ...c.steps], p.first.length)) {
        console.log(`  ${c.when && "  "}${l}`);
      }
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
  console.log();
  for (const [name, { all, missing }] of Object.entries(coverage(lib))) {
    console.log(
      `Covers ${all - missing.length} of ${all} Common Core ${name} standards`,
    );
  }
}
