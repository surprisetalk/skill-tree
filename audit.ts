// Audit viewer: `deno task audit`, then open http://localhost:8000. It reads
// skills.tsv and build/6_edges.tsv once at start. Each verdict appends a row to
// data/_gold_edges.tsv.
// NOTE: Verdicts go to the hand-gold file, so stage status grades the next
// build against them. Alternative: a separate audit table. It splits the
// labels that the hand-gold conditions read together.
import { escape } from "@std/html";
import {
  badges,
  depths,
  EDGES,
  readTable,
  readTsv,
  resolveConcept,
  skillIndex,
  SKILLS_OUT,
} from "./lib.ts";

const GOLD = "data/_gold_edges.tsv";
// 100 verdicts pass; a rebuild drops some judged edges.
const SAMPLE = 120;
// MODEL_SOURCES, pipeline.ts.
const GRADED = ["downward", "snap", "pick"];
const SEARCH_MAX = 200;

const skills = readTable(SKILLS_OUT);
const byId = new Map(skills.map((s) => [s.id, s]));
const idx = skillIndex(
  skills.map((s) => ({ id: s.id, title: s.title, tags: "" })),
  new Map(),
);
const pair = (pre: string, dep: string) => `${pre}\t${dep}`;
const edgeSource = new Map(
  readTable(EDGES).map((e) => [pair(e.prereq_id, e.skill_id), e.source]),
);
const dependents = new Map<string, string[]>();
const children = new Map<string, string[]>();
for (const s of skills) {
  for (const p of s.prereqs) {
    dependents.set(p, [...dependents.get(p) ?? [], s.id]);
  }
  if (s.parent) children.set(s.parent, [...children.get(s.parent) ?? [], s.id]);
}
// Every edge of skills.tsv with the step that wrote it. finalize drops edges
// through area and other skills, so each edge here has a 6_edges.tsv row.
const edges = skills.flatMap((s) =>
  s.prereqs.map((p) => {
    const source = edgeSource.get(pair(p, s.id));
    if (!source) {
      throw new Error(
        `skills.tsv: expected edge ${p} -> ${s.id} in build/6_edges.tsv, received none. The two files come from different builds: rerun deno run -A pipeline.ts postproc, then finalize.`,
      );
    }
    return { pre: p, dep: s.id, source };
  })
);
const sources = Map.groupBy(edges, (e) => e.source);

const badgeSkills = badges(skills);
const badgeLink = (t: string) =>
  `<a href="/badge/${encodeURIComponent(t)}">${escape(t)}</a> <small>${
    badgeSkills.get(t)!.length
  }</small>`;

// Depth: the longest prereq path from a root. Bands come from it.
const depth = depths(skills, SKILLS_OUT.path);

// Each row's source, for colour: a merged row takes the first in this order.
const KINDS = ["esco", "onet", "learningcommons", "foundation"] as const;
type Kind = typeof KINDS[number];
const COLOUR: Record<Kind, string> = {
  esco: "#2f6fb0",
  onet: "#d9822b",
  learningcommons: "#3a9a4a",
  foundation: "#777",
};
const kind = new Map(skills.map((s) => {
  const k = KINDS.find((k) => s.sources.includes(k));
  if (!k) {
    throw new Error(
      `skills.tsv: expected row ${s.id} to carry a source of ${
        KINDS.join(", ")
      }, received ${
        s.sources.join(",")
      }. A parked source came back: add it to KINDS in audit.ts.`,
    );
  }
  return [s.id, k];
}));
const swatch = (k: Kind) => `<span style="color:${COLOUR[k]}">■</span> ${k}`;

type Verdict = { label: string; why: string };
const verdicts = () => {
  const rows = readTsv(GOLD);
  const out = new Map<string, Verdict>();
  for (const [pre, dep, label, why] of rows.slice(1)) {
    const p = resolveConcept(pre, idx), d = resolveConcept(dep, idx);
    if (p && d) out.set(pair(p, d), { label, why });
  }
  return out;
};

const link = (id: string) => {
  const s = byId.get(id)!;
  return `<a href="/skill/${encodeURIComponent(id)}">${
    escape(s.display_title)
  }</a> <small>${s.difficulty}</small>`;
};

const verdictCell = (
  pre: string,
  dep: string,
  back: string,
  gold: Map<string, Verdict>,
) => {
  const v = gold.get(pair(pre, dep));
  if (v) {
    return `<td class="${v.label === "1" ? "yes" : "no"}">${
      v.label === "1" ? "prereq" : "not prereq"
    } ${escape(v.why)}</td>`;
  }
  // A row for the reverse pair is context: its 0 agrees with the edge, its 1
  // contradicts it. The edge itself still takes a verdict.
  const r = gold.get(pair(dep, pre));
  const note = r
    ? `<span class="${r.label === "1" ? "no" : "yes"}">reversed: ${
      r.label === "1" ? "prereq" : "not prereq"
    } ${escape(r.why)}</span>`
    : "";
  return `<td>${note}<form method="post" action="/verdict">
<input type="hidden" name="prereq" value="${pre}">
<input type="hidden" name="skill" value="${dep}">
<input type="hidden" name="back" value="${escape(back)}">
<input name="why" placeholder="why">
<button name="label" value="1" title="prereq">✓</button>
<button name="label" value="0" title="not prereq">✗</button>
</form></td>`;
};

const edgeTable = (
  rows: { pre: string; dep: string; source: string }[],
  back: string,
) => {
  if (!rows.length) return "<p>None.</p>";
  const gold = verdicts();
  return `<table><tr><th>prereq</th><th></th><th>skill</th><th>source</th><th>verdict</th></tr>${
    rows.map((e) =>
      `<tr><td>${link(e.pre)}</td><td>→</td><td>${link(e.dep)}</td><td>${
        escape(e.source)
      }</td>${verdictCell(e.pre, e.dep, back, gold)}</tr>`
    ).join("")
  }</table>`;
};

const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><title>${
      escape(title)
    } · audit</title><style>
body{font:14px/1.4 system-ui;margin:0 auto;max-width:72rem;padding:1rem}
header{display:flex;gap:1rem;align-items:center;border-bottom:1px solid #ccc;padding-bottom:.5rem}
header form{flex:1}header input{width:100%}
table{border-collapse:collapse;width:100%}td,th{padding:2px 6px;text-align:left;vertical-align:top;border-bottom:1px solid #eee}
small{color:#888}.yes{color:#070}.no{color:#a00}dt{font-weight:600}dd{margin:0 0 .5rem}
ol.chain li{margin:2px 0}
.graph{overflow-x:auto}.graph text{font-size:11px}.heat td{text-align:center;font-size:11px}
.tree details,.tree div{margin-left:1.2rem}.tree>details,.tree>div{margin-left:0}
</style><header><a href="/">audit</a><form action="/search"><input name="q" placeholder="search title or id" autofocus></form><a href="/tree">ESCO tree</a><a href="/random">random skill</a></header><main><h1>${
      escape(title)
    }</h1>${body}</main>`,
    { headers: { "content-type": "text/html; charset=utf-8" } },
  );

const fail = (status: number, msg: string) =>
  new Response(msg, { status, headers: { "content-type": "text/plain" } });

const sourceMatrix = () => {
  const n = new Map<string, number>();
  for (const e of edges) {
    const k = `${kind.get(e.pre)}\t${kind.get(e.dep)}`;
    n.set(k, (n.get(k) ?? 0) + 1);
  }
  return `<table><tr><th>prereq ↓ dependent →</th>${
    KINDS.map((k) => `<th>${swatch(k)}</th>`).join("")
  }</tr>${
    KINDS.map((a) =>
      `<tr><th>${swatch(a)}</th>${
        KINDS.map((b) => `<td>${n.get(`${a}\t${b}`) ?? 0}</td>`).join("")
      }</tr>`
    ).join("")
  }</table>`;
};

const bandHeat = () => {
  const bands = Array.from({ length: 20 }, (_, i) => i + 1);
  return `<table class="heat"><tr><th></th>${
    bands.map((b) => `<th>${b}</th>`).join("")
  }</tr>${
    KINDS.map((k) => {
      const counts = bands.map((b) =>
        skills.filter((s) => kind.get(s.id) === k && s.difficulty === b).length
      );
      const max = Math.max(1, ...counts);
      return `<tr><th>${swatch(k)}</th>${
        counts.map((c) =>
          `<td title="${c}" style="background:${COLOUR[k]}${
            Math.round(255 * c / max).toString(16).padStart(2, "0")
          }">${c || ""}</td>`
        ).join("")
      }</tr>`;
    }).join("")
  }</table>`;
};

// Ancestors up to UP levels and direct dependents, in columns by distance.
const UP = 4;
const NODE_MAX = 60;
const neighbourhood = (id: string) => {
  const level = new Map([[id, 0]]);
  let frontier = [id];
  let capped = false;
  for (let l = 1; l <= UP && frontier.length; l++) {
    const next = [
      ...new Set(frontier.flatMap((f) => byId.get(f)!.prereqs)),
    ].filter((p) => !level.has(p));
    const room = Math.max(0, NODE_MAX - level.size + 1);
    if (next.length > room) capped = true;
    next.slice(0, room).forEach((p) => level.set(p, -l));
    frontier = next;
  }
  const deps = dependents.get(id) ?? [];
  deps.slice(0, NODE_MAX / 2).forEach((d) => level.set(d, 1));
  const cols = Map.groupBy(level.keys(), (n) => level.get(n)!);
  const order = [...cols.keys()].sort((a, b) => a - b);
  const [W, H, BOX] = [230, 20, 210];
  const pos = new Map<string, { x: number; y: number }>();
  order.forEach((l, c) =>
    cols.get(l)!.sort((a, b) =>
      byId.get(a)!.title.localeCompare(byId.get(b)!.title)
    ).forEach((n, r) => pos.set(n, { x: c * W, y: r * H }))
  );
  const rows = Math.max(...[...cols.values()].map((c) => c.length));
  const lines = [...pos].flatMap(([n, b]) =>
    byId.get(n)!.prereqs.filter((p) => pos.has(p)).map((p) => {
      const a = pos.get(p)!;
      return `<line x1="${a.x + BOX}" y1="${a.y + 8}" x2="${b.x}" y2="${
        b.y + 8
      }"/>`;
    })
  );
  const cut = (t: string) => {
    const cs = Array.from(t);
    return cs.length > 32 ? cs.slice(0, 31).join("") + "…" : t;
  };
  const boxes = [...pos].map(([n, { x, y }]) => {
    const s = byId.get(n)!;
    return `<a href="/skill/${encodeURIComponent(n)}"><title>${
      escape(s.title)
    } (band ${s.difficulty})</title><rect x="${x}" y="${y}" width="${BOX}" height="16" fill="${
      COLOUR[kind.get(n)!]
    }" fill-opacity="${n === id ? 0.6 : 0.18}"/><text x="${x + 4}" y="${
      y + 12
    }">${escape(cut(s.display_title))}</text></a>`;
  });
  const hidden = (capped ? `Ancestors cut at ${NODE_MAX}. ` : "") +
    (depth.get(id)! > UP ? "Deeper ancestors are cut. " : "") +
    (deps.length > NODE_MAX / 2
      ? `${NODE_MAX / 2} of ${deps.length} dependents shown.`
      : "");
  return `<p>Columns: ancestors ${UP} levels up, this skill, its dependents. ${hidden}</p>
<div class="graph"><svg width="${order.length * W}" height="${
    rows * H
  }"><g stroke="#bbb">${lines.join("")}</g>${boxes.join("")}</svg></div>`;
};

// The ESCO hierarchy through `parent`, folded with <details>.
const treePage = () => {
  const size = new Map<string, number>();
  const sizeOf = (id: string, d = 0): number => {
    if (d > 50) {
      throw new Error(
        `skills.tsv: expected a parent chain under 50 rows, received a longer one at ${id}. A cycle in parent: rerun deno run -A pipeline.ts finalize.`,
      );
    }
    const got = size.get(id);
    if (got !== undefined) return got;
    const n = (children.get(id) ?? []).reduce(
      (a, c) => a + 1 + sizeOf(c, d + 1),
      0,
    );
    size.set(id, n);
    return n;
  };
  const byTitle = (a: string, b: string) =>
    byId.get(a)!.title.localeCompare(byId.get(b)!.title);
  const node = (id: string): string => {
    const cs = (children.get(id) ?? []).sort(byTitle);
    const deps = (dependents.get(id) ?? []).length;
    const label = `${link(id)} <small>${
      byId.get(id)!.prereqs.length
    } prereqs, ${deps} dependents</small>`;
    return cs.length
      ? `<details><summary>${label} <small>· ${
        sizeOf(id)
      } below</small></summary>${cs.map(node).join("")}</details>`
      : `<div>${label}</div>`;
  };
  const roots = skills.filter((s) => kind.get(s.id) === "esco" && !s.parent)
    .map((s) => s.id).sort(byTitle);
  return page(
    "ESCO tree",
    `<p>${roots.length} roots. Each row shows its band, and its prereq and dependent counts. O*NET and Learning Commons rows hang off this tree by prereq edges only: open a skill to see them.</p><div class="tree">${
      roots.map(node).join("")
    }</div>`,
  );
};

const home = () => {
  const bands = Map.groupBy(skills, (s) => s.difficulty);
  const max = Math.max(...[...bands.values()].map((b) => b.length));
  const roots = skills.filter((s) => !s.prereqs.length).length;
  return page(
    "skill-tree",
    `<p>${skills.length} skills, ${edges.length} edges, ${roots} roots.</p>
<h2>Edges by source</h2><p>Each link shows ${SAMPLE} random edges of one source.</p>
<table>${
      [...sources].sort((a, b) => b[1].length - a[1].length).map(([s, es]) =>
        `<tr><td><a href="/sample?source=${encodeURIComponent(s)}">${
          escape(s)
        }</a></td><td>${es.length}</td></tr>`
      ).join("")
    }</table>
<h2>Rows by source</h2><table>${
      KINDS.map((k) =>
        `<tr><td>${swatch(k)}</td><td>${
          skills.filter((s) => kind.get(s.id) === k).length
        }</td></tr>`
      ).join("")
    }</table>
<h2>Edges between sources</h2><p>Row: the prereq's source. Column: the dependent's source.</p>${sourceMatrix()}
<h2>Bands by source</h2><p>Darker cells hold more of that source's rows.</p>${bandHeat()}
<h2>Skills by band</h2><table>${
      [...bands].sort((a, b) => a[0] - b[0]).map(([b, ss]) =>
        `<tr><td>${b}</td><td>${ss.length}</td><td><div style="background:#69c;height:.8em;width:${
          (100 * ss.length / max).toFixed(1)
        }%"></div></td></tr>`
      ).join("")
    }</table>`,
  );
};

const skillPage = (id: string, back: string) => {
  const s = byId.get(id);
  if (!s) {
    return fail(404, `Expected a skill id of skills.tsv, received "${id}".`);
  }
  // The chain that sets the band: each step takes the deepest prereq.
  const chain = [id];
  for (let at = id; byId.get(at)!.prereqs.length;) {
    at = byId.get(at)!.prereqs.reduce((a, b) =>
      depth.get(b)! > depth.get(a)! ? b : a
    );
    chain.push(at);
  }
  const list = (ids: string[]) =>
    ids.length ? ids.map(link).join(", ") : "<small>none</small>";
  const text = (xs: string[]) =>
    xs.length ? escape(xs.join(", ")) : "<small>none</small>";
  const grade = s.grade_start === null
    ? "<small>none</small>"
    : `${s.grade_start}–${s.grade_end}`;
  return page(
    s.title,
    `<p>${escape(s.description)}</p>
<dl><dt>id</dt><dd>${s.id}</dd>
<dt>band</dt><dd>${s.difficulty} (depth ${depth.get(id)})</dd>
<dt>grades</dt><dd>${grade}</dd>
<dt>sources</dt><dd>${swatch(kind.get(id)!)} (${text(s.sources)})</dd>
<dt>refs</dt><dd>${text(s.refs)}</dd>
<dt>parent</dt><dd>${s.parent ? link(s.parent) : "<small>none</small>"}</dd>
<dt>children</dt><dd>${list(children.get(id) ?? [])}</dd>
<dt>topics</dt><dd>${text(s.topics)}</dd>
<dt>badges</dt><dd>${
      s.topics.filter((t) => badgeSkills.has(t)).map(badgeLink).join(", ") ||
      "<small>none</small>"
    }</dd>
<dt>occupations</dt><dd>${text(s.occupations)}</dd></dl>
<h2>Neighbourhood</h2>${neighbourhood(id)}
<h2>Prereqs</h2>${
      edgeTable(
        s.prereqs.map((p) => ({
          pre: p,
          dep: id,
          source: edgeSource.get(pair(p, id))!,
        })),
        back,
      )
    }
<h2>Dependents</h2>${
      edgeTable(
        (dependents.get(id) ?? []).map((d) => ({
          pre: id,
          dep: d,
          source: edgeSource.get(pair(id, d))!,
        })),
        back,
      )
    }
<h2>Deepest chain</h2><ol class="chain">${
      chain.map((c) => `<li>${link(c)}</li>`).join("")
    }</ol>`,
  );
};

const badgePage = (topic: string) => {
  const members = badgeSkills.get(topic);
  if (!members) {
    return fail(
      404,
      `Expected a topic that holds 10 to 100 skills, received "${topic}".`,
    );
  }
  const inside = new Set(members);
  const needs = new Set(
    members.flatMap((id) => byId.get(id)!.prereqs).filter((p) =>
      !inside.has(p)
    ),
  );
  const list = (ids: Iterable<string>) =>
    `<ol>${
      [...ids].sort((a, b) => depth.get(a)! - depth.get(b)!).map((id) =>
        `<li>${link(id)}</li>`
      ).join("")
    }</ol>`;
  return page(
    `Badge: ${topic}`,
    `<p>${members.length} skills, easiest first.</p>${list(members)}
<h2>Needed first</h2><p>${needs.size} direct prereqs outside the badge.</p>${
      list(needs)
    }`,
  );
};

const verdict = async (req: Request) => {
  // Any page open in the browser can post a form here; only this page may.
  const origin = req.headers.get("origin");
  if (origin !== new URL(req.url).origin) {
    return fail(
      403,
      `Expected origin ${
        new URL(req.url).origin
      }, received ${origin}. Post verdicts from the audit page.`,
    );
  }
  const f = await req.formData();
  const field = (k: string) => {
    const v = f.get(k);
    if (typeof v !== "string") {
      throw new Error(`Expected form field ${k}, received none.`);
    }
    return v;
  };
  const [pre, dep, label, why, back] = [
    "prereq",
    "skill",
    "label",
    "why",
    "back",
  ]
    .map(field);
  if (!byId.has(pre) || !byId.has(dep)) {
    return fail(
      400,
      `Expected two skill ids of skills.tsv, received "${pre}" and "${dep}".`,
    );
  }
  if (label !== "0" && label !== "1") {
    return fail(
      400,
      `Expected label 1 (a prereq) or 0 (no prereq), received "${label}".`,
    );
  }
  if (/[\t\r\n]/.test(why)) {
    return fail(
      400,
      `Expected a why with no tab or line break, received ${
        JSON.stringify(why)
      }.`,
    );
  }
  // "//host" and "/\host" are off-site URLs to a browser.
  if (!back.startsWith("/") || /^\/[\/\\]/.test(back)) {
    return fail(
      400,
      `Expected a back path that starts with /, received "${back}".`,
    );
  }
  const gold = verdicts();
  if (gold.has(pair(pre, dep))) {
    return fail(
      409,
      `${GOLD} already holds a row for ${pre} -> ${dep}. Edit the file to change it.`,
    );
  }
  // The gold check in pipeline_test.ts refuses a two-way positive.
  if (label === "1" && gold.get(pair(dep, pre))?.label === "1") {
    return fail(
      409,
      `${GOLD} already holds ${dep} -> ${pre} as a prereq; both ways would make a cycle. Edit the file to change it.`,
    );
  }
  const body = Deno.readTextFileSync(GOLD);
  if (!body.endsWith("\n")) {
    return fail(
      500,
      `Expected ${GOLD} to end with a newline, received none. Fix the file.`,
    );
  }
  // Only a random sample page gives an unbiased edge, so only its verdicts
  // carry the edge source that stage status grades precision by.
  const source = edgeSource.get(pair(pre, dep)) ?? "";
  const sample = back.startsWith("/sample?") && GRADED.includes(source)
    ? source
    : "";
  Deno.writeTextFileSync(
    GOLD,
    `${pre}\t${dep}\t${label}\t${why}\t${sample}\n`,
    { append: true },
  );
  return new Response(null, { status: 303, headers: { location: back } });
};

export default {
  fetch(req: Request): Response | Promise<Response> {
    const url = new URL(req.url);
    const here = url.pathname + url.search;
    let path: string;
    try {
      path = decodeURIComponent(url.pathname);
    } catch {
      return fail(
        400,
        `Expected a path in valid percent-encoding, received ${url.pathname}.`,
      );
    }
    if (req.method === "POST" && url.pathname === "/verdict") {
      return verdict(req);
    }
    if (req.method !== "GET") {
      return fail(405, `Expected GET, received ${req.method}.`);
    }
    if (url.pathname === "/") return home();
    if (url.pathname === "/tree") return treePage();
    if (url.pathname === "/random") {
      const s = skills[Math.floor(Math.random() * skills.length)];
      return new Response(null, {
        status: 302,
        headers: { location: `/skill/${s.id}` },
      });
    }
    if (path.startsWith("/skill/")) return skillPage(path.slice(7), here);
    if (path.startsWith("/badge/")) return badgePage(path.slice(7));
    if (url.pathname === "/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase().trim();
      const hits = q
        ? skills.filter((s) =>
          s.id.includes(q) || s.title.toLowerCase().includes(q)
        )
        : [];
      return page(
        `Search: ${q}`,
        `<p>${hits.length} matches${
          hits.length > SEARCH_MAX ? `, first ${SEARCH_MAX} shown` : ""
        }.</p><ul>${
          hits.slice(0, SEARCH_MAX).map((s) => `<li>${link(s.id)}</li>`).join(
            "",
          )
        }</ul>`,
      );
    }
    if (url.pathname === "/sample") {
      const source = url.searchParams.get("source") ?? "";
      const pool = sources.get(source);
      if (!pool) {
        return fail(
          404,
          `Expected an edge source of build/6_edges.tsv (${
            [...sources.keys()].join(", ")
          }), received "${source}".`,
        );
      }
      // NOTE: The seed sits in the URL, so a verdict's redirect shows the same
      // sample. Alternative: a fresh shuffle per load. Each verdict then loses
      // the rows not yet judged.
      const seed = url.searchParams.get("seed");
      const fresh = `/sample?source=${encodeURIComponent(source)}&seed=${
        Math.floor(Math.random() * 1e9)
      }`;
      if (!seed) {
        return new Response(null, {
          status: 302,
          headers: { location: fresh },
        });
      }
      // FNV-1a over seed and pair: a stable shuffle.
      const rank = (e: { pre: string; dep: string }) => {
        let h = 0x811c9dc5;
        for (const c of `${seed}\t${e.pre}\t${e.dep}`) {
          h = Math.imul(h ^ c.charCodeAt(0), 0x01000193) >>> 0;
        }
        return h;
      };
      const picked = pool.map((e) => ({ e, r: rank(e) }))
        .sort((a, b) => a.r - b.r).slice(0, SAMPLE).map((x) => x.e);
      return page(
        `${SAMPLE} random ${source} edges`,
        `<p><a href="${escape(fresh)}">Another sample</a></p>${
          edgeTable(picked, here)
        }`,
      );
    }
    return fail(
      404,
      `Expected /, /search, /tree, /random, /skill/<id>, /badge/<topic>, or /sample, received ${url.pathname}.`,
    );
  },
};
