// One HTML page to explore library.json: whole skills, their steps, and things.
//   deno task view
//
// NOTE: Every skill and thing is a section in one file, and CSS `:target` shows
// one at a time. Alternative: a server with a page for each. It has to run
// before you can look, and a phone cannot open it offline.
import { escape } from "@std/html";
import {
  check,
  decode,
  FIELDS,
  partsOf,
  type Plan,
  TOLD,
  UNITS,
} from "./library.ts";

const TEXT = Deno.readTextFileSync(new URL("./library.json", import.meta.url));
const lib = decode(TEXT);
const { plans, problems } = check(lib);
if (problems.length) {
  console.error(
    `decompose/library.json: expected a tidy library, received ${problems.length} problems, the first "${
      problems[0]
    }". Run deno run --allow-read decompose/library.ts for the list.`,
  );
  Deno.exit(1);
}
// `decode` has checked these shapes. The page shows the values as written.
type Props = Record<string, unknown>;
type Raw = {
  id: string;
  title: string;
  covers?: string[];
  for?: Record<string, [number, number]>;
  given?: Record<string, Props>;
  with?: Record<string, Props>;
  makes?: Record<string, Props>;
  keeps?: Record<string, "rest" | string[]>;
  tells?: Record<string, string[]>;
};
const raws: Raw[] = JSON.parse(TEXT).skills;
const rawOf = new Map(raws.map((r) => [r.id, r]));
const planOf = new Map(plans.map((p) => [p.whole.id, p]));

const plain = (s: string) => escape(s.replaceAll("_", " "));
const link = (id: string, text: string) => `<a href="#${id}">${text}</a>`;
const skillLink = (id: string) => link(id, escape(rawOf.get(id)!.title));
const thing = (t: string) =>
  /^[A-Z]$/.test(t) ? "any thing" : link(`thing-${t}`, plain(t));
const list = (items: string[]) =>
  `<ul>${items.map((i) => `<li>${i}</li>`).join("")}</ul>`;
const block = (title: string, body: string) => `<h3>${title}</h3>${body}`;
const pct = (n: number) => `${Math.round(n * 100)}%`;
const tidy = (n: number) => String(Math.round(n * 10) / 10);
const time = (min: number) =>
  min < 1
    ? `${Math.round(min * 60)} s`
    : min < 120
    ? `${tidy(min)} min`
    : min < 2880
    ? `${tidy(min / 60)} h`
    : `${tidy(min / 1440)} days`;
const between = (lo: number, hi: number) =>
  hi === Infinity
    ? `at least ${time(lo)}`
    : lo > 0
    ? `${time(lo)} to ${time(hi)}`
    : `within ${time(hi)}`;

const SIGNS: Record<string, string> = {
  pct: "%",
  deg: "°",
  c: " °C",
  x: "×",
};
const value = (v: unknown, unit = ""): string => {
  const one = (x: unknown) => String(x).replaceAll("*", " × ");
  return escape(
    !Array.isArray(v)
      ? one(v) + unit
      : v.every((x) => typeof x === "string" && /^[a-z]/.test(x))
      ? v.join(" or ")
      : v[1] === null
      ? `${one(v[0])}${unit} or more`
      : v[0] === null
      ? `${one(v[1])}${unit} or less`
      : `${one(v[0])} to ${one(v[1])}${unit}`,
  );
};
const prop = (k: string, v: unknown): string => {
  if (k === "on") return `on the ${thing(String(v))}`;
  if (k.endsWith("_age_min")) {
    const [lo, hi] = v as [number | null, number | null];
    return `time since “${plain(k.slice(0, -8))}”: <b>${
      between(lo ?? 0, hi ?? Infinity).replace("within", "at most")
    }</b>`;
  }
  if (k === "g" || k === "mm") return `<b>${value(v, ` ${k}`)}</b>`;
  if (k === "count") return `how many: <b>${value(v)}</b>`;
  if (k === "min") return `minutes: <b>${value(v)}</b>`;
  const words = k.split("_"), unit = words.at(-1)!;
  const cut = words.length > 1 && UNITS.includes(unit);
  return `${plain(cut ? words.slice(0, -1).join("_") : k)}: <b>${
    value(v, cut ? SIGNS[unit] ?? ` ${unit}` : "")
  }</b>`;
};
const things = (title: string, ps: Record<string, Props> = {}) =>
  Object.keys(ps).length
    ? block(
      title,
      list(
        Object.entries(ps).map(([t, props]) =>
          thing(t) +
          (Object.keys(props).length
            ? list(Object.entries(props).map(([k, v]) => prop(k, v)))
            : "")
        ),
      ),
    )
    : "";

// The steps in rows, each one just above the first step that waits for it. An
// arrow that skips a row gets a lane there, so it never runs behind a box. `x`
// is the middle of a spot, and `row` counts down from the top.
type Spot = { step: number | null; from: Spot[]; x: number; row: number };
const place = (
  steps: Plan["first"],
  size: { w: number; lane: number; gap: number },
) => {
  const needs: Set<number>[] = [], direct: number[][] = [];
  const depth: number[] = [];
  steps.forEach(({ after, waits }, i) => {
    const before = new Set([...after.keys(), ...waits.map((w) => w.step)]);
    needs[i] = new Set([...before].flatMap((j) => [j, ...needs[j]]));
    direct[i] = [...before].filter((j) =>
      ![...before].some((k) => needs[k].has(j))
    );
    depth[i] = Math.max(0, ...direct[i].map((j) => depth[j] + 1));
  });
  for (let i = steps.length - 1; i >= 0; i--) {
    const next = depth.filter((_, k) => direct[k].includes(i));
    if (next.length) depth[i] = Math.min(...next) - 1;
  }
  const rows = Array.from({ length: Math.max(...depth) + 1 }, (): Spot[] => []);
  const add = (step: number | null, row: number, from: Spot[]) => {
    const s = { step, from, x: 0, row };
    rows[row].push(s);
    return s;
  };
  const spots = steps.map((_, i) => add(i, depth[i], []));
  spots.forEach((s, i) => {
    for (const j of direct[i]) {
      let from = spots[j];
      for (let d = depth[j] + 1; d < depth[i]; d++) from = add(null, d, [from]);
      s.from.push(from);
    }
  });
  const width = (s: Spot) => (s.step === null ? size.lane : size.w) + size.gap;
  const widths = rows.map((row) => row.reduce((n, s) => n + width(s), 0));
  const wide = Math.max(...widths);
  rows.forEach((row, d) => {
    // Below what it comes from, so that few arrows cross.
    const above = (s: Spot) =>
      s.from.length
        ? s.from.reduce((n, f) => n + f.x, 0) / s.from.length
        : wide / 2;
    const order = new Map(row.map((s) => [s, above(s)]));
    row.sort((a, b) => order.get(a)! - order.get(b)!);
    let x = (wide - widths[d]) / 2;
    for (const s of row) {
      s.x = x + width(s) / 2;
      x += width(s);
    }
  });
  return { all: rows.flat(), spots, wide, rows: rows.length };
};
const BOX = { w: 230, lane: 16, gap: 24 };
const drawing = (steps: Plan["first"]): string => {
  const notes = steps.map(({ move, times, waits }) =>
    [
      pct(move.success),
      `${time(move.minutes)}${times > 1 ? ` ×${times}` : ""}`,
      ...waits.filter((w) => w.lo > 0 || w.hi < Infinity).map((w) =>
        `${between(w.lo, w.hi)} after ${
          escape(steps[w.step].move.atom.id.replaceAll("-", " "))
        }`
      ),
    ].join(" · ")
  );
  // Three lines of title, then about 30 letters of notes to a line.
  const high = 74 +
    15 * Math.max(...notes.map((n) => Math.ceil(n.length / 30)));
  const { all, spots, wide, rows } = place(steps, BOX);
  const tall = rows * (high + 40), top = (s: Spot) => s.row * (high + 40) + 20;
  const lines = all.flatMap((s) =>
    s.from.map((f) => {
      const end = top(s) - (s.step === null ? 0 : 6), y = top(f) + high;
      const mid = (y + end) / 2;
      return `<path d="M${f.x} ${y}C${f.x} ${mid} ${s.x} ${mid} ${s.x} ${end}${
        s.step === null ? `V${top(s) + high}"` : `" marker-end="url(#tip)"`
      }/>`;
    })
  );
  const boxes = steps.map(({ move }, i) => {
    const { x } = spots[i], { id } = move.atom;
    return `<foreignObject x="${x - BOX.w / 2}" y="${
      top(spots[i])
    }" width="${BOX.w}" height="${high}"><a class="box${
      move.plan ? " whole" : ""
    }" href="#${id}" title="${escape(rawOf.get(id)!.title)}"><span>${
      escape(rawOf.get(id)!.title)
    }</span><small>${notes[i]}</small></a></foreignObject>`;
  });
  return `<div class="scroll"><svg width="${wide}" height="${tall}" viewBox="0 0 ${wide} ${tall}">${
    lines.join("")
  }${boxes.join("")}</svg></div>`;
};

// A whole skill as dots, from left to right, with the steps of all its cases.
const glyph = (p: Plan): string => {
  const steps = [...p.first];
  for (const c of p.cases) {
    const cut = p.first.length, off = steps.length - cut;
    const at = (j: number) => j < cut ? j : j + off;
    steps.push(...c.steps.map((s) => ({
      ...s,
      after: new Map([...s.after].map(([j, n]) => [at(j), n])),
      waits: s.waits.map((w) => ({ ...w, step: at(w.step) })),
    })));
  }
  const { all, spots, wide, rows } = place(steps, { w: 9, lane: 1, gap: 3 });
  const x = (s: Spot) => 6 + s.row * 14;
  const lines = all.flatMap((s) =>
    s.from.map((f) => `M${x(f)} ${f.x}L${x(s)} ${s.x}`)
  ).join("");
  const dots = steps.map(({ move: { atom, plan } }, i) => {
    const shared = usedIn.get(atom.id)!.size > 1;
    const r = Math.min(5, 1.8 + Math.sqrt(atom.practice) / 8);
    return `<circle cx="${x(spots[i])}" cy="${spots[i].x}" r="${r.toFixed(1)}"${
      shared || plan ? ` class="shared"` : ""
    }/>`;
  });
  const w = rows * 14 - 2;
  return `<svg width="${w}" height="${wide}" viewBox="0 0 ${w} ${wide}" aria-hidden="true"><path d="${lines}"/>${
    dots.join("")
  }</svg>`;
};

const stats = (items: [string, string][]) =>
  `<dl>${
    items.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("")
  }</dl>`;
const sizes = (r: Raw) =>
  r.for
    ? block(
      "Sizes",
      list(
        Object.entries(r.for).map(([k, [lo, hi]]) => `${k}: ${lo} to ${hi}`),
      ),
    )
    : "";
const section = (id: string, kind: string, title: string, body: string) =>
  `<section id="${id}"><nav><a href="#">All skills</a></nav><p class="kind">${kind}</p><h1>${title}</h1>${body}</section>`;

const stepsOf = (p: Plan) => [...p.first, ...p.cases.flatMap((c) => c.steps)];
const usedIn = new Map<string, Set<string>>();
for (const p of plans) {
  for (const { move: { atom } } of stepsOf(p)) {
    for (const a of [atom, ...(atom.whole ? [] : partsOf(lib, atom))]) {
      usedIn.set(a.id, (usedIn.get(a.id) ?? new Set()).add(p.whole.id));
    }
  }
}
const covers = (r: Raw) =>
  r.covers ? block("Common Core", `<p>${r.covers.join(", ")}</p>`) : "";
const users = (id: string) => {
  const ids = [...usedIn.get(id) ?? []];
  return ids.length ? block("Used in", list(ids.map(skillLink))) : "";
};

const wholes = lib.wholes.map(({ id }) => {
  const r = rawOf.get(id)!, p = planOf.get(id)!;
  const at = Object.entries(p.sizes).map(([k, n]) => `${k} = ${n}`).join(", ");
  return section(
    id,
    "Whole skill",
    escape(r.title),
    stats([
      ["Chance", pct(p.success)],
      ["Work", time(p.minutes)],
      ["Start to end", time(p.least)],
      ["Practice", time(p.practice)],
    ]) +
      p.cases.map((c) =>
        block(
          `Steps${at && `, at ${at}`}${c.when && `, when ${escape(c.when)}`}`,
          drawing([...p.first, ...c.steps]),
        )
      ).join("") +
      `<div class="columns"><div>${sizes(r)}${
        things("You start with", r.given)
      }${things("You borrow", r.with)}</div><div>${
        things("You pass when you have", r.makes)
      }${covers(r)}${users(id)}</div></div>`,
  );
});

const atoms = lib.atoms.map((a) => {
  const r = rawOf.get(a.id)!;
  const parts = partsOf(lib, a).map((b) => skillLink(b.id));
  const keeps = Object.entries(r.keeps ?? {}).map(([t, ps]) =>
    `${thing(t)}: ${ps === "rest" ? "all else" : ps.map(plain).join(", ")}`
  );
  const tells = Object.entries(r.tells ?? {}).map(([t, ps]) =>
    `${thing(t)}: ${ps.map(plain).join(", ")}`
  );
  return section(
    a.id,
    "Step",
    escape(r.title),
    stats([
      ["Chance", pct(a.success)],
      a.minutes === null
        ? ["Chance is for each", time(a.per)]
        : ["Work", time(a.minutes)],
      ["Practice", time(a.practice)],
    ]) +
      (a.tips.length ? block("Tips", list(a.tips.map((t) => escape(t)))) : "") +
      `<div class="columns"><div>${sizes(r)}${
        things("Uses up or changes", r.given)
      }${things("Borrows", r.with)}</div><div>${
        things("You pass when you have", r.makes)
      }${keeps.length ? block("Stays as it was", list(keeps)) : ""}${
        tells.length ? block("You find out", list(tells)) : ""
      }</div></div>` +
      (parts.length ? block("Learn first", list(parts)) : "") + covers(r) +
      users(a.id),
  );
});

const nouns = [...lib.things].map(([t, { kind }]) => {
  const where = (...sides: ("given" | "with" | "makes")[]) =>
    raws.filter((r) => sides.some((s) => r[s]?.[t])).map((r) =>
      skillLink(r.id)
    );
  const kinds = kind === t ? lib.kinds.get(t)!.filter((k) => k !== t) : [kind];
  const [made, needed] = [where("makes"), where("given", "with")];
  return section(
    `thing-${t}`,
    "Thing",
    plain(t),
    (kinds.length
      ? `<p>${kind === t ? "Its kinds" : "A kind of"}: ${
        kinds.map(thing).join(", ")
      }</p>`
      : "") +
      `<div class="columns"><div>${
        made.length ? block("Made or changed by", list(made)) : ""
      }</div><div>${
        needed.length ? block("Needed by", list(needed)) : ""
      }</div></div>`,
  );
});

const shared = [...usedIn].filter(([, s]) => s.size > 1)
  .sort((a, b) => b[1].size - a[1].size);
const joined = new Set(shared.flatMap(([, s]) => [...s]));
for (const id of usedIn.keys()) if (planOf.has(id)) joined.add(id);
for (const p of plans) {
  if (stepsOf(p).some((s) => s.move.plan)) joined.add(p.whole.id);
}
const fields = FIELDS.map((field) => ({
  field,
  title: field[0].toUpperCase() + field.slice(1),
  ids: lib.wholes.filter((w) => w.field === field).map((w) => w.id),
}));
// The big picture: each whole skill, each thing, and a line for each use.
// NOTE: The build works out the places, so the page opens at once and looks the
// same each time. Alternative: a graph library that moves the dots in the
// browser. It costs a dependency, and the picture changes on each visit.
const picture = (() => {
  type Dot = {
    id: string;
    kind: "skill" | "shared" | "single";
    r: number;
    // How much room it takes, with the things that only this skill uses.
    room: number;
    // The field of all its skills, or -1 for a thing between fields.
    field: number;
    x: number;
    y: number;
    dx: number;
    dy: number;
    to: number[];
  };
  const usersOf = new Map<string, Set<string>>();
  for (const p of plans) {
    const sides = [
      p.whole,
      ...stepsOf(p).flatMap(({ move }) => [
        move,
        ...(move.atom.whole ? [] : partsOf(lib, move.atom)),
      ]),
    ];
    for (const { given, with: borrowed, makes } of sides) {
      for (const { noun } of [...given, ...borrowed, ...makes]) {
        if (noun === TOLD) continue;
        usersOf.set(noun, (usersOf.get(noun) ?? new Set()).add(p.whole.id));
      }
    }
  }
  const lost = [...lib.things.keys()].filter((t) => !usersOf.has(t));
  if (lost.length) {
    throw new Error(
      `decompose/viewer.ts: expected a whole skill that uses each thing, received none for ${
        lost.join(", ")
      }. Remove the thing from library.json, or count its use here.`,
    );
  }
  const owned = new Map<string, string[]>();
  for (const [t, ids] of usersOf) {
    if (ids.size > 1) continue;
    const [id] = ids;
    owned.set(id, [...owned.get(id) ?? [], t]);
  }
  // A sunflower: dot `i` of many, each about `gap` from the next.
  const seed = (i: number, gap: number) => ({
    x: gap * Math.sqrt(i) * Math.cos(i * 2.39996),
    y: gap * Math.sqrt(i) * Math.sin(i * 2.39996),
  });
  const dot = (d: Pick<Dot, "id" | "kind" | "r" | "room" | "field">): Dot => ({
    ...d,
    x: 0,
    y: 0,
    dx: 0,
    dy: 0,
    to: [],
  });
  const PETAL = 4.6, CORE = 4;
  const dots = fields.flatMap(({ ids }, field) =>
    ids.map((id) =>
      dot({
        id,
        kind: "skill",
        r: 4,
        room: 5 + PETAL * Math.sqrt((owned.get(id)?.length ?? 0) + CORE),
        field,
      })
    )
  );
  const at = new Map(dots.map((d, i) => [d.id, i]));
  dots.forEach((d, i) => Object.assign(d, seed(i, 26)));
  const shared = [...usersOf].filter(([, ids]) => ids.size > 1)
    .sort((a, b) => b[1].size - a[1].size);
  for (const [t, ids] of shared) {
    const r = 1.6 + Math.sqrt(ids.size);
    const to = [...ids].map((id) => at.get(id)!), { field } = dots[to[0]];
    const d = dot({
      id: `thing-${t}`,
      kind: "shared",
      r,
      room: r + 3,
      field: to.every((i) => dots[i].field === field) ? field : -1,
    });
    d.to = to;
    d.x = d.to.reduce((n, i) => n + dots[i].x, 0) / d.to.length;
    d.y = d.to.reduce((n, i) => n + dots[i].y, 0) / d.to.length;
    dots.push(d);
  }
  // Each field is a disc that holds its skills and the things that only they
  // share. No two discs overlap, and a thing of several fields lies outside.
  const discs = fields.map((_, f) => {
    const own = dots.filter((d) => d.field === f);
    return {
      x: 0,
      y: 0,
      own,
      r: 10 + 1.08 * Math.hypot(...own.map((d) => d.room)),
    };
  });
  const ROUNDS = 260;
  for (let round = 0; round < ROUNDS; round++) {
    const heat = 1 - round / ROUNDS;
    for (const d of dots) {
      d.dx = -d.x * .004;
      d.dy = -d.y * .012;
    }
    for (const c of discs) {
      for (const d of c.own) {
        d.dx += (c.x - d.x) * .015;
        d.dy += (c.y - d.y) * .015;
      }
    }
    // A thing that all use pulls each of them less.
    for (const d of dots) {
      for (const i of d.to) {
        const s = dots[i], pull = .25 / d.to.length;
        const x = (d.x - s.x) * pull, y = (d.y - s.y) * pull;
        s.dx += x;
        s.dy += y;
        d.dx -= x;
        d.dy -= y;
      }
    }
    for (let i = 0; i < dots.length; i++) {
      for (let j = 0; j < i; j++) {
        const a = dots[i], b = dots[j];
        // Two dots on one spot part along x.
        const x = a.x - b.x || .01, y = a.y - b.y, far = Math.hypot(x, y);
        const room = a.room + b.room;
        const push = heat * room / (far * far + 100) +
          (far < room ? (room - far) / far * .8 : 0);
        a.dx += x * push;
        a.dy += y * push;
        b.dx -= x * push;
        b.dy -= y * push;
      }
    }
    for (const d of dots) {
      const cut = Math.min(1, (2 + 40 * heat) / (Math.hypot(d.dx, d.dy) || 1));
      d.x += d.dx * cut;
      d.y += d.dy * cut;
    }
    for (const c of discs) {
      c.x = c.own.reduce((n, d) => n + d.x, 0) / c.own.length;
      c.y = c.own.reduce((n, d) => n + d.y, 0) / c.own.length;
      for (const d of c.own) {
        const x = d.x - c.x, y = d.y - c.y;
        const cut = Math.min(1, (c.r - d.room) / (Math.hypot(x, y) || 1));
        d.x = c.x + x * cut;
        d.y = c.y + y * cut;
      }
    }
    for (let pass = 0; pass < 30; pass++) {
      for (const a of discs) {
        for (const b of discs) {
          const x = a.x - b.x, y = a.y - b.y, far = Math.hypot(x, y) || 1;
          // The gap leaves room for a name.
          const over = a.r + b.r + 34 - far;
          if (a === b || over <= 0) continue;
          for (const [c, side] of [[a, .5], [b, -.5]] as const) {
            for (const d of [c, ...c.own]) {
              d.x += x / far * over * side;
              d.y += y / far * over * side;
            }
          }
        }
      }
    }
    for (const d of dots) {
      if (d.field >= 0) continue;
      for (const c of discs) {
        const x = d.x - c.x, y = d.y - c.y, far = Math.hypot(x, y) || 1;
        const grow = Math.max(1, (c.r + d.room) / far);
        d.x = c.x + x * grow;
        d.y = c.y + y * grow;
      }
    }
  }
  // The page says what lies in a disc, so the rounds have to end that way.
  for (const c of discs) {
    const wrong = discs.some((b) =>
      b !== c && Math.hypot(b.x - c.x, b.y - c.y) < b.r + c.r
    ) || dots.some((d) =>
      c.own.includes(d) !== Math.hypot(d.x - c.x, d.y - c.y) < c.r
    );
    if (wrong) {
      throw new Error(
        `decompose/viewer.ts: expected discs apart, each with only its own dots, received a clash at "${
          fields[discs.indexOf(c)].title
        }" after ${ROUNDS} rounds. Raise ROUNDS.`,
      );
    }
  }
  const singles = dots.filter((d) => d.kind === "skill").flatMap((s) =>
    (owned.get(s.id) ?? []).map((t, i) => {
      const d = dot({
        id: `thing-${t}`,
        kind: "single",
        r: 1.7,
        room: 3,
        field: -1,
      });
      const spot = seed(i + CORE, PETAL);
      return { ...d, x: s.x + spot.x, y: s.y + spot.y, to: [at.get(s.id)!] };
    })
  );
  const every = [...dots, ...singles];
  const left =
    Math.min(...discs.map((c) => c.x - c.r), ...dots.map((d) => d.x)) - 30;
  const top =
    Math.min(...discs.map((c) => c.y - c.r), ...dots.map((d) => d.y)) - 50;
  const wide = Math.ceil(
    Math.max(...discs.map((c) => c.x + c.r), ...dots.map((d) => d.x)) - left +
      30,
  );
  const tall = Math.ceil(
    Math.max(...discs.map((c) => c.y + c.r), ...dots.map((d) => d.y)) - top +
      30,
  );
  for (const d of every) {
    d.x = Math.round(d.x - left);
    d.y = Math.round(d.y - top);
  }
  for (const c of discs) {
    c.x = Math.round(c.x - left);
    c.y = Math.round(c.y - top);
    c.r = Math.round(c.r);
  }
  // The names, most used first, less those that would cover another name.
  type Name = {
    text: string;
    x: number;
    y: number;
    size: number;
    big: boolean;
  };
  const names: Name[] = [];
  const name = (n: Name) => {
    const half = (o: Name) => o.text.length * o.size * .29;
    const free = !names.some((o) =>
      Math.abs(o.x - n.x) < half(o) + half(n) + 4 &&
      Math.abs(o.y - n.y) < (o.size + n.size) * .6
    );
    if (free) names.push(n);
    return free;
  };
  discs.forEach(({ x, y, r }, f) => {
    const n = { text: fields[f].title, x, size: 22, big: true };
    const tries = Array.from({ length: 100 }, (_, i) => y - r - 6 - 4 * i);
    if (!tries.some((up) => name({ ...n, y: up }))) {
      throw new Error(
        `decompose/viewer.ts: expected room for the name "${n.text}" above its disc, received none in ${tries.length} tries. Move the discs further apart.`,
      );
    }
  });
  for (const d of dots) {
    if (d.to.length < 5) continue;
    const text = d.id.slice(6).replaceAll("_", " ");
    const n = { text, x: d.x, size: 13, big: false };
    if (!name({ ...n, y: d.y - d.r - 5 })) name({ ...n, y: d.y + d.r + 14 });
  }
  const lines = dots.map((d) =>
    d.to.map((i) => `M${d.x} ${d.y}L${dots[i].x} ${dots[i].y}`).join("")
  ).join("");
  const svg =
    `<svg viewBox="0 0 ${wide} ${tall}" role="img" aria-label="Whole skills and the things that connect them. The list below has the things that several skills use.">${
      discs.map(({ x, y, r }) =>
        `<ellipse cx="${x}" cy="${y}" rx="${r}" ry="${r}"/>`
      ).join("")
    }<path d="${lines}"/><path id="near"/>${
      every.map((d) =>
        `<circle class="${d.kind}" cx="${d.x}" cy="${d.y}" r="${
          d.r.toFixed(1)
        }" data-id="${d.id}" data-to="${d.to.join(" ")}"/>`
      ).join("")
    }${
      names.map((n) =>
        `<text x="${Math.round(n.x)}" y="${Math.round(n.y)}"${
          n.big ? ' class="big"' : ""
        }>${escape(n.text)}</text>`
      ).join("")
    }</svg>`;
  return `<section id="picture"><nav><a href="#">All skills</a></nav><h1>How things connect skills</h1>
<p>${lib.wholes.length} whole skills and ${lib.things.size} things. ${shared.length} things serve more than one whole skill, and each sits between them. Those outside the discs connect different fields. Point at a dot to see its links, and click it to open it.</p>
<p class="keys"><span class="skill">Whole skill</span><span class="shared">Thing that several skills use; bigger means more skills</span><span class="single">Thing that one skill uses, around that skill</span></p>
<div class="scroll">${svg}</div><!--picture-->
<p id="tip-name" hidden><b></b><small></small></p>
<h2>Things that connect the most skills</h2><ul class="index">${
    shared.map(([t, ids]) =>
      `<li>${thing(t)}<small>in ${ids.size} whole skills</small></li>`
    ).join("")
  }</ul></section>`;
})();
const index = `<main id="index"><h1>Skill library</h1>
<p>${lib.wholes.length} whole skills, ${lib.atoms.length} steps, ${lib.things.size} things. Each chance, time, and practice is an estimate. <a href="#picture">See how things connect the skills</a></p>
<input type="search" placeholder="Search skills, steps, and things" aria-label="Search" autofocus>
<div id="map">${
  fields.map(({ title, ids }) =>
    `<h2>${title} <small>${ids.length}</small></h2><p>${
      ids.map((id) => {
        const name = escape(rawOf.get(id)!.title);
        return `<a href="#${id}" title="${name}" aria-label="${name}">${
          glyph(planOf.get(id)!)
        }</a>`;
      }).join("")
    }</p>`
  ).join("")
}</div><!--map-->
<p class="key">Each shape is a whole skill, and each dot is a step, first to last. A bigger dot takes more practice. <span>Coloured dots</span> also serve another whole skill, or are whole skills themselves. ${
  lib.wholes.length - joined.size
} of the ${lib.wholes.length} share no step with any other.</p>
${
  fields.map(({ title, ids }) =>
    `<div class="group"><h2>${title}</h2><ul class="index">${
      ids.map((id) => {
        const p = planOf.get(id)!;
        return `<li>${skillLink(id)}<small>${pct(p.success)} · ${
          time(p.minutes)
        } · ${time(p.practice)} of practice</small></li>`;
      }).join("")
    }</ul></div>`
  ).join("")
}
<div class="group"><h2>Most shared steps</h2><ul class="index">${
  shared.map(([id, s]) =>
    `<li>${skillLink(id)}<small>in ${s.size} whole skills</small></li>`
  ).join("")
}</ul></div>
<div class="group found"><h2>Steps</h2><ul class="index">${
  lib.atoms.map((a) => `<li>${skillLink(a.id)}</li>`).join("")
}</ul></div>
<div class="group found"><h2>Things</h2><ul class="index">${
  [...lib.things.keys()].map((t) => `<li>${thing(t)}</li>`).join("")
}</ul></div>
<p id="none" hidden>Nothing matches. Try a shorter word.</p></main>`;

console.log(`<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Skill library</title>
<style>
:root { color-scheme: light dark; --ink: light-dark(#17211b, #e6ece8); --soft: light-dark(#5b6860, #9aa8a0); --line: light-dark(#cfd8d2, #37423b); --page: light-dark(#fff, #131815); --box: light-dark(#f3f7f4, #1c2420); --link: light-dark(#0b6b3a, #6fd39b); --hot: light-dark(#c2410c, #ff9a5c); }
* { box-sizing: border-box; }
body { margin: 0 auto; max-width: 64rem; padding: 1.5rem 1rem 4rem; background: var(--page); color: var(--ink); font: 1rem/1.5 system-ui, sans-serif; }
a { color: var(--link); text-decoration: none; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 2px solid var(--link); outline-offset: 2px; }
h1 { margin: 0 0 1rem; font-size: 1.75rem; line-height: 1.2; text-wrap: balance; }
h2 { margin: 2rem 0 .5rem; font-size: 1.15rem; }
h3 { margin: 1.5rem 0 .25rem; font-size: 1rem; }
ul { margin: 0; padding-left: 1.1rem; }
small, .kind, dt { color: var(--soft); font-size: .8rem; }
.kind { margin: 1.5rem 0 0; }
section, body:has(section:target) #index { display: none; }
section:target { display: block; }
input { width: 100%; padding: .6rem .8rem; border: 1px solid var(--line); border-radius: 6px; background: var(--box); color: inherit; font: inherit; }
.index { padding: 0; list-style: none; columns: 20rem; column-gap: 2rem; }
.index li { padding: .35rem 0; break-inside: avoid; }
.index small { display: block; }
#map { display: grid; grid-template-columns: 11rem 1fr; gap: .25rem 1rem; margin-top: 1.5rem; }
#map h2 { margin: .3rem 0 0; font-size: .85rem; font-weight: 600; line-height: 1.3; }
#map p { display: flex; flex-wrap: wrap; align-items: center; gap: .1rem .35rem; margin: 0; padding-bottom: .35rem; border-bottom: 1px solid var(--line); }
#map a { padding: .1rem .2rem; border-radius: 4px; }
#map a:hover { background: var(--line); }
#map a.dim { opacity: .12; }
#map path { stroke-width: 1; opacity: .6; }
circle { fill: var(--soft); }
.shared { fill: var(--hot); }
.key { color: var(--soft); font-size: .85rem; max-width: 46rem; }
.key span { color: var(--hot); font-weight: 600; }
@media (max-width: 40rem) { #map { grid-template-columns: 1fr; } #map h2 { margin-top: .75rem; } }
body:has(#picture:target) { max-width: none; }
#picture > p { max-width: 46rem; }
#picture svg { width: 100%; min-width: 56rem; cursor: pointer; }
#picture ellipse { fill: var(--box); }
#picture path { stroke-width: 1; opacity: .13; }
#picture #near { stroke: var(--ink); stroke-width: 1.5; opacity: .7; }
#picture circle { stroke: var(--page); stroke-width: 1; }
#picture .skill { fill: var(--link); }
#picture .on circle:not(.lit) { opacity: .2; }
#picture .on text { opacity: .25; }
#picture text { fill: var(--ink); stroke: var(--page); stroke-width: 4; paint-order: stroke; stroke-linejoin: round; font-size: 13px; text-anchor: middle; pointer-events: none; }
#picture .big { font-size: 22px; font-weight: 700; }
#picture .keys { display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; max-width: none; font-size: .85rem; }
.keys span::before { content: ""; display: inline-block; width: .7em; height: .7em; margin-right: .4em; border-radius: 50%; background: var(--soft); }
.keys span { color: var(--ink); }
.keys .skill::before { background: var(--link); }
.keys .shared::before { background: var(--hot); }
.keys .single::before { width: .45em; height: .45em; }
#picture #tip-name { position: fixed; max-width: 18rem; margin: 0; padding: .4rem .6rem; border: 1px solid var(--line); border-radius: 6px; background: var(--box); font-size: .9rem; line-height: 1.3; pointer-events: none; }
#tip-name small { display: block; }
.columns { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(18rem, 100%), 1fr)); gap: 0 2rem; }
dl { display: flex; flex-wrap: wrap; gap: .5rem 2rem; margin: 0; }
dd { margin: 0; font-size: 1.15rem; font-variant-numeric: tabular-nums; }
.scroll { overflow-x: auto; }
svg { display: block; }
path { fill: none; stroke: var(--soft); stroke-width: 1.5; }
#tip path { fill: var(--soft); stroke: none; }
.box { display: flex; flex-direction: column; justify-content: space-between; height: 100%; padding: .5rem .65rem; overflow: hidden; border: 1px solid var(--line); border-radius: 6px; background: var(--box); color: var(--ink); font-size: .85rem; line-height: 1.25; }
.box span { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 3; }
.box small { font-size: .72rem; }
.box:hover { border-color: var(--link); text-decoration: none; }
.box:focus-visible { outline-offset: -2px; }
.box.whole { border-width: 2px; border-color: var(--link); }
</style>
<svg width="0" height="0" style="position:absolute" aria-hidden="true"><marker id="tip" viewBox="0 0 8 8" refX="4" refY="4" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></svg>
${index}
${picture}
${[...wholes, ...atoms, ...nouns].join("\n")}
<script>
const box = document.querySelector("input"), $ = (q) => [...document.querySelectorAll(q)];
const rows = $("#index .index li"), shapes = $("#map a");
const search = () => {
  const words = box.value.toLowerCase().split(/\\s+/).filter(Boolean);
  const hit = (text) => words.every((w) => text.toLowerCase().includes(w));
  for (const r of rows) r.hidden = !hit(r.firstChild.textContent);
  for (const a of shapes) a.classList.toggle("dim", !hit(a.title));
  for (const g of $(".group")) g.hidden = !g.querySelector("li:not([hidden])") || g.matches(".found") && !words.length;
  document.querySelector("#none").hidden = rows.some((r) => !r.hidden);
};
box.addEventListener("input", search);
search();
addEventListener("hashchange", () => { scrollTo(0, 0); show(null); });
// The box stays put when the dot moves away. True: also a sideways scroll.
addEventListener("scroll", () => show(null), true);
addEventListener("pointerdown", (e) => { if (!svg.contains(e.target)) show(null); });

const svg = document.querySelector("#picture svg"), tip = document.querySelector("#tip-name");
const dots = [...svg.querySelectorAll("circle")].map((el) => ({ el, x: +el.getAttribute("cx"), y: +el.getAttribute("cy"), to: [] }));
for (const d of dots) for (const i of d.el.dataset.to.split(" ").filter(Boolean)) { d.to.push(dots[i]); dots[i].to.push(d); }
let now = null, first = false;
const show = (d) => {
  if (d === now) return;
  now = d;
  for (const el of svg.querySelectorAll(".lit")) el.classList.remove("lit");
  svg.classList.toggle("on", !!d);
  tip.hidden = !d;
  document.querySelector("#near").setAttribute("d", d ? d.to.map((o) => "M" + d.x + " " + d.y + "L" + o.x + " " + o.y).join("") : "");
  if (!d) return;
  for (const o of [d, ...d.to]) o.el.classList.add("lit");
  const n = d.to.length, skill = d.el.matches(".skill");
  tip.firstChild.textContent = document.getElementById(d.el.dataset.id).querySelector("h1").textContent;
  tip.lastChild.textContent = skill ? "uses " + n + " things, " + d.to.filter((o) => o.to.length > 1).length + " of them shared" : n > 1 ? "in " + n + " whole skills" : "in 1 whole skill";
};
// The closest dot within 24 pixels, since the small ones are hard to hit. Where
// two overlap, the last one drawn is on top.
const point = (e) => {
  const { left, top, width } = svg.getBoundingClientRect(), k = svg.viewBox.baseVal.width / width;
  const x = (e.clientX - left) * k, y = (e.clientY - top) * k;
  let best = null, least = 24 * k;
  for (const d of dots) {
    const far = Math.max(0, Math.hypot(d.x - x, d.y - y) - d.el.r.baseVal.value);
    if (far <= least) [best, least] = [d, far];
  }
  show(best);
  tip.style.left = Math.max(8, Math.min(e.clientX + 14, innerWidth - tip.offsetWidth - 8)) + "px";
  tip.style.top = Math.min(e.clientY + 14, innerHeight - tip.offsetHeight - 8) + "px";
};
// A finger cannot point, so its first tap shows the links and its second opens.
svg.addEventListener("pointerdown", (e) => { const was = now; point(e); first = e.pointerType !== "mouse" && was !== now; });
svg.addEventListener("pointermove", point);
svg.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") show(null); });
svg.addEventListener("click", () => { if (now && !first) location.hash = now.el.dataset.id; });
</script></html>`);
