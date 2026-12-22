import { parse as parseCsv } from "@std/csv/parse";
import { TextLineStream } from "@std/streams/text-line-stream";

const DATA = new URL(".", import.meta.url).pathname;

async function exists(path: string): Promise<boolean> {
  try {
    await Deno.stat(path);
    return true;
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return false;
    throw e;
  }
}

async function mkdir(path: string) {
  await Deno.mkdir(path, { recursive: true });
}

// Writes through a temp file, so a crash leaves no half-written gzip.
async function writeGzip(dest: string, data: BlobPart): Promise<number> {
  const gz = new Uint8Array(
    await new Response(
      new Blob([data]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  );
  await Deno.writeFile(dest + ".tmp", gz);
  await Deno.rename(dest + ".tmp", dest);
  return gz.byteLength;
}

// Learning Commons knowledge graph, CC BY 4.0. The raw export is 986 MB, so the
// step streams it and keeps a filtered, gzipped extract that git tracks.
// REVIEW: Track an extract of only the rows stage list reads. Alternative: keep
// the raw jsonl (986 MB, gitignored) and read it in stage list. It makes the
// test fail on a fresh clone and costs a 986 MB download before every test run.
const LC_VERSION = "v1.16.0";
const LC_URL =
  `https://cdn.learningcommons.org/knowledge-graph/${LC_VERSION}/exports`;
const LC_EXTRACT = DATA + "learningcommons/graph.jsonl.gz";
const LC_TIMEOUT_MS = 20 * 60_000;
// The export gives each relationship's ends as node identifiers.
const LC_EDGES = new Set(["buildsTowards", "hasStandardAlignment"]);

type Json = Record<string, unknown>;

async function* jsonLines(url: string): AsyncGenerator<Json> {
  const t0 = performance.now();
  const r = await fetch(url, { signal: AbortSignal.timeout(LC_TIMEOUT_MS) });
  if (!r.ok || !r.body) {
    throw new Error(
      `expected a 200 response with a body from ${url}, received ${r.status} ${r.statusText}. Check LC_VERSION against github.com/learning-commons-org/knowledge-graph.`,
    );
  }
  let n = 0;
  try {
    const lines = r.body.pipeThrough(new TextDecoderStream()).pipeThrough(
      new TextLineStream(),
    );
    for await (const line of lines) {
      n++;
      if (!line) continue;
      const o = JSON.parse(line);
      if (typeof o !== "object" || o === null || Array.isArray(o)) {
        throw new Error(
          `expected a JSON object, received ${line.slice(0, 80)}`,
        );
      }
      yield o as Json;
    }
  } catch (e) {
    throw new Error(
      `${url}:${n} after ${Math.round((performance.now() - t0) / 1000)} s: ${
        (e as Error).message
      }. Run the download again.`,
    );
  }
}

const lcStr = (o: Json, key: string, where: string): string => {
  const v = o[key];
  if (typeof v !== "string") {
    throw new Error(
      `${where}: expected "${key}" as a string, received ${
        JSON.stringify(v)
      }. The export schema changed: check LC_VERSION.`,
    );
  }
  return v;
};

const lcGrades = (props: Json, where: string): string[] => {
  const g = JSON.parse(lcStr(props, "gradeLevel", where));
  if (!Array.isArray(g) || !g.every((x) => typeof x === "string")) {
    throw new Error(
      `${where}: expected gradeLevel as a JSON array of strings, received ${
        JSON.stringify(g)
      }`,
    );
  }
  return g;
};

async function learningCommons() {
  if (await exists(LC_EXTRACT)) {
    console.log(`  skip: ${LC_EXTRACT} exists`);
    return;
  }
  const frameworkCurrent = new Map<string, boolean>();
  const items = new Map<string, Json>();
  const itemGrades = new Map<string, string[]>();
  const components = new Map<string, Json>();
  for await (const o of jsonLines(`${LC_URL}/nodes.jsonl`)) {
    const id = lcStr(o, "identifier", "nodes.jsonl");
    const where = `nodes.jsonl ${id}`;
    const labels = o.labels;
    if (
      !Array.isArray(labels) || typeof labels[0] !== "string" ||
      typeof o.properties !== "object" || o.properties === null ||
      Array.isArray(o.properties)
    ) {
      throw new Error(
        `${where}: expected labels as an array of text and properties as an object, received labels ${
          JSON.stringify(labels)
        } and properties ${
          JSON.stringify(o.properties)?.slice(0, 80)
        }. The export schema changed: check LC_VERSION.`,
      );
    }
    const props = o.properties as Json;
    const label = labels[0];
    if (label === "StandardsFramework") {
      const cur = lcStr(props, "isCurrent", where);
      if (cur !== "true" && cur !== "false") {
        throw new Error(
          `${where}: expected isCurrent as "true" or "false", received "${cur}"`,
        );
      }
      frameworkCurrent.set(id, cur === "true");
    } else if (label === "StandardsFrameworkItem") {
      const grades = lcGrades(props, where);
      itemGrades.set(id, grades);
      // The export marks its own scaffolding (domains, clusters) as groupings.
      if (props.normalizedStatementType === "Standard Grouping") {
        items.set(id, { grouping: true });
        continue;
      }
      items.set(id, {
        k: "item",
        id,
        text: props.description ?? "",
        code: props.statementCode ?? "",
        type: props.statementType ?? "",
        grades,
        attribution: lcStr(props, "attributionStatement", where),
      });
    } else if (label === "LearningComponent") {
      components.set(id, {
        k: "component",
        id,
        text: lcStr(props, "description", where),
        attribution: lcStr(props, "attributionStatement", where),
      });
    }
  }
  console.log(
    `  nodes: ${frameworkCurrent.size} frameworks, ${items.size} items, ${components.size} components`,
  );

  const parent = new Map<string, string>();
  const supported = new Map<string, Set<string>>();
  const edges: [string, string, string][] = [];
  for await (const o of jsonLines(`${LC_URL}/relationships.jsonl`)) {
    const rel = lcStr(o, "label", "relationships.jsonl");
    const from = lcStr(o, "source_identifier", `relationships.jsonl ${rel}`);
    const to = lcStr(o, "target_identifier", `relationships.jsonl ${rel}`);
    if (rel === "hasChild") {
      const first = Array.isArray(o.source_labels)
        ? o.source_labels[0]
        : undefined;
      if (typeof first !== "string") {
        throw new Error(
          `relationships.jsonl hasChild ${from}: expected source_labels as an array of strings, received ${
            JSON.stringify(o.source_labels)
          }. The export schema changed: check LC_VERSION.`,
        );
      }
      if (first.startsWith("Standards")) parent.set(to, from);
    } else if (rel === "supports") {
      const grades = itemGrades.get(to);
      if (!grades) {
        throw new Error(
          `relationships.jsonl supports ${from}: expected a standards item as target ${to}, received none. The export schema changed: check LC_VERSION.`,
        );
      }
      const set = supported.get(from) ?? new Set();
      grades.forEach((g) => set.add(g));
      supported.set(from, set);
    } else if (LC_EDGES.has(rel)) edges.push([rel, from, to]);
  }

  // An item is current when the framework at the top of its hasChild chain is.
  const kept = new Set<string>();
  for (const [id, item] of items) {
    if (item.grouping || !item.text) continue;
    let top = id, hops = 0;
    while (parent.has(top)) {
      top = parent.get(top)!;
      if (++hops > 50) {
        throw new Error(
          `relationships.jsonl: expected a hasChild chain under 50 levels from item ${id}, received a longer one. The graph has a cycle.`,
        );
      }
    }
    const cur = frameworkCurrent.get(top);
    if (cur === undefined) {
      throw new Error(
        `relationships.jsonl: expected item ${id} under a framework, received the chain end ${top}. The export schema changed: check LC_VERSION.`,
      );
    }
    if (cur) kept.add(id);
  }

  const attributions: string[] = [];
  const lines: string[] = [];
  const attributionOf = (s: string): number => {
    let i = attributions.indexOf(s);
    if (i < 0) i = attributions.push(s) - 1;
    return i;
  };
  for (const id of kept) {
    const item = items.get(id)!;
    lines.push(JSON.stringify({
      ...item,
      attribution: attributionOf(item.attribution as string),
    }));
  }
  for (const [id, c] of components) {
    lines.push(JSON.stringify({
      ...c,
      grades: [...supported.get(id) ?? []],
      attribution: attributionOf(c.attribution as string),
    }));
  }
  let nEdges = 0;
  for (const [rel, from, to] of edges) {
    if (!kept.has(from) || !kept.has(to)) continue;
    lines.push(JSON.stringify({ k: "edge", rel, from, to }));
    nEdges++;
  }
  // The statements sit first, so a reader sees what the rows cite.
  lines.unshift(
    JSON.stringify({ k: "attributions", statements: attributions }),
  );
  await mkdir(DATA + "learningcommons");
  const gzBytes = await writeGzip(LC_EXTRACT, lines.join("\n") + "\n");
  console.log(
    `  extract: ${kept.size} items, ${components.size} components, ${nEdges} edges, ${
      (gzBytes / 1e6).toFixed(1)
    } MB gzipped`,
  );
}

// ESCO–O*NET occupation crosswalk (ESCO Secretariat and USDOL/ETA, version 1,
// Sep 2022), published on esco.ec.europa.eu/en/use-esco/other-crosswalks under
// the ESCO terms. The CSV is 3 MB, mostly occupation descriptions, so git
// tracks a gzip of the three columns stage status reads.
// NOTE: Pin the URL and SHA-256 of the 2023-08 upload. Alternative: follow
// the crosswalk page. It picks up a new version, but changes the eval with no
// commit here.
const ESCO_ONET_URL =
  "https://esco.ec.europa.eu/system/files/2023-08/ONET_%28Occupations%29_0_updated.csv";
const ESCO_ONET_SHA256 =
  "82179a0a3340da97b63df90134d8d941ec3c2c478334d855b69e4dd57a91b620";
const ESCO_ONET_COLUMNS = [
  "O*NET Id",
  "ESCO or ISCO URI",
  "Type of Match",
];

async function escoOnet() {
  const dest = DATA + "esco/onet_crosswalk.tsv.gz";
  if (await exists(dest)) {
    console.log(`  skip: ${dest} exists`);
    return;
  }
  console.log(`  GET ${ESCO_ONET_URL}`);
  const r = await fetch(ESCO_ONET_URL, { signal: AbortSignal.timeout(60_000) });
  if (!r.ok) {
    throw new Error(
      `expected 2xx, received ${r.status} ${r.statusText} from ${ESCO_ONET_URL}. Find the "O*NET crosswalk (occupations)" link on esco.ec.europa.eu/en/use-esco/other-crosswalks, then update ESCO_ONET_URL.`,
    );
  }
  const raw = new Uint8Array(await r.arrayBuffer());
  const hex = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", raw)),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  if (hex !== ESCO_ONET_SHA256) {
    throw new Error(
      `${ESCO_ONET_URL}: expected SHA-256 ${ESCO_ONET_SHA256}, received ${hex}. ESCO may have published a new crosswalk version: read its header, then update ESCO_ONET_SHA256.`,
    );
  }
  // A metadata block precedes the header row.
  const text = new TextDecoder().decode(raw);
  const start = text.indexOf("\nO*NET Id,");
  if (start < 0) {
    throw new Error(
      `${ESCO_ONET_URL}: expected a header row that starts "O*NET Id,", received none. The file layout changed: update escoOnet in data/download.ts.`,
    );
  }
  const rows = parseCsv(text.slice(start + 1));
  const idx = ESCO_ONET_COLUMNS.map((c) => rows[0].indexOf(c));
  if (idx.includes(-1)) {
    throw new Error(
      `${ESCO_ONET_URL}: expected columns ${
        JSON.stringify(ESCO_ONET_COLUMNS)
      }, received ${JSON.stringify(rows[0])}. Update ESCO_ONET_COLUMNS.`,
    );
  }
  const out = rows.map((r) => idx.map((i) => r[i]).join("\t"));
  const size = await writeGzip(dest, out.join("\n") + "\n");
  console.log(
    `  ${out.length - 1} pairs, ${(size / 1e3).toFixed(0)} KB gzipped`,
  );
}

const steps: { label: string; fn: () => Promise<void> }[] = [
  {
    label:
      "learning commons knowledge graph (US state standards, learning components; 986 MB streamed)",
    fn: learningCommons,
  },
  { label: "esco–o*net occupation crosswalk (3 MB)", fn: escoOnet },
];

console.log(`Downloading ${steps.length} datasets to ${DATA}\n`);

const failed: string[] = [];
for (const [i, step] of steps.entries()) {
  console.log(`\n[${i + 1}/${steps.length}] ${step.label}`);
  try {
    await step.fn();
    console.log("  done");
  } catch (e) {
    // AbortSignal.timeout rejects with a bare "Signal timed out".
    const msg = e instanceof DOMException && e.name === "TimeoutError"
      ? `expected "${step.label}" to download within its timeout, received a timeout. Check the network, then rerun; a partial download restarts.`
      : e instanceof Error
      ? e.message
      : e;
    console.error(`  ERROR: ${msg}`);
    failed.push(step.label);
  }
}
if (failed.length) {
  console.error(
    `\n${failed.length} of ${steps.length} steps failed: ${
      failed.join("; ")
    }. Read the ERROR lines above, then run the downloader again; finished steps skip.`,
  );
  Deno.exit(1);
}
