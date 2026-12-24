// One HTML page to explore library.json: whole skills, their steps, and things.
//   deno task view
//
// NOTE: Every skill and thing is a section in one file, and CSS `:target` shows
// one at a time. Alternative: a server with a page for each. It has to run
// before you can look, and a phone cannot open it offline.
import { escape } from "@std/html";
import { check, decode, partsOf, type Plan, UNITS } from "./library.ts";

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
// arrow that skips a row gets a lane there, so it never runs behind a box.
const BOX = { w: 230, x: 24, y: 40, lane: 16 };
const drawing = (steps: Plan["first"]): string => {
  type Spot = { step: number | null; from: Spot[]; x: number; y: number };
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
  const needs: Set<number>[] = [],
    direct: number[][] = [],
    depth: number[] = [];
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
  const rows: Spot[][] = Array.from(
    { length: Math.max(...depth) + 1 },
    () => [],
  );
  const spots: Spot[] = steps.map((_, i) => ({
    step: i,
    from: [],
    x: 0,
    y: 0,
  }));
  spots.forEach((s, i) => rows[depth[i]].push(s));
  spots.forEach((s, i) => {
    for (const j of direct[i]) {
      let from = spots[j];
      for (let d = depth[j] + 1; d < depth[i]; d++) {
        from = { step: null, from: [from], x: 0, y: 0 };
        rows[d].push(from);
      }
      s.from.push(from);
    }
  });
  const width = (s: Spot) => (s.step === null ? BOX.lane : BOX.w) + BOX.x;
  const widths = rows.map((row) => row.reduce((n, s) => n + width(s), 0));
  const wide = Math.max(...widths), tall = rows.length * (high + BOX.y);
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
      s.y = d * (high + BOX.y) + BOX.y / 2;
      x += width(s);
    }
  });
  const lines = rows.flat().flatMap((s) =>
    s.from.map((f) => {
      const top = s.y - (s.step === null ? 0 : 6), y = f.y + high;
      const mid = (y + top) / 2;
      return `<path d="M${f.x} ${y}C${f.x} ${mid} ${s.x} ${mid} ${s.x} ${top}${
        s.step === null ? `V${s.y + high}"` : `" marker-end="url(#tip)"`
      }/>`;
    })
  );
  const boxes = steps.map(({ move }, i) => {
    const { x, y } = spots[i], { id } = move.atom;
    return `<foreignObject x="${
      x - BOX.w / 2
    }" y="${y}" width="${BOX.w}" height="${high}"><a class="box${
      move.plan ? " whole" : ""
    }" href="#${id}" title="${escape(rawOf.get(id)!.title)}"><span>${
      escape(rawOf.get(id)!.title)
    }</span><small>${notes[i]}</small></a></foreignObject>`;
  });
  return `<div class="scroll"><svg width="${wide}" height="${tall}" viewBox="0 0 ${wide} ${tall}">${
    lines.join("")
  }${boxes.join("")}</svg></div>`;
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
      }${users(id)}</div></div>`,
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
      (parts.length ? block("Learn first", list(parts)) : "") + users(a.id),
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

const index = `<main id="index"><h1>Skill library</h1>
<p>${lib.wholes.length} whole skills, ${lib.atoms.length} steps, ${lib.things.size} things. Each chance, time, and practice is an estimate.</p>
<input type="search" placeholder="Search skills, steps, and things" aria-label="Search" autofocus>
<h2>Whole skills</h2><ul class="index">${
  lib.wholes.map(({ id }) => {
    const p = planOf.get(id)!;
    return `<li>${skillLink(id)}<small>${pct(p.success)} · ${
      time(p.minutes)
    } · ${time(p.practice)} of practice</small></li>`;
  }).join("")
}</ul>
<div class="found" hidden><h2>Steps</h2><ul class="index">${
  lib.atoms.map((a) => `<li>${skillLink(a.id)}</li>`).join("")
}</ul></div>
<div class="found" hidden><h2>Things</h2><ul class="index">${
  [...lib.things.keys()].map((t) => `<li>${thing(t)}</li>`).join("")
}</ul></div>
<p id="none" hidden>Nothing matches. Try a shorter word.</p></main>`;

console.log(`<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Skill library</title>
<style>
:root { color-scheme: light dark; --ink: light-dark(#17211b, #e6ece8); --soft: light-dark(#5b6860, #9aa8a0); --line: light-dark(#cfd8d2, #37423b); --page: light-dark(#fff, #131815); --box: light-dark(#f3f7f4, #1c2420); --link: light-dark(#0b6b3a, #6fd39b); }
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
${[...wholes, ...atoms, ...nouns].join("\n")}
<script>
const box = document.querySelector("input"), rows = [...document.querySelectorAll(".index li")];
const search = () => {
  const words = box.value.toLowerCase().split(/\\s+/).filter(Boolean);
  for (const r of rows) r.hidden = !words.every((w) => r.firstChild.textContent.toLowerCase().includes(w));
  for (const d of document.querySelectorAll(".found")) d.hidden = !words.length || !d.querySelector("li:not([hidden])");
  document.querySelector("#none").hidden = rows.some((r) => !r.hidden);
};
box.addEventListener("input", search);
search();
addEventListener("hashchange", () => scrollTo(0, 0));
</script></html>`);
