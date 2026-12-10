import Anthropic from "@anthropic-ai/sdk";
import { gunzipSync, gzipSync } from "node:zlib";
import { parse as parseCsvText } from "@std/csv/parse";
import { unescape } from "@std/html/entities";
import entityList from "@std/html/named-entity-list.json" with {
  type: "json",
};

export const BUILD = "build";

export type Skill = {
  id: string;
  title: string;
  description: string;
  sources: string[];
  tags: string[];
  // The persistent id of each source item the skill holds (REF_SOURCES).
  refs: string[];
};

// ---------- util ----------

// unescape scans with one regex of every entity name; each entity starts with &.
export const decodeEntities = (s: string) =>
  s.includes("&") ? unescape(s, { entityList }) : s;

export function h32(s: string): number {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h;
}

// NFKD leaves these Latin letters whole. Fold each to its ASCII spelling.
const FOLD: Record<string, string> = {
  ß: "ss",
  ø: "o",
  ł: "l",
  đ: "d",
  ı: "i",
  æ: "ae",
  œ: "oe",
  ð: "d",
  þ: "th",
};

const FOLD_RE = new RegExp(`[${Object.keys(FOLD).join("")}]`, "g");

// The slug before the 80-character cap. Longer, and slugify adds a hex hash.
// Each run of other characters becomes one hyphen, and none sits at an edge.
// ASCII with no entity skips the decode, NFKD, and folds: each leaves it as is.
export const slugBase = (s: string) =>
  (!/[&\u0080-\uffff]/.test(s) ? s.toLowerCase() : decodeEntities(s)
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(FOLD_RE, (c) => FOLD[c])).match(/[a-z0-9]+/g)?.join("-") ?? "";

export const slugify = (s: string) => {
  const base = slugBase(s);
  if (base.length <= 80) return base;
  const hash = h32(base).toString(16).padStart(8, "0").slice(0, 6);
  let out = "";
  for (const tok of base.split("-")) {
    if (out.length + 1 + tok.length + 7 > 80) break;
    out += (out ? "-" : "") + tok;
  }
  return out ? `${out}-${hash}` : base.slice(0, 73) + "-" + hash;
};

export const STAGE_OF: Record<string, string> = {
  [`${BUILD}/1_skills.tsv`]: "list",
  [`${BUILD}/1e_seed_edges.tsv`]: "seed-edges",
  [`${BUILD}/1m_lc_ids.tsv`]: "list",
  [`${BUILD}/1n_rejected.tsv`]: "list",
  [`${BUILD}/7_rejected.tsv`]: "finalize",
  [`${BUILD}/1j_lcsh_tree.tsv`]: "trees",
  [`${BUILD}/1k_dbpedia_tree.tsv`]: "trees",
  [`${BUILD}/1l_topic_refs.tsv`]: "trees",
  [`${BUILD}/2_ids.tsv`]: "embed",
  [`${BUILD}/2_embeddings.bin`]: "embed",
  [`${BUILD}/2_pathological.tsv`]: "embed",
  [`${BUILD}/3_tagged.tsv`]: "tag",
  [`${BUILD}/3b_tagged_deduped.tsv`]: "dedupe",
  [`${BUILD}/3b_aliases.tsv`]: "dedupe",
  [`${BUILD}/3b_rejected.tsv`]: "dedupe",
  [`${BUILD}/3c_onet_map.tsv.gz`]: "onet",
  [`${BUILD}/3d_onet_links.tsv`]: "onet",
  [`${BUILD}/3e_lightcast_map.tsv.gz`]: "lightcast",
  [`${BUILD}/3f_lightcast_links.tsv`]: "lightcast",
  [`${BUILD}/3g_certatlas_map.tsv.gz`]: "certatlas",
  [`${BUILD}/3h_certatlas_links.tsv`]: "certatlas",
  [`${BUILD}/3i_downward_map.tsv.gz`]: "downward",
  [`${BUILD}/3j_downward_links.tsv`]: "downward",
  [`${BUILD}/4_difficulty.tsv`]: "difficulty",
  [`${BUILD}/4_stats.json`]: "difficulty",
  [`${BUILD}/5_prereqs.tsv.gz`]: "prereq",
  [`${BUILD}/5_prereq_pools.tsv.gz`]: "prereq",
  [`${BUILD}/5b_expand.tsv.gz`]: "prereq",
  [`${BUILD}/5d_testable.tsv.gz`]: "prereq",
  [`${BUILD}/5c_snap.tsv.gz`]: "prereq",
  [`${BUILD}/6_edges.tsv`]: "postproc",
  [`${BUILD}/8_prereq_sample.tsv`]: "status",
  "skills.tsv": "finalize",
};

export function rerun(path: string): string {
  const stage = STAGE_OF[path];
  if (!stage) throw new Error(`no stage writes ${path}. Add it to STAGE_OF.`);
  return `Run: deno run -A pipeline.ts ${stage}`;
}

// Status scores a NotFound as 0; every other caller crashes on it.
export function need(path: string): string {
  try {
    Deno.statSync(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
    throw new Deno.errors.NotFound(`${path}: missing. ${rerun(path)}`);
  }
  return path;
}

export const TAGGED = `${BUILD}/3b_tagged_deduped.tsv`;

// Rows of a header-first table. The header is rows[0].
function headed(path: string, rows: string[][]): string[][] {
  if (!rows.length || rows[0].every((c) => !c)) {
    throw new Error(
      `${path}: expected a header row, received an empty file. Re-download the file.`,
    );
  }
  const head = rows[0];
  const i = rows.findIndex((r, j) =>
    j > 0 && r.length === head.length && r.every((c, k) => c === head[k])
  );
  if (i > 0) {
    throw new Error(
      `${path}:${
        i + 1
      }: expected a data row, received a copy of the header. A file was concatenated twice; re-download it.`,
    );
  }
  return rows;
}

export function readTsv(path: string): string[][] {
  const rows: string[][] = [];
  Deno.readTextFileSync(path).split("\n").forEach((l, i) => {
    l = l.replace(/\r$/, "");
    if (!l) return;
    const r = l.split("\t");
    if (rows.length && r.length !== rows[0].length) {
      throw new Error(
        `${path}:${i + 1}: expected ${
          rows[0].length
        } tab-separated fields like the header, received ${r.length}. Re-download the file.`,
      );
    }
    rows.push(r);
  });
  return headed(path, rows);
}

export function readCsv(path: string): string[][] {
  const text = Deno.readTextFileSync(path);
  let rows: string[][];
  try {
    rows = parseCsvText(text, { fieldsPerRecord: 0 });
  } catch (e) {
    throw new Error(
      `${path}: expected RFC 4180 CSV with a constant field count, received ${
        (e as Error).message
      }. Re-download the file.`,
    );
  }
  return headed(path, rows);
}

// The index of a header column, or a throw that names the file.
export function col(rows: string[][], name: string, path: string): number {
  const i = rows[0].indexOf(name);
  if (i < 0) {
    throw new Error(
      `${path}: expected a column "${name}" in the header, received ${
        JSON.stringify(rows[0])
      }. The source changed its schema; update the reader or re-download the file.`,
    );
  }
  return i;
}

// A path that ends in .gz holds gzip: readText gunzips it, and writeAtomic
// gzips a string for it. GitHub refuses a file over 100 MB, and the four 5_*
// caches of stage prereq approach it as plain text.
export function readText(path: string): string {
  if (!path.endsWith(".gz")) return Deno.readTextFileSync(path);
  // A missing file stays a NotFound: a missing cache reads as empty.
  const bytes = Deno.readFileSync(path);
  try {
    return new TextDecoder().decode(gunzipSync(bytes));
  } catch (e) {
    throw new Error(
      `${path}: expected a gzip file, received ${bytes.length} bytes that gunzip rejects (${
        (e as Error).message
      }). Restore it: jj restore ${path}`,
    );
  }
}

export function writeAtomic(path: string, data: string | Uint8Array) {
  const tmp = `${path}.tmp`;
  if (typeof data !== "string") Deno.writeFileSync(tmp, data);
  else if (path.endsWith(".gz")) Deno.writeFileSync(tmp, gzipSync(data));
  else Deno.writeTextFileSync(tmp, data);
  Deno.renameSync(tmp, path);
}

// NOTE: An append to a gzip cache rewrites the whole file (write tmp, then
// rename), so resumableClaude appends once per batch. Alternative: append one
// gzip member per batch. It keeps git deltas small, but a crash mid-append
// leaves a torn member that gunzip rejects.
export function appendRows(path: string, rows: string) {
  if (!path.endsWith(".gz")) {
    Deno.writeTextFileSync(path, rows, { append: true });
    return;
  }
  let old = "";
  try {
    old = readText(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  writeAtomic(path, old + rows);
}

export function writeStats(
  stage: string | number,
  stats: Record<string, unknown>,
) {
  const path = `${BUILD}/${stage}_stats.json`;
  writeAtomic(path, JSON.stringify(stats, null, 2));
  console.log(`[stage ${stage}] stats → ${path}`);
}

// A missing cache reads as empty: it has no rows before its first write.
export function loadTsvCache(path: string): Map<string, string> {
  let text = "";
  try {
    text = readText(path);
  } catch (e) {
    if (!(e instanceof Deno.errors.NotFound)) throw e;
  }
  // Writers end every row with a newline, so a missing one is a torn append.
  if (text && !text.endsWith("\n")) {
    throw new Error(
      `${path}: expected a newline after the last row, received "${
        text.slice(text.lastIndexOf("\n") + 1).slice(0, 80)
      }". A run stopped mid-write; delete that last row.`,
    );
  }
  const m = new Map<string, string>();
  text.split("\n").forEach((line, i) => {
    if (!line) return;
    const tab = line.indexOf("\t");
    if (tab < 0) {
      throw new Error(
        `${path}:${i + 1}: expected "key<TAB>value", received "${
          line.slice(0, 80)
        }". Delete that row and rerun the stage that writes it.`,
      );
    }
    if (!m.has(line.slice(0, tab))) {
      m.set(line.slice(0, tab), line.slice(tab + 1));
    }
  });
  return m;
}

export const STOPWORDS = new Set([
  "the",
  "a",
  "an",
  "of",
  "in",
  "on",
  "for",
  "to",
  "and",
  "or",
  "is",
  "at",
  "by",
  "with",
  "from",
  "as",
  "be",
  "that",
  "this",
]);

export const SIG_STOP = new Set([
  ...STOPWORDS,
  "are",
  "their",
  "its",
  "these",
  "those",
]);

// A title's words, lowercase and sorted, less stopwords and short words: the
// key of stage dedupe's signature merge, and of stage downward's one
// candidate per statement.
export const tokenSig = (title: string): string =>
  title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(/\s+/)
    .filter((w) => w.length >= 2 && !SIG_STOP.has(w))
    .filter((w) => w.length >= 3 || /[0-9]/.test(w))
    .sort().join(" ");

// ---------- ollama ----------

const OLLAMA = "http://localhost:11434";
const EMBED_MODEL = "nomic-embed-text";
export const EMBED_DIM = 768;

// Cosine of two normalized rows. Four sums break the chain of dependent adds:
// 1.5× faster in V8 than one sum; eight sums add nothing. EMBED_DIM is a
// multiple of 4.
export function dot(
  a: Float32Array,
  aOff: number,
  b: Float32Array,
  bOff: number,
): number {
  let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
  for (let d = 0; d < EMBED_DIM; d += 4) {
    s0 += a[aOff + d] * b[bOff + d];
    s1 += a[aOff + d + 1] * b[bOff + d + 1];
    s2 += a[aOff + d + 2] * b[bOff + d + 2];
    s3 += a[aOff + d + 3] * b[bOff + d + 3];
  }
  return (s0 + s1) + (s2 + s3);
}

// Junk topics. Stage dedupe and stage finalize both filter them.
const FRAMEWORK_RE =
  /-standards|-20\d\d|^sced-|^content-khan|^ccss$|^ngss$|next-generation-science|k-5-mathematics|adult-basic-education|cte-standards|curriculum|course-codes|^skills$|^content$|^learning-stage-|\d{4}-\d{4}|\d{2}-\d{2}-updates|scope-and-sequence|-sy\d{4}|-effective-starting|early-childhood-standards/;
const WIKI_CAT_RE =
  /-officials-and-employees$|-by-country$|-by-region$|-by-type$|-by-year$|-by-nationality$|-introduced-in-|-established-in-|-disestablished-in-|-founded-in-|-born-in-|-died-in-|-set-in-|^people-in-|-people$|-in-history$|^wikiproject-|-templates$|^years-in-|^decades-in-|^centuries-in-|-matches$|-aircraft$|-records$|-(judges|officials|employees|members|persons)$/;
const YEAR_RE = /(^|-)(19|20)\d\d(-|$)|^\d+$/;
export const isJunkTopic = (t: string): boolean =>
  FRAMEWORK_RE.test(t) || WIKI_CAT_RE.test(t) || YEAR_RE.test(t);

// REVIEW: Claude Haiku 5.5 through the Batches API, and the laptop stays cool.
// Alternative: gpt-oss:20b on Ollama. It costs nothing but runs about 3 days
// at full load on the Mac.
const GEN_MODEL = "claude-haiku-5-5";
// REVIEW: resumableClaude sends thinking off. On the 212 skills with an
// expert positive pair (20 Nov), picks + expand + snap with thinking off made
// 75 expert hits at precision 0.50 and recall 0.132; adaptive thinking at
// effort "low", run twice, made 67 and 65 at 0.55 and 0.117. The precision gap
// (0.05) is one standard error. Output tokens fall 17× on picks and 11× on
// snap. The CSP run (20 Nov) took 568M input and 27M output tokens, about
// $35. On 40 enrich summaries adaptive thinking barely fired (662 vs 638
// output tokens), and the names differed only in wording. Alternative:
// adaptive thinking at effort "low", the setting of every cache row before
// 20 Nov. Picks keep it (opts.think): without it 16,970 of 348,622 replies
// reasoned in prose and named no numbers. A JSON schema fixes the format, but
// then picks grow ("Count backward from 20": 8 picks), ungraded.
// Thinking counts against max_tokens; a reply that hits the cap is rejected.
const THINK_TOKENS = 2000;
// A batch takes up to 100,000 requests. request_counts stays at 0 until the
// batch ends, so smaller batches show progress (one of 10,000 took 7.5 h).
const BATCH_SIZE = 2_000;
// The API expires a batch after 24 hours.
const BATCH_WAIT_MS = 25 * 3600_000;
const BATCH_POLL_MS = 30_000;
const RESULT_IDLE_MS = 5 * 60_000;
// Round 1 sends every uncached prompt; round 2 resends the ones that errored,
// expired, or (opts.refused) Claude refused.
const ROUNDS = 2;
// NOTE: A judge prompt that Claude refuses on JUDGE_REFUSAL_ASKS asks in one
// run caches REFUSED, so no rerun pays for it. A prompt refused once in a run
// stays open, and the next run asks again. The count lives in memory, one ask
// per round. Alternative: count the asks per key across runs. It needs a new
// store, or a cache value that means "refused once", which every cache reader
// must then skip. Lightcast "Biological Toxins" refused on two runs (8 Dec).
export const JUDGE_REFUSAL_ASKS = ROUNDS;
export const REFUSED = "refused";
export const CACHE_PATH = `${BUILD}/2_cache.bin`;
const CACHE_RECORD_BYTES = 32 + EMBED_DIM * 4;

// A cold model load takes tens of seconds; a request past this bound has hung.
const OLLAMA_TIMEOUT_MS = 300_000;

// Retries a transient failure (network, timeout, 429, 5xx) once.
async function ollama(
  path: string,
  body: { model: string; [key: string]: unknown },
): Promise<Record<string, unknown>> {
  const t0 = performance.now();
  let received = "";
  for (let attempt = 1; attempt <= 2; attempt++) {
    let status = 0;
    try {
      const res = await fetch(`${OLLAMA}${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(OLLAMA_TIMEOUT_MS),
      });
      if (res.ok) {
        const j = await res.json();
        if (typeof j !== "object" || j === null || "error" in j) {
          throw new Error(
            `ollama ${path}: expected a JSON object without "error", received ${
              JSON.stringify(j).slice(0, 200)
            }`,
          );
        }
        return j;
      }
      status = res.status;
      received = `HTTP ${status}: ${(await res.text()).slice(0, 200)}`;
    } catch (e) {
      if ((e as Error).message.startsWith(`ollama ${path}:`)) throw e;
      received = (e as Error).message;
    }
    if (status && status !== 429 && status < 500) break;
  }
  throw new Error(
    `ollama ${path}: expected HTTP 200, received ${received} after ${
      ((performance.now() - t0) / 1000).toFixed(0)
    }s. Check that ${OLLAMA} serves ${body.model}: ollama serve; ollama pull ${body.model}`,
  );
}

// A hedge opens a refusal: at the start of the reply, after an optional
// "Sorry,", or after a first-person subject. A definition says "cannot be
// instantiated", and a refusal says "I cannot define". The subject follows the
// start, a punctuation mark, or a joining word, so "Roman numeral I can't
// appear" stays a definition.
const HEDGE = String
  .raw`(?:cannot|can['’]?t|could(?: not|n['’]t)|unable to|not (?:familiar|able|aware|sure|certain)|do(?: not|n['’]t) (?:have|know|recogni[sz]e)|would need|need more|won['’]t|apologi[sz]e)`;
const REFUSAL_RE = new RegExp(
  String
    .raw`^(?:(?:I['’]m |I am )?sorry[,.!—–-]* (?:but )?)?(?:${HEDGE}|not enough)\b` +
    String
      .raw`|(?:^|[,.;:!?—–-] ?|\b(?:afraid|but|and|so|unfortunately|sorry|that|which) )(?:I|we)(?:['’]m| am| are|['’]re)? (?:(?:really|simply|currently|just|still) )?${HEDGE}\b` +
    String
      .raw`|no (?:recognized |clear |standard )?(?:definition|meaning)|without (?:more |further |additional )?(?:context|information)|could you (?:provide|clarify|specify)|recognized definition|clear workplace skill`,
  "i",
);

// About one infill reply in four drafts an answer, checks it against the
// prompt, and revises it: "<draft>. Wait, that's over 100 characters.
// Corrected: <answer>". A marker names such a self-correction; "Wait" and
// "Let me" match in capitals only, as "people wait." is a definition.
const SELF_CHECK_RE =
  /\bWait\b[,.!]|\bHmm\b|\bLet me\b|\b(?:[Cc]ount|[Ll]ength|[Nn]ote|[Cc]haracter count)(?: check)?:|\b(?:[Rr]evised|[Cc]orrected|[Ss]horter|[Ss]hortened|[Ss]hortening|[Rr]evision)\b[^.:]{0,30}:|\b(?:about|roughly|over|under|exceeds?|is) (?:the )?\d{2,3}[- ]?char|\b\d{2,3}[- ]char(?:acter)?s? limit|\bover the (?:\d+[- ])?(?:char(?:acter)? )?limit|\bskill name\b|\b[Ss]till (?:too long|long|over)\b|\btoo long\b/;
// The label that opens a revision: "Corrected version:", "Shorter:".
const REVISION_RE =
  /(?:^|[.!?] )(?:[^.!?:]{0,40}\b)?(?:correcting that|version|revised|corrected|shorter|shortened|shortening|rewritten|final|answer|definition|revision|fixed|attempt|output|restated)\s*:\s*/gi;

const tidy = (s: string) =>
  s.trim().replace(/^[\s"'*_-]+|[\s"'*_-]+$/g, "").replace(/\s+/g, " ");

export function cleanDef(raw: string): string {
  let trimmed = tidy(raw);
  // NOTE: Keep the text after the last revision label of a self-correction;
  // reject one with a marker after it. On 30 sampled revisions from
  // build/1b_infill.tsv, 30 were clean definitions. Alternative: reject every
  // self-correction and ask again. It costs a paid re-ask, and the model
  // repeats the pattern.
  // NOTE: A self-check with no revision label keeps the draft before its
  // first marker when the draft ends in a period. Alternative: drop it and
  // ask again. It pays again for about 2,200 infill prompts, and the model
  // repeats the self-check.
  const mark = SELF_CHECK_RE.exec(trimmed);
  if (mark) {
    const last = trimmed.matchAll(REVISION_RE).reduce(
      (_, m) => m.index + m[0].length,
      -1,
    );
    if (last < 0) {
      trimmed = tidy(trimmed.slice(0, mark.index));
      if (!trimmed.endsWith(".")) return "";
    } else trimmed = tidy(trimmed.slice(last));
    if (SELF_CHECK_RE.test(trimmed)) return "";
  }
  if (!trimmed) return "";
  if (REFUSAL_RE.test(trimmed)) return "";
  if (/^skip$/i.test(trimmed)) return "";
  if (trimmed.length <= 400) return trimmed;
  const head = trimmed.slice(0, 400);
  const lastSent = Math.max(
    head.lastIndexOf(". "),
    head.lastIndexOf("? "),
    head.lastIndexOf("! "),
  );
  if (lastSent > 200) return head.slice(0, lastSent + 1).trim();
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > 200 ? head.slice(0, lastSpace) : head).trim() + "…";
}

// Runs each uncached target through Claude in batches and appends
// `id<TAB>answer` to cachePath. In-flight batch ids sit in cachePath.batches,
// so a rerun after a crash collects them instead of paying again. A request's
// custom_id is the hash of its prompt: an answer to a prompt that has since
// changed matches no target and is dropped.
export async function resumableClaude<T extends { id: string }>(
  label: string,
  cachePath: string,
  targets: T[],
  promptFn: (t: T) => string,
  opts:
    & {
      numPredict?: number;
      model?: string;
      // A JSON schema for the reply; the API constrains the output to it.
      schema?: Record<string, unknown>;
      // Adaptive thinking at effort "low"; else thinking off.
      think?: true;
      // The cache value of a prompt refused JUDGE_REFUSAL_ASKS times; without
      // it, a refused prompt stays uncached.
      refused?: (t: T) => string;
    }
    & (
      // A text cleaner keeps a clean answer as it is, so each run cleans the
      // cached rows again: a stricter cleaner rewrites or drops old answers.
      | { clean?: (raw: string) => string; parse?: never }
      // A parser turns a reply into another form, so it reads new replies only.
      | { parse: (raw: string, item: T) => string; clean?: never }
    ) = {},
): Promise<void> {
  const cleanFn = opts.parse ?? opts.clean ?? cleanDef;
  const model = opts.model ?? GEN_MODEL;
  const statePath = `${cachePath}.batches`;
  const readState = (): string[] => {
    try {
      return Deno.readTextFileSync(statePath).split("\n").filter(Boolean);
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) return [];
      throw e;
    }
  };
  // Two targets can share a prompt; one answer serves both.
  const byHash = new Map<string, T[]>();
  const prompts = new Map<string, string>();
  for (const t of targets) {
    const p = promptFn(t);
    const h = hex(
      new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(p)),
      ),
    ).slice(0, 32);
    (byHash.get(h) ?? byHash.set(h, []).get(h)!).push(t);
    prompts.set(h, p);
  }
  if (!opts.parse) {
    const clean = opts.clean ?? cleanDef;
    let rewritten = 0, dropped = 0;
    const rows = [...loadTsvCache(cachePath)].flatMap(([id, v]) => {
      const c = clean(v);
      if (!c) dropped++;
      else if (c !== v) rewritten++;
      return c ? [`${id}\t${c}\n`] : [];
    });
    if (rewritten || dropped) {
      writeAtomic(cachePath, rows.join(""));
      console.log(
        `[${label}] cleaned the cache again: rewrote ${rewritten} rows, dropped ${dropped} to ask again → ${cachePath}`,
      );
    }
  }
  const todo = () => {
    const cache = loadTsvCache(cachePath);
    return [...byHash].filter(([, ts]) => ts.some((t) => !cache.has(t.id)))
      .map(([h]) => h);
  };
  const first = todo();
  console.log(
    `[${label}] targets=${targets.length} todo=${first.length} prompts, in-flight batches=${readState().length} → ${cachePath}`,
  );
  if (!first.length && !readState().length) return;

  if (!Deno.env.get("ANTHROPIC_API_KEY")) {
    throw new Error(
      `[${label}] expected ANTHROPIC_API_KEY in the environment, received none. ${first.length} prompts wait for ${model}. Export the key (for example from .env: set -a; . ./.env; set +a), then rerun.`,
    );
  }
  // One retry on a transient error (429, 5xx, network); the SDK does the retry.
  // REVIEW: A crash between batches.create and the state append orphans that
  // batch, and the rerun pays for its prompts again (at most BATCH_SIZE, about
  // $0.06). Alternative: adopt unlisted batches from batches.list at startup.
  // It costs a scan of every batch on the account, other projects included.
  const client = new Anthropic({ maxRetries: 1, timeout: 600_000 });
  const t0 = performance.now();
  let done = 0, rejected = 0, stale = 0, inTok = 0, outTok = 0;
  let firstRejected = "", firstInvalid = "";
  const failed: string[] = [];
  const invalid: string[] = [];
  // Refusals of each prompt hash in this run, and the hashes to ask again.
  const refusals = new Map<string, number>();
  const refusedOnce: string[] = [];

  const collect = async (batchId: string) => {
    for (let polls = 0;; polls++) {
      const b = await client.messages.batches.retrieve(batchId);
      if (b.processing_status === "ended") break;
      if (polls * BATCH_POLL_MS > BATCH_WAIT_MS) {
        throw new Error(
          `[${label}] expected batch ${batchId} to end within ${
            BATCH_WAIT_MS / 3600_000
          }h, received status ${b.processing_status} after ${polls} polls. Check it in the Console, then rerun; ${statePath} keeps its id.`,
        );
      }
      await new Promise((r) => setTimeout(r, BATCH_POLL_MS));
    }
    // A rerun reads a batch that a crashed run read in part; readTable throws
    // on a second row for one key.
    const cached = loadTsvCache(cachePath);
    const rows: string[] = [];
    const flush = () => {
      if (rows.length) appendRows(cachePath, rows.splice(0).join(""));
    };
    // The SDK timeout ends when the headers arrive, so a stalled body hangs
    // forever. Abort a results stream that sends nothing for RESULT_IDLE_MS.
    const idle = new AbortController();
    let timer = setTimeout(() => idle.abort(), RESULT_IDLE_MS);
    let n = 0;
    try {
      for await (
        const r of await client.messages.batches.results(batchId, {}, {
          signal: idle.signal,
        })
      ) {
        clearTimeout(timer);
        timer = setTimeout(() => idle.abort(), RESULT_IDLE_MS);
        n++;
        const items = byHash.get(r.custom_id);
        if (!items) {
          stale++;
          continue;
        }
        if (items.every((t) => cached.has(t.id))) continue;
        if (r.result.type !== "succeeded") {
          if (
            r.result.type === "errored" &&
            r.result.error.error.type === "invalid_request_error"
          ) {
            invalid.push(r.custom_id);
            firstInvalid ||= `"${
              items[0].id
            }": ${r.result.error.error.message}`;
          } else failed.push(r.custom_id);
          continue;
        }
        const m = r.result.message;
        inTok += m.usage.input_tokens;
        outTok += m.usage.output_tokens;
        if (opts.refused && m.stop_reason === "refusal") {
          const k = (refusals.get(r.custom_id) ?? 0) + 1;
          refusals.set(r.custom_id, k);
          if (k < JUDGE_REFUSAL_ASKS) refusedOnce.push(r.custom_id);
          for (const item of items) {
            if (cached.has(item.id)) continue;
            done++;
            rejected++;
            firstRejected ||= "refusal: ";
            if (k >= JUDGE_REFUSAL_ASKS) {
              rows.push(`${item.id}\t${opts.refused(item)}\n`);
            }
            console.warn(
              `[${label}] refused ${item.id} (ask ${k} of ${JUDGE_REFUSAL_ASKS}${
                k >= JUDGE_REFUSAL_ASKS ? `: cached "${REFUSED}"` : ""
              })`,
            );
          }
          continue;
        }
        // A refusal or a reply cut at max_tokens is not an answer. A rejected
        // prompt stays uncached, so the next run sends it again.
        const raw = m.stop_reason === "end_turn"
          ? m.content.flatMap((c) => c.type === "text" ? [c.text] : []).join(
            " ",
          ).replace(/[\t\n\r]/g, " ").trim()
          : "";
        for (const item of items) {
          if (cached.has(item.id)) continue;
          done++;
          const cleaned = raw && cleanFn(raw, item);
          if (cleaned) rows.push(`${item.id}\t${cleaned}\n`);
          else {
            rejected++;
            firstRejected ||= `${m.stop_reason}: ${raw}`;
            console.warn(
              `[${label}] rejected ${item.id} (${m.stop_reason}): "${
                raw.slice(0, 200)
              }"`,
            );
          }
        }
      }
    } catch (e) {
      // Keep the answers so far. A failed write must not hide the first
      // error; the rerun reads the batch again.
      try {
        flush();
      } catch (w) {
        console.error(
          `[${label}] ${cachePath}: expected to save the answers of batch ${batchId} read so far, received ${
            (w as Error).message
          }. Rerun: ${statePath} keeps its id.`,
        );
      }
      if (!idle.signal.aborted) throw e;
      throw new Error(
        `[${label}] expected the results of batch ${batchId} to keep arriving, received nothing for ${
          RESULT_IDLE_MS / 60_000
        } min after ${n} results. Rerun: ${statePath} keeps its id, and the cache keeps every answer so far.`,
      );
    } finally {
      clearTimeout(timer);
    }
    flush();
    // Write, then rename: a crash mid-write must not lose the other ids.
    writeAtomic(
      statePath,
      readState().filter((id) => id !== batchId).map((id) => `${id}\n`).join(
        "",
      ),
    );
    console.log(
      `  batch ${batchId} done: ${done} answers, rejected=${rejected}, ${inTok} in / ${outTok} out tokens, ${
        ((performance.now() - t0) / 60_000).toFixed(1)
      }min`,
    );
  };
  // Every in-flight batch finishes and leaves the state file before a throw.
  const collectAll = async () => {
    // One batch at a time: 37 result streams at once stalled for 20 min with
    // 8,549 of 74,000 results read.
    const errs: unknown[] = [];
    for (const id of readState()) await collect(id).catch((e) => errs.push(e));
    if (errs.length) throw errs[0];
    if (invalid.length) {
      throw new Error(
        `[${label}] expected ${model} to accept every prompt, received invalid_request_error on ${invalid.length}. First: ${firstInvalid}. Fix the request in resumableClaude (lib.ts), then rerun; the cache keeps every answer.`,
      );
    }
    // A healthy model answers most prompts; mostly rejects means it is broken.
    if (done >= 200 && rejected / done > 0.5) {
      throw new Error(
        `[${label}] expected under 50% rejected answers, received ${rejected}/${done}. First rejected answer: "${
          firstRejected.slice(0, 200)
        }". Check the prompt and ${model}, then rerun.`,
      );
    }
  };

  for (let round = 1; round <= ROUNDS; round++) {
    await collectAll();
    // Round 1's todo already holds what a crashed run's batches failed or
    // refused.
    const send = round === 1
      ? (failed.length = 0, refusedOnce.length = 0, todo())
      : [...failed.splice(0), ...refusedOnce.splice(0)];
    if (!send.length) break;
    for (let i = 0; i < send.length; i += BATCH_SIZE) {
      const b = await client.messages.batches.create({
        requests: send.slice(i, i + BATCH_SIZE).map((h) => ({
          custom_id: h,
          params: {
            model,
            max_tokens: (opts.numPredict ?? 120) +
              (opts.think ? THINK_TOKENS : 0),
            thinking: { type: opts.think ? "adaptive" : "disabled" },
            output_config: opts.schema
              ? {
                effort: "low",
                format: { type: "json_schema", schema: opts.schema },
              }
              : { effort: "low" },
            messages: [{ role: "user", content: prompts.get(h)! }],
          },
        })),
      });
      Deno.writeTextFileSync(statePath, `${b.id}\n`, { append: true });
      console.log(
        `  round ${round}: sent batch ${b.id} (${
          Math.min(BATCH_SIZE, send.length - i)
        } prompts)`,
      );
    }
  }
  await collectAll();
  if (failed.length) {
    throw new Error(
      `[${label}] expected every request to finish, received ${failed.length} errored or expired twice. Rerun to send them again; the cache keeps ${done} answers.`,
    );
  }
  console.log(
    `[${label}] done ${done} (rejected=${rejected}, stale=${stale}) ${inTok} in / ${outTok} out tokens in ${
      ((performance.now() - t0) / 1000).toFixed(0)
    }s`,
  );
}

// Stage dedupe can merge a canonical id again, so aliases form chains.
export function loadAliasesCollapsed(): Map<string, string> {
  const path = ALIASES.path;
  const raw = new Map<string, string>();
  for (const { dropped_id: d, canonical_id: c } of readTable(ALIASES)) {
    if (d === c) {
      throw new Error(
        `${path}: expected an alias to name another id, received "${d}" → itself. ${
          rerun(path)
        }`,
      );
    }
    raw.set(d, c);
  }
  const collapsed = new Map<string, string>();
  for (const [d] of raw) {
    let cur = d;
    const seen = new Set<string>([cur]);
    for (let next = raw.get(cur); next !== undefined; next = raw.get(cur)) {
      if (seen.has(next) || seen.size > 64) {
        throw new Error(
          `${path}: expected alias chains to end, received a ${
            seen.has(next) ? "cycle" : "chain over 64 hops"
          } from "${d}" through "${next}". ${rerun(path)}`,
        );
      }
      seen.add(next);
      cur = next;
    }
    if (cur !== d) collapsed.set(d, cur);
  }
  return collapsed;
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

// The vectors of the hashes in `want`. The cache holds every text ever
// embedded, gigabytes, so it streams in chunks and keeps only those records.
// A later record of one hash wins, as appends go.
function loadEmbCache(want: Set<string>): Map<string, Float32Array> {
  const cache = new Map<string, Float32Array>();
  let fh: Deno.FsFile;
  try {
    fh = Deno.openSync(CACHE_PATH);
  } catch (e) {
    if (e instanceof Deno.errors.NotFound) return cache;
    throw e;
  }
  try {
    const size = fh.statSync().size;
    if (size % CACHE_RECORD_BYTES !== 0) {
      const whole = size - size % CACHE_RECORD_BYTES;
      throw new Error(
        `${CACHE_PATH}: expected a multiple of ${CACHE_RECORD_BYTES} bytes, received ${size}. A stage that embeds may be appending now: wait for it. Else a run stopped mid-write; keep the whole records: truncate -s ${whole} ${CACHE_PATH}`,
      );
    }
    // A hash's first 4 bytes, big-endian, as its hex spelling starts: one Set
    // lookup per record, and hex only on a hit.
    const heads = new Set([...want].map((h) => parseInt(h.slice(0, 8), 16)));
    const buf = new Uint8Array(CACHE_RECORD_BYTES * 16_384);
    const view = new DataView(buf.buffer);
    for (let pos = 0; pos < size;) {
      const len = Math.min(buf.length, size - pos);
      for (let got = 0; got < len;) {
        const r = fh.readSync(buf.subarray(got, len));
        if (r === null) {
          throw new Error(
            `${CACHE_PATH}: expected ${size} bytes, received ${
              pos + got
            }: the file shrank during the read. Rerun the stage.`,
          );
        }
        got += r;
      }
      for (let off = 0; off < len; off += CACHE_RECORD_BYTES) {
        if (!heads.has(view.getUint32(off))) continue;
        const hash = hex(buf.subarray(off, off + 32));
        if (!want.has(hash)) continue;
        cache.set(
          hash,
          new Float32Array(
            buf.buffer.slice(off + 32, off + CACHE_RECORD_BYTES),
          ),
        );
      }
      pos += len;
    }
  } finally {
    fh.close();
  }
  return cache;
}

export async function embedBatch(
  contents: string[],
  label: string,
): Promise<Float32Array[]> {
  const hashes = await Promise.all(contents.map(async (c) =>
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(c)),
    )
  ));
  const hashHex = hashes.map(hex);
  const cache = loadEmbCache(new Set(hashHex));
  const fh = Deno.openSync(CACHE_PATH, { create: true, append: true });
  // One index per distinct text: a duplicate text shares the answer.
  const missing = [...new Map(hashHex.map((h, i) => [h, i])).values()]
    .filter((i) => !cache.has(hashHex[i]));
  console.error(
    `[${label}] embedding ${contents.length} (${missing.length} new)`,
  );
  let done = 0;
  const t0 = performance.now();
  let next = 0;
  async function worker() {
    while (next < missing.length) {
      const i = missing[next++];
      const { embedding } = await ollama("/api/embeddings", {
        model: EMBED_MODEL,
        prompt: contents[i],
      });
      if (!Array.isArray(embedding) || embedding.length !== EMBED_DIM) {
        throw new Error(
          `ollama ${EMBED_MODEL}: expected a ${EMBED_DIM}-float embedding, received length ${
            Array.isArray(embedding) ? embedding.length : typeof embedding
          } for "${contents[i].slice(0, 60)}"`,
        );
      }
      const vec = new Float32Array(embedding);
      cache.set(hashHex[i], vec);
      const rec = new Uint8Array(CACHE_RECORD_BYTES);
      rec.set(hashes[i], 0);
      rec.set(new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength), 32);
      fh.writeSync(rec);
      done++;
      if (done % 500 === 0) {
        const el = (performance.now() - t0) / 1000;
        console.log(
          `  ${done}/${missing.length} (${(done / el).toFixed(1)}/s)`,
        );
      }
    }
  }
  await Promise.all(Array.from({ length: 8 }, () => worker()));
  fh.close();
  return contents.map((_, i) => cache.get(hashHex[i])!);
}

export function normalize(v: Float32Array, what: string): Float32Array {
  let sq = 0;
  for (let i = 0; i < v.length; i++) sq += v[i] * v[i];
  if (!(sq > 0)) {
    throw new Error(
      `embedding of ${what}: expected a nonzero, finite vector, received squared norm ${sq}. Rerun: deno run -A pipeline.ts embed`,
    );
  }
  const inv = 1 / Math.sqrt(sq);
  const r = new Float32Array(v.length);
  for (let i = 0; i < v.length; i++) r[i] = v[i] * inv;
  return r;
}

type RawEmbeddings = {
  ids: string[];
  emb: Float32Array;
  idToEmbIdx: Map<string, number>;
};

// REVIEW: Stage status holds the 1.2 GB read for its run through this slot.
// Stage embed rewrites the file in the same process on a full chain, so a
// permanent memo would go stale. Alternative: pass the embeddings down every
// call (embeddingFallback, normalizedEmbeddingsForSkills). It adds a
// parameter to each and to their callers.
let rawMemo: { v?: RawEmbeddings } | undefined;

export async function withRawEmbeddingsMemo<T>(
  run: () => Promise<T>,
): Promise<T> {
  rawMemo = {};
  try {
    return await run();
  } finally {
    rawMemo = undefined;
  }
}

export function loadRawEmbeddings(): RawEmbeddings {
  if (!rawMemo) return readRawEmbeddings();
  return rawMemo.v ??= readRawEmbeddings();
}

function readRawEmbeddings(): RawEmbeddings {
  const ids = readTable(IDS).map((r) => r.id);
  const binPath = `${BUILD}/2_embeddings.bin`;
  const bin = Deno.readFileSync(need(binPath));
  if (bin.byteLength !== ids.length * EMBED_DIM * 4) {
    throw new Error(
      `${binPath}: expected ${
        ids.length * EMBED_DIM * 4
      } bytes (${ids.length} ids × ${EMBED_DIM} × 4), received ${bin.byteLength}. ${
        rerun(binPath)
      }`,
    );
  }
  const emb = new Float32Array(bin.buffer, bin.byteOffset, bin.byteLength / 4);
  const idToEmbIdx = new Map(ids.map((id, i) => [id, i]));
  return { ids, emb, idToEmbIdx };
}

export function normalizedEmbeddingsForSkills(
  skillIds: string[],
): Float32Array {
  const { emb, idToEmbIdx } = loadRawEmbeddings();
  // Shared memory, so workers (inWorkers) read it without a copy.
  const vecs = new Float32Array(
    new SharedArrayBuffer(skillIds.length * EMBED_DIM * 4),
  );
  for (let i = 0; i < skillIds.length; i++) {
    const ei = idToEmbIdx.get(skillIds[i]);
    if (ei === undefined) {
      throw new Error(
        `${BUILD}/2_ids.tsv: expected an embedding for "${
          skillIds[i]
        }", received none. ${rerun(`${BUILD}/2_ids.tsv`)}`,
      );
    }
    vecs.set(
      normalize(
        emb.subarray(ei * EMBED_DIM, (ei + 1) * EMBED_DIM),
        `"${skillIds[i]}"`,
      ),
      i * EMBED_DIM,
    );
  }
  return vecs;
}

// ---------- University course prerequisites ----------

const TIMINGS = ["before", "concurrent", "before_or_concurrent"] as const;

// A course title wraps its topic: "Introduction to Topology", "Calculus III
// for Engineers", "Microprocessors Lab". The resolver matches skills, so the
// wrapping goes. "in X" stays ("Ethics in Islam"), and "for X" goes only for
// an audience ("Analytics for Accounting" stays).
const COURSE_LEAD =
  /^(?:(?:an?|the)\s+)?(?:introduction to|introductory|intro to|fundamentals of|principles of|foundations of|elements of|basics of|basic|survey of|topics in|special topics in|selected topics in|seminar in|seminar on|advanced topics in|advanced|elementary|intermediate|general|essentials of|honou?rs)\s+(?:the\s+)?/i;
const COURSE_TAIL =
  /(?:\s*[-–:,(]\s*|\s+)(?:i{1,3}|iv|vi{0,3}|ix|x|\d{1,3}[a-z]?|[a-d]|part \w+|level \w+|lab(?:oratory)?|practicum|workshop|seminar|studio|tutorial|clinical|lecture|capstone|honou?rs|for [\w ,&'/-]*?(?:engineer(?:s|ing)|students|majors|teachers|educators|nurses|translators|planners|managers|scientists|professionals|beginners|architects|designers|technologists))\)?$/i;
// "CEN 271": a title that is only a code names no topic.
const CODE_TITLE = /^[A-Z]{2,5}\s?\d{3,4}[A-Z]?$/;
// "Practicum II" strips to "Practicum": a course format, and a hub that
// closes seed cycles between unrelated topics.
const WRAPPER_ONLY =
  /^(?:lab(?:oratory)?|practicum|workshop|seminar|studio|tutorial|clinical|lecture|capstone|honou?rs|internship|project|thesis|research|elective|introduction|special topics)$/i;
// Four passes strip "Advanced Topics in X Lab II"; a fifth would find nothing.
export const courseTopic = (title: string): string => {
  let s = title.replace(/^[\s–-]+/, "");
  for (let k = 0; k < 4; k++) {
    const lead = s.replace(COURSE_LEAD, "") || s;
    const tail = lead.replace(COURSE_TAIL, "").replace(/[\s,:&-]+$/, "");
    // "Soil Mechanics and Laboratory": the tail was part of the topic.
    const n = tail && !/\b(?:and|of|to|in|for|from|the|with|or)$/i.test(tail)
      ? tail
      : lead;
    if (n === s) break;
    s = n;
  }
  return s;
};

// Mendeley fs2hvkps7z: a prerequisite edge names course codes, and a code means
// one course only inside its dataset (institution and edition). The join gives
// each code its title. Only timing "before" is a prerequisite. Each row of an
// OR group is its own pair.
// Treat each alternative of an OR group as a full prereq. Alternative:
// drop every is_alternative edge. It keeps only the mandatory edges and loses
// a quarter of the edges, and every course whose prereq is an "or".
// Key the pair on the two titles, so one pair stands for the many
// editions of a course. Alternative: keep one pair per edition. It counts a
// course once per catalog year and gives the 11-edition university 11 votes.
export async function readCoursePairs(): Promise<{
  pairs: { src: string; dst: string; raw: string }[];
  dropped: { from: string; to: string; raw: string; reason: string }[];
  timingCounts: Record<(typeof TIMINGS)[number], number>;
}> {
  const read = async (name: string): Promise<string[][]> => {
    const path = `data/courses/${name}.csv.gz`;
    let rows: string[][];
    try {
      const stream = new Blob([Deno.readFileSync(path)]).stream().pipeThrough(
        new DecompressionStream("gzip"),
      );
      rows = parseCsvText(await new Response(stream).text(), {
        fieldsPerRecord: 0,
      });
    } catch (e) {
      if (e instanceof Deno.errors.NotFound) {
        throw new Deno.errors.NotFound(
          `${path}: missing. Run: deno run -A data/download.ts`,
        );
      }
      throw new Error(
        `${path}: expected a gzip file of RFC 4180 CSV with a constant field count, received ${
          (e as Error).message
        }. Re-download it: rm ${path}; deno run -A data/download.ts`,
      );
    }
    return headed(path, rows);
  };
  const clean = (t: string) => t.replace(/\s+/g, " ").trim();
  const courses = await read("courses");
  const iDs = col(courses, "dataset", "data/courses/courses.csv.gz"),
    iCode = col(courses, "code", "data/courses/courses.csv.gz"),
    iTitle = col(courses, "title", "data/courses/courses.csv.gz");
  // A code printed twice with different titles is a parse artifact in the
  // source: the pair has no sure title. An empty title is no title.
  // A prereq code missing from `code` but present as `canonical_code`
  // stays no-course. Alternative: index canonical_code too. It may join a
  // different course, because the dataset does not say canonical_code is an alias.
  const titles = new Map<string, Set<string>>();
  for (const c of courses.slice(1)) {
    const k = `${c[iDs]}\t${c[iCode]}`;
    if (!titles.has(k)) titles.set(k, new Set());
    const t = clean(c[iTitle]);
    if (t) titles.get(k)!.add(t);
  }
  const edgesPath = "data/courses/prereq_edges.csv.gz";
  const edges = await read("prereq_edges");
  const iD = col(edges, "dataset", edgesPath),
    iInst = col(edges, "institution", edgesPath),
    iS = col(edges, "source_prereq", edgesPath),
    iT = col(edges, "target_course", edgesPath),
    iAlt = col(edges, "is_alternative", edgesPath),
    iTiming = col(edges, "timing", edgesPath);
  const timingCounts = { before: 0, concurrent: 0, before_or_concurrent: 0 };
  const pairs: { src: string; dst: string; raw: string }[] = [];
  const dropped: { from: string; to: string; raw: string; reason: string }[] =
    [];
  const seen = new Set<string>();
  const candidates: {
    src: string;
    dst: string;
    raw: string;
    key: string;
    from: string;
    to: string;
  }[] = [];
  // Topic pair → the institutions that give it in this direction.
  const votes = new Map<string, Set<string>>();
  for (const [i, e] of edges.slice(1).entries()) {
    const timing = e[iTiming] as (typeof TIMINGS)[number];
    if (!TIMINGS.includes(timing)) {
      throw new Error(
        `${edgesPath}:${
          i + 2
        }: expected timing as before, concurrent, or before_or_concurrent, received ${
          JSON.stringify(e[iTiming])
        }. The source schema changed: read its data_dictionary.csv.`,
      );
    }
    if (e[iAlt] !== "0" && e[iAlt] !== "1") {
      throw new Error(
        `${edgesPath}:${i + 2}: expected is_alternative as 0 or 1, received ${
          JSON.stringify(e[iAlt])
        }. The source schema changed: read its data_dictionary.csv.`,
      );
    }
    timingCounts[timing]++;
    if (timing !== "before") continue;
    const raw = `${e[iD]}:${e[iS]}->${e[iT]}`;
    const title = (code: string): { t: string } | { reason: string } => {
      const t = titles.get(`${e[iD]}\t${code}`);
      if (!t) return { reason: "no-course" };
      if (t.size > 1) return { reason: "ambiguous-code" };
      const [only] = t;
      if (!only) return { reason: "no-title" };
      if (CODE_TITLE.test(only)) return { reason: "code-title" };
      const topic = courseTopic(only);
      return WRAPPER_ONLY.test(topic) ? { reason: "no-topic" } : { t: topic };
    };
    const src = title(e[iS]), dst = title(e[iT]);
    if ("reason" in src || "reason" in dst) {
      const reason = "reason" in src
        ? src.reason
        : (dst as { reason: string }).reason;
      dropped.push({ from: e[iS], to: e[iT], raw, reason });
    } else if (src.t.toLowerCase() === dst.t.toLowerCase()) {
      // "Calculus I" before "Calculus II": a sequence, not a topic prereq.
      dropped.push({ from: e[iS], to: e[iT], raw, reason: "same-topic" });
    } else {
      const key = `${src.t}\t${dst.t}`.toLowerCase();
      candidates.push({
        src: src.t,
        dst: dst.t,
        raw,
        key,
        from: e[iS],
        to: e[iT],
      });
      (votes.get(key) ?? votes.set(key, new Set()).get(key)!).add(e[iInst]);
    }
  }
  // REVIEW: One university orders Calculus before Linear algebra, another
  // the reverse, and the seeds cycle. The order more institutions give wins;
  // a tie drops both. Alternative: keep both and let stage postproc break the
  // cycle by rank. It keeps the cycle in the seeds that stage difficulty reads.
  const reverse = (key: string) => key.split("\t").reverse().join("\t");
  for (const c of candidates) {
    const n = votes.get(c.key)!.size, m = votes.get(reverse(c.key))?.size ?? 0;
    if (n === m) {
      dropped.push({
        from: c.from,
        to: c.to,
        raw: c.raw,
        reason: "contested-order",
      });
    } else if (n < m) {
      dropped.push({
        from: c.from,
        to: c.to,
        raw: c.raw,
        reason: "minority-order",
      });
    } else if (!seen.has(c.key)) {
      seen.add(c.key);
      pairs.push({ src: c.src, dst: c.dst, raw: c.raw });
    }
  }
  return { pairs, dropped, timingCounts };
}

// Unchecked: each caller validates the fields it reads.
export function readJson<T = unknown>(path: string): T {
  const text = Deno.readTextFileSync(path);
  try {
    return JSON.parse(text);
  } catch (e) {
    throw new Error(
      `${path}: expected JSON, received ${(e as Error).message}. ${
        path.startsWith(`${BUILD}/`) ? rerun(path) : "Re-download the file."
      }`,
    );
  }
}

// Kahn order, prereqs first. Nodes on a cycle never enter the order.
export function topoOrder(
  skills: { id: string; prereqs: string[] }[],
): string[] {
  const ids = new Set(skills.map((s) => s.id));
  const indeg = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const s of skills) {
    const ps = s.prereqs.filter((p) => p !== s.id && ids.has(p));
    indeg.set(s.id, ps.length);
    for (const p of ps) dependents.set(p, [...dependents.get(p) ?? [], s.id]);
  }
  const order = [...indeg].filter(([, d]) => d === 0).map(([id]) => id);
  for (let i = 0; i < order.length; i++) {
    for (const d of dependents.get(order[i]) ?? []) {
      const left = indeg.get(d)! - 1;
      indeg.set(d, left);
      if (left === 0) order.push(d);
    }
  }
  return order;
}

// Tarjan, iterative. Returns each strongly connected component of 2+ nodes.
// `adj` maps a node to its successors; a node with no successors may be absent.
export function stronglyConnected<T>(adj: Map<T, T[]>): T[][] {
  const index = new Map<T, number>();
  const lowlink = new Map<T, number>();
  const onStack = new Set<T>();
  const stack: T[] = [];
  let idx = 0;
  const sccs: T[][] = [];
  const nodes = new Set<T>(adj.keys());
  for (const ws of adj.values()) for (const w of ws) nodes.add(w);
  const strongconnect = (v0: T) => {
    const callStack: { node: T; iter: Iterator<T>; minLink: number }[] = [];
    index.set(v0, idx);
    lowlink.set(v0, idx);
    idx++;
    stack.push(v0);
    onStack.add(v0);
    callStack.push({
      node: v0,
      iter: (adj.get(v0) || [])[Symbol.iterator](),
      minLink: lowlink.get(v0)!,
    });
    while (callStack.length) {
      const top = callStack[callStack.length - 1];
      const next = top.iter.next();
      if (next.done) {
        lowlink.set(top.node, top.minLink);
        if (lowlink.get(top.node) === index.get(top.node)) {
          const comp: T[] = [];
          while (true) {
            const w = stack.pop()!;
            onStack.delete(w);
            comp.push(w);
            if (w === top.node) break;
          }
          if (comp.length > 1) sccs.push(comp);
        }
        callStack.pop();
        if (callStack.length) {
          const parent = callStack[callStack.length - 1];
          parent.minLink = Math.min(parent.minLink, top.minLink);
        }
        continue;
      }
      const w = next.value;
      if (!index.has(w)) {
        index.set(w, idx);
        lowlink.set(w, idx);
        idx++;
        stack.push(w);
        onStack.add(w);
        callStack.push({
          node: w,
          iter: (adj.get(w) || [])[Symbol.iterator](),
          minLink: lowlink.get(w)!,
        });
      } else if (onStack.has(w)) {
        top.minLink = Math.min(top.minLink, index.get(w)!);
      }
    }
  };
  for (const n of nodes) if (!index.has(n)) strongconnect(n);
  return sccs;
}

// ---------- build tables ----------

// A cell checker: parse returns undefined to reject. `as` finishes "expected <column> as ...".
export type Cell<T> = { as: string; parse: (s: string) => T | undefined };

const SLUG: Cell<string> = {
  as:
    "a slug (lowercase letters and digits joined by single hyphens, at most 80 characters)",
  parse: (s) =>
    s.length <= 80 && /^[a-z0-9]+(-[a-z0-9]+)*$/.test(s) ? s : undefined,
};
const text: Cell<string> = { as: "text", parse: (s) => s };
const maybeSlug: Cell<string> = {
  as: "a slug or empty",
  parse: (s) => s === "" ? "" : SLUG.parse(s),
};
const filled: Cell<string> = {
  as: "non-empty text",
  parse: (s) => s || undefined,
};
const int = (lo: number, hi: number): Cell<number> => ({
  as: `an integer ${lo}–${hi}`,
  parse: (s) => {
    const n = Number(s);
    return /^-?\d+$/.test(s) && n >= lo && n <= hi ? n : undefined;
  },
});
const finite: Cell<number> = {
  as: "a finite number",
  parse: (s) => /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : undefined,
};
const bit: Cell<boolean> = {
  as: "0 or 1",
  parse: (s) => s === "0" ? false : s === "1" ? true : undefined,
};
const grade: Cell<number | null> = {
  as: "an integer or empty",
  parse: (s) => s === "" ? null : /^-?\d+$/.test(s) ? Number(s) : undefined,
};
const slugs = (s: string): string[] | undefined => {
  const ids = s.split(",");
  return ids.every((i) => SLUG.parse(i) !== undefined) ? ids : undefined;
};
const slugList: Cell<string[]> = {
  as: "slugs joined by commas, or empty",
  parse: (s) => s === "" ? [] : slugs(s),
};
const picks: Cell<string[]> = {
  as: '"none" or slugs joined by commas',
  parse: (s) => s === "none" ? [] : slugs(s),
};

export type Columns = Record<string, Cell<unknown>>;
export type Schema<C extends Columns> = {
  path: string;
  columns: C;
  key?: keyof C & string;
  headerless?: true;
  empty?: true;
};
type Row<C extends Columns> = {
  [K in keyof C]: C[K] extends Cell<infer T> ? T : never;
};
const table = <C extends Columns>(s: Schema<C>) => s;

// The sources whose items carry a persistent id, as the prefix of a ref:
// `esco:<uuid>`, `onet:2.A.1.a`, `skillsengland:ST0001/K1`.
export const REF_SOURCES = [
  "bncc",
  "certatlas",
  "csp",
  "digcomp",
  "esco",
  "learningcommons",
  "lightcast",
  "oak",
  "onet",
  "opensalt",
  "skillsengland",
];
const REF_RE = new RegExp(`^(${REF_SOURCES.join("|")}):[^\\s,]+$`);
const REF: Cell<string> = {
  as: `a ref: one of ${
    REF_SOURCES.join(", ")
  }, a colon, and an id with no comma or space`,
  parse: (s) => REF_RE.test(s) ? s : undefined,
};
const refList: Cell<string[]> = {
  as: "distinct refs joined by commas, or empty",
  parse: (s) => {
    if (s === "") return [];
    const xs = s.split(",");
    return new Set(xs).size === xs.length &&
        xs.every((x) => REF.parse(x) !== undefined)
      ? xs
      : undefined;
  },
};
// The ref of an ESCO concept URI: the uuid of a skill or skill group, or the
// path of an ISCED-F group (`esco:isced-f/00`).
export function escoRef(uri: string, where: string): string {
  const m = uri.match(
    /^http:\/\/data\.europa\.eu\/esco\/(?:skill\/([0-9a-f-]{36})|(isced-f\/\d+))$/,
  );
  if (!m) {
    throw new Error(
      `${where}: expected an ESCO skill URI (http://data.europa.eu/esco/skill/<uuid> or .../isced-f/<code>), received ${
        JSON.stringify(uri)
      }. The ESCO export changed its URIs; update escoRef in lib.ts.`,
    );
  }
  return `esco:${m[1] ?? m[2]}`;
}

// NOTE: skills.tsv names the sources of each skill, and this map gives the
// licence and the credit of each source. A source outside the map fails
// writeTable, so a new source needs an entry first. Alternative: drop every
// non-commercial or copyleft source. Junyi is eval only, and MOOCCubeX
// (GPL-3.0) is gone. The readme's Attributions give the full wording.
export const SOURCE_LICENCE: Record<string, string> = {
  bncc: 'CC BY 4.0. Credit "bncc.dev (maintained by Profy)".',
  certatlas: "MIT.",
  csp:
    "Each set states its licence: CC BY 4.0 US, CC BY 3.0 US, or none. Credit the rights holder of the set.",
  digcomp: "CC BY 4.0. Credit the European Commission, DigComp 3.0.",
  esco:
    'Commission Decision 2011/833/EU. Credit "This service uses the ESCO classification of the European Commission." This version is modified.',
  foundation: "Written for this project (data/_foundations.json).",
  learningcommons:
    "CC BY 4.0. Credit the attribution statement of each row, Learning Commons Knowledge Graph.",
  lightcast:
    "Lightcast Open Terms of Use v2.0: non-commercial only. Credit Lightcast as the source, link https://legal.lightcast.io/lightcast-legal/open-terms-of-use, and note that this version is modified. Wikipedia descriptions: CC BY-SA 3.0.",
  oak:
    'Open Government Licence v3.0. Credit "Contains Oak National Academy curriculum data, licensed under the Open Government Licence v3.0."',
  onet:
    "CC BY 4.0. Credit the O*NET 30.1 Database, U.S. Department of Labor, Employment and Training Administration. This version is modified; USDOL/ETA has not approved it.",
  opensalt:
    "Most frameworks state no licence. Rights stay with the publisher of each framework.",
  skillsengland:
    "Open Government Licence v3.0. Show the Skills England logo and its statement (readme).",
};
const sourceList: Cell<string[]> = {
  as: `distinct sources joined by commas, each one of ${
    Object.keys(SOURCE_LICENCE).join(", ")
  } (a new source first needs its licence in SOURCE_LICENCE, lib.ts)`,
  parse: (s) => {
    const xs = s.split(",");
    return new Set(xs).size === xs.length &&
        xs.every((x) => Object.hasOwn(SOURCE_LICENCE, x))
      ? xs
      : undefined;
  },
};
// The sources and tags cells of LIST and TAGGED rows stay strings, because
// each stage splits them as it needs.
const sourceText: Cell<string> = {
  as: sourceList.as,
  parse: (s) => sourceList.parse(s) && s,
};
const tagText: Cell<string> = {
  as: "distinct non-empty tags joined by commas, or empty",
  parse: (s) => {
    if (s === "") return s;
    const xs = s.split(",");
    return new Set(xs).size === xs.length && xs.every((x) => x !== "")
      ? s
      : undefined;
  },
};
const LIST_COLUMNS = {
  id: SLUG,
  title: filled,
  description: text,
  sources: sourceText,
  tags: tagText,
  refs: refList,
};
const TAGGED_COLUMNS = {
  id: SLUG,
  title: filled,
  description: text,
  sources: sourceText,
  tags: tagText,
  occupations: text,
  topics: text,
  refs: refList,
};
const SKILLS_COLUMNS = {
  id: SLUG,
  title: filled,
  display_title: {
    as: "text with a letter",
    parse: (s: string) => /\p{L}/u.test(s) ? s : undefined,
  },
  description: text,
  difficulty: int(1, 20),
  prereqs: slugList,
  occupations: slugList,
  topics: slugList,
  grade_start: grade,
  grade_end: grade,
  sources: sourceList,
  parent: maybeSlug,
  refs: refList,
};
export const PREREQ_CACHE = `${BUILD}/5_prereqs.tsv.gz`;

export const SKILL_LIST = table({
  path: `${BUILD}/1_skills.tsv`,
  key: "id",
  columns: LIST_COLUMNS,
});
// What stage list must not emit, per row of SKILL_LIST. The list test reads a
// sample of CSP sets; stage status reads every row.
export function listDefects(
  rows: { title: string; description: string; tags: string }[],
): Record<"prefix" | "emphasis" | "shortCode" | "mojibake", string[]> {
  // First letter only is case-insensitive, so acronyms like "CAN Bus" pass.
  const prefix =
    /^((Unit|Lesson|Chapter|Benchmark|Standard)\s+[\d.]+|[A-Z][A-Za-z0-9]*(\.[A-Za-z0-9]+)+:\s|(I can,?|[Cc]an|[Cc]ould|[Ss]hould|[Hh]ow to|[Ww]hat is|[Ww]hy does)\s|[*_]*[Ww]ith\s+(modeling|prompting|guidance|support)|[*_])/;
  // Markdown emphasis; a lone "_" is a blank, as in "What does _ mean?".
  const emphasis = /(^|\s)[*_]+[^*_\s][^*_]*[*_]+(\s|[,.]|$)/;
  // UTF-8 read as cp1252: "Ã©" for "é", "â€™" for "’".
  const mojibake = /[ÂÃâ][\u0080-¿ŒœŠšŸŽžƒˆ˜–-›€™]|Â(\s|$)/;
  return {
    prefix: rows.filter((r) => prefix.test(r.title)).map((r) => r.title),
    emphasis: rows.filter((r) => emphasis.test(r.title)).map((r) => r.title),
    shortCode: rows.flatMap((r) => r.tags.split(",")).filter((t) =>
      t.startsWith("code:") && t.length < "code:".length + 4
    ),
    mojibake: rows.filter((r) =>
      mojibake.test(r.title) || mojibake.test(r.description)
    ).map((r) => r.title),
  };
}
// NOTE: A source item that a stage drops lands here with a reason, so the
// coverage conditions of stage status count it as landed. Each stage that
// drops items writes its own table: stage list (parse filters), stage dedupe
// (rare O*NET tools, refused judge prompts), and stage finalize (class area or
// other, orphan cruft). A dedupe merge drops no item: the surviving row takes
// the refs of each row it absorbs. Alternative: one
// table that each stage appends to. A rerun of a stage must then strip its own
// old rows first.
const REJECTED_COLUMNS = { ref: REF, reason: filled };
export const LIST_REJECTED = table({
  path: `${BUILD}/1n_rejected.tsv`,
  key: "ref",
  empty: true,
  columns: REJECTED_COLUMNS,
});
export const DEDUPE_REJECTED = table({
  path: `${BUILD}/3b_rejected.tsv`,
  key: "ref",
  empty: true,
  columns: REJECTED_COLUMNS,
});
export const FINAL_REJECTED = table({
  path: `${BUILD}/7_rejected.tsv`,
  key: "ref",
  empty: true,
  columns: REJECTED_COLUMNS,
});
export const TAGGED_RAW = table({
  path: `${BUILD}/3_tagged.tsv`,
  key: "id",
  columns: TAGGED_COLUMNS,
});
// NOTE: Stage dedupe assigns `parent` and `spine_topics` (escoParents,
// prereq.ts, and each O*NET "child" link), and stage finalize carries them
// into skills.tsv. So the spine evals of stage status grade this file, and
// grade the same values that skills.tsv holds, before the paid stage prereq
// classes the rows. `spine_topics` holds the other ESCO broader concepts and
// the O*NET element topics: each names a spine row, which finalize keeps.
// Alternative: assign them in finalize, as before. Then no spine eval grades a
// build that stops before finalize.
export const TAGGED_DEDUPED = table({
  path: TAGGED,
  key: "id",
  columns: { ...TAGGED_COLUMNS, parent: maybeSlug, spine_topics: slugList },
});
// Learning Commons node id to the skill id that holds it after stage list.
// NOTE: Stage list writes build/1m_lc_ids.tsv (node id to skill id), so that
// buildsTowards and hasStandardAlignment edges resolve exactly. Alternative:
// an lc:<id> tag per node. It needs no file, but the tag cap of 20 loses most
// nodes of a statement that fifty states repeat.
export const LC_IDS = table({
  path: `${BUILD}/1m_lc_ids.tsv`,
  key: "node_id",
  columns: { node_id: filled, skill_id: SLUG },
});
export const ALIASES = table({
  path: `${BUILD}/3b_aliases.tsv`,
  key: "dropped_id",
  empty: true,
  columns: { dropped_id: SLUG, canonical_id: SLUG },
});
export const DIFFICULTY = table({
  path: `${BUILD}/4_difficulty.tsv`,
  key: "id",
  columns: {
    id: SLUG,
    difficulty: int(1, 20),
    difficulty_raw: finite,
    anchored: bit,
  },
});
// `source` names the step that wrote the edge: the seed's source (khan,
// courses, …), `pick` (5_prereqs.tsv.gz), `snap` (a named prereq through
// 5c_snap.tsv.gz), `downward` (3j_downward_links.tsv), or `orphan` (postproc's
// orphan fix). A seed outranks the other origins of its edge. Stage finalize
// ignores the column.
export const EDGES = table({
  path: `${BUILD}/6_edges.tsv`,
  empty: true,
  columns: { skill_id: SLUG, prereq_id: SLUG, source: filled },
});
export const SEEDS = table({
  path: `${BUILD}/1e_seed_edges.tsv`,
  empty: true,
  columns: {
    src_id: SLUG,
    dst_id: SLUG,
    source: filled,
    confidence: finite,
    holdout: bit,
    fallback: bit,
  },
});
export const IDS = table({
  path: `${BUILD}/2_ids.tsv`,
  key: "id",
  headerless: true,
  columns: { id: SLUG },
});
export const PATHOLOGICAL = table({
  path: `${BUILD}/2_pathological.tsv`,
  key: "id",
  headerless: true,
  empty: true,
  columns: { id: SLUG },
});
export const PREREQS = table({
  path: PREREQ_CACHE,
  key: "skill",
  headerless: true,
  columns: { skill: SLUG, picks },
});
// The candidate pool behind each skill's row in PREREQS, as poolHash. A row
// whose skill's pool hash changed is stale.
export const PREREQ_POOLS = table({
  path: `${BUILD}/5_prereq_pools.tsv.gz`,
  key: "skill",
  headerless: true,
  empty: true,
  columns: {
    skill: SLUG,
    pool: {
      as: "12 hex digits",
      parse: (v: string) => /^[0-9a-f]{12}$/.test(v) ? v : undefined,
    },
  },
});
// The skills that the graded pairs of stage status name, and the sources of
// those pairs: `heldout` (held-out seeds), `gold` (data/_gold_edges.tsv),
// `lecturebank`, `junyi`. Stage status writes it from the build it grades;
// stage prereq asks these skills first.
export const PREREQ_SAMPLE = table({
  path: `${BUILD}/8_prereq_sample.tsv`,
  key: "id",
  columns: { id: SLUG, sources: slugList },
});
export const poolHash = async (ids: string[]) =>
  hex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(ids.join(",")),
      ),
    ),
  ).slice(0, 12);
// Stage prereq's expand step: Claude names the prereqs of a skill, "; "
// joined, or "none". Its snap step maps each name's slug to a skill or "none".
export const EXPAND = table({
  path: `${BUILD}/5b_expand.tsv.gz`,
  key: "skill",
  headerless: true,
  columns: { skill: SLUG, names: filled },
});
export const SNAP = table({
  path: `${BUILD}/5c_snap.tsv.gz`,
  key: "name",
  headerless: true,
  columns: {
    name: SLUG,
    match: {
      as: '"none" or a slug',
      parse: (v: string) => v === "none" || SLUG.parse(v) ? v : undefined,
    },
  },
});
// Stage prereq's testable step: Claude's class of each skill.
export const TESTABLE_CLASSES = ["task", "knowledge", "area", "other"];
export const TESTABLE = table({
  path: `${BUILD}/5d_testable.tsv.gz`,
  key: "skill",
  headerless: true,
  columns: {
    skill: SLUG,
    class: {
      as: TESTABLE_CLASSES.join(", "),
      parse: (v: string) => TESTABLE_CLASSES.includes(v) ? v : undefined,
    },
  },
});
// The skills that stage finalize turns into topics: Claude's class area or
// other, and each ESCO skill group (tag esco:group).
// NOTE: An ESCO skill group is class area by construction, with no prompt: a
// group bundles many skills ("languages"). Alternative: let Claude classify
// it. That pays 640 prompts for a known answer, and a group that Claude calls
// knowledge becomes a prereq candidate.
export const topicClassIds = (rows: { id: string; tags: string }[]): Set<
  string
> =>
  new Set([
    ...readTable(TESTABLE).flatMap((r) =>
      r.class === "area" || r.class === "other" ? [r.skill] : []
    ),
    ...rows.flatMap((r) =>
      r.tags.split(",").includes(ESCO_GROUP) ? [r.id] : []
    ),
  ]);
export const ESCO_GROUP = "esco:group";

// NOTE: Each ESCO concept stays one row. Two rows that both hold an ESCO ref
// never merge (stage list's key merge, stage dedupe), and an ESCO skill group
// merges with no row. A non-ESCO item may merge into an ESCO skill. So each
// row holds at most one ESCO concept, and `parent` follows that concept's
// broader link. Alternative: let dedupe merge ESCO near-twins ("financial
// statements", "prepare financial statements"). One row then holds two
// concepts, with two broader chains, and a non-ESCO item that merges into a
// group turns from a skill into a topic.
export type SpineKind = "group" | "esco" | "";
export const spineKind = (s: { tags: string[]; refs: string[] }): SpineKind =>
  s.tags.includes(ESCO_GROUP)
    ? "group"
    : s.refs.some((r) => r.startsWith("esco:"))
    ? "esco"
    : "";
export const spineApart = (a: SpineKind, b: SpineKind): boolean =>
  a === "group" || b === "group" || (a === "esco" && b === "esco");

// An O*NET item: an element, a DWA, a task, a tool, or a technology. It merges
// with no other row in stage list or stage dedupe; stage onet maps it onto the
// spine, and stage dedupe applies each "same" link.
// An O*NET skill, knowledge, or ability element: a hierarchy row.
export const onetElement = (tags: string): boolean =>
  /(^|,)onet:(skill|knowledge|ability)(,|$)/.test(tags);
export const onetItem = (refs: string[]): boolean =>
  refs.some((r) => r.startsWith("onet:"));
// A technology example has no id, so its ref is its lowercase name, escaped
// so that a space or a comma cannot break the refs column.
export const onetTechRef = (lowercaseName: string) =>
  `onet:tech/${encodeURIComponent(lowercaseName)}`;

// A Lightcast skill that no ESCO concept holds. Like an O*NET item, it merges
// with no other row in stage dedupe; stage lightcast maps it onto the spine,
// and stage dedupe applies its links. Stage list still merges it with a row of
// the same name (the "same match"), an ESCO row included.
export const lightcastItem = (refs: string[]): boolean =>
  refs.some((r) => r.startsWith("lightcast:")) &&
  !refs.some((r) => r.startsWith("esco:"));

// A Claude judge's answer for one item (stages onet and lightcast): the same
// skill as a target row, a child of one, or none; or REFUSED, when Claude
// refused the prompt (JUDGE_REFUSAL_ASKS).
export type JudgeAnswer =
  | { label: "same" | "child"; target: string }
  | { label: "none" | typeof REFUSED };
// The cache value of an answer: "none", REFUSED, or the label, a space, and a
// target ref that `fits` allows.
const judgeAnswerCell = (
  as: string,
  fits: (label: "same" | "child", target: string) => boolean,
): Cell<JudgeAnswer> => ({
  as: `${as}, or "${REFUSED}"`,
  parse: (v) => {
    if (v === "none" || v === REFUSED) return { label: v };
    const m = v.match(/^(same|child) (\S+)$/);
    if (!m || REF.parse(m[2]) === undefined) return undefined;
    const label = m[1] as "same" | "child";
    return fits(label, m[2]) ? { label, target: m[2] } : undefined;
  },
});

// Claude's answer for each O*NET DWA, task, tool, and technology ref (stage
// onet): the same skill as an ESCO concept, a child of one, or none.
export const ONET_MAP = table({
  path: `${BUILD}/3c_onet_map.tsv.gz`,
  key: "ref",
  headerless: true,
  columns: {
    ref: REF,
    answer: judgeAnswerCell(
      '"none", or "same" or "child", a space, and an ESCO ref',
      (_, t) => t.startsWith("esco:"),
    ),
  },
});

// Claude's answer for the first Lightcast ref of each list row that no ESCO
// concept holds (stage lightcast): the same skill as an ESCO skill or as an
// O*NET row that stage onet put under one, a child of an ESCO skill or skill
// group, or none.
const lightcastAnswer = judgeAnswerCell(
  '"none", "same" and an ESCO or O*NET ref, or "child" and an ESCO ref',
  (l, t) => t.startsWith("esco:") || (l === "same" && t.startsWith("onet:")),
);
const lightcastRef: Cell<string> = {
  as: "a lightcast: ref",
  parse: (s) => s.startsWith("lightcast:") ? REF.parse(s) : undefined,
};
export const LIGHTCAST_MAP = table({
  path: `${BUILD}/3e_lightcast_map.tsv.gz`,
  key: "ref",
  headerless: true,
  columns: { ref: lightcastRef, answer: lightcastAnswer },
});
// What stage lightcast decided for stage dedupe: the answer of each Lightcast
// ref of a list row. A ref on an ESCO row (stage list's same match) is "same"
// that row's ESCO ref.
export const LIGHTCAST_LINKS = table({
  path: `${BUILD}/3f_lightcast_links.tsv`,
  key: "ref",
  empty: true,
  columns: { ref: lightcastRef, answer: lightcastAnswer },
});
// What stage onet decided for later stages. `same`, `child`: target is the
// ESCO ref. `none`: the item keeps its own row. `rare`: a tool or technology
// with no match that under ONET_RARE_MIN occupations list; stage dedupe drops
// its row (DEDUPE_REJECTED). `refused`: Claude refused the prompt; stage
// dedupe drops its row (DEDUPE_REJECTED). `topic`: ref is an ESCO concept,
// and target an O*NET element that becomes a topic of its row.
type OnetLink = "same" | "child" | "none" | "rare" | typeof REFUSED;
export const ONET_LINKS = table({
  path: `${BUILD}/3d_onet_links.tsv`,
  empty: true,
  columns: {
    ref: REF,
    link: {
      as: `same, child, none, rare, ${REFUSED}, or topic`,
      parse: (v: string) =>
        ["same", "child", "none", "rare", REFUSED, "topic"].includes(v)
          ? v as OnetLink | "topic"
          : undefined,
    },
    target: {
      as: "a ref or empty",
      parse: (v: string) => v === "" ? "" : REF.parse(v),
    },
  },
});
// The links by kind; throws on a row whose target does not fit its link, or
// an O*NET ref with two links.
export function readOnetLinks(): {
  of: Map<string, { link: OnetLink; target: string }>;
  topics: Map<string, string[]>;
} {
  const of = new Map<string, { link: OnetLink; target: string }>();
  const topics = new Map<string, string[]>();
  readTable(ONET_LINKS).forEach(({ ref, link, target }, k) => {
    const where = `${ONET_LINKS.path}:${k + 2}`;
    const ok = link === "topic"
      ? ref.startsWith("esco:") && target.startsWith("onet:")
      : link === "same" || link === "child"
      ? ref.startsWith("onet:") && target.startsWith("esco:")
      : ref.startsWith("onet:") && target === "";
    if (!ok || (link !== "topic" && of.has(ref))) {
      throw new Error(
        `${where}: expected an O*NET ref once with "same" or "child" and an ESCO target, "none", "rare", or "${REFUSED}" and no target, or an ESCO ref with "topic" and an O*NET target, received ${
          JSON.stringify([ref, link, target])
        }. ${rerun(ONET_LINKS.path)}`,
      );
    }
    if (link === "topic") {
      (topics.get(ref) ?? topics.set(ref, []).get(ref)!).push(target);
    } else of.set(ref, { link, target });
  });
  return { of, topics };
}

// Written by data/download.ts (escoOnet).
export const CROSSWALK = "data/esco/onet_crosswalk.tsv.gz";
const CROSSWALK_HEADER = "O*NET Id\tESCO or ISCO URI\tType of Match";
// NOTE: The crosswalk names two occupations that ESCO v1.2 marks obsolete,
// with no successor link. "residential care home worker" maps to "care home
// worker", which holds it as an alt label. "contact tracing agent" has no
// successor, so its rows drop. Alternative: drop both. Then home health aides
// (31-1121.00) lose their care home worker pair.
const ESCO_OCC = "http://data.europa.eu/esco/occupation/";
const RETIRED_OCCUPATIONS: Record<string, string | null> = {
  [`${ESCO_OCC}81309031-dad2-4a7a-bde6-7f6e518f89ff`]:
    `${ESCO_OCC}f4525ed8-54eb-4a3b-90db-55cc01b0d9fd`,
  [`${ESCO_OCC}46d0568d-7415-4643-94aa-89d2470fbe3c`]: null,
};
// ESCO–O*NET occupation crosswalk: ESCO occupation URI → O*NET-SOC codes.
export function readCrosswalk(): Map<string, string[]> {
  const fix = "Re-download it: deno run -A data/download.ts";
  const lines = readText(CROSSWALK).split("\n");
  if (lines.pop() !== "" || lines[0] !== CROSSWALK_HEADER) {
    throw new Error(
      `${CROSSWALK}: expected header "${CROSSWALK_HEADER}" and a final newline, received "${
        lines[0]
      }". ${fix}`,
    );
  }
  const m = new Map<string, string[]>();
  lines.slice(1).forEach((l, k) => {
    const [code, raw, match, extra] = l.split("\t");
    // NOTE: An exactISCO row names an ISCO group, not an occupation, so it
    // drops: each ISCO group holds many occupations. Alternative: map it to
    // every occupation of the group. It adds pairs the crosswalk does not state.
    if (match === "exactISCO") return;
    const uri = Object.hasOwn(RETIRED_OCCUPATIONS, raw)
      ? RETIRED_OCCUPATIONS[raw]
      : raw;
    if (uri === null) return;
    if (
      !/^\d\d-\d{4}\.\d\d$/.test(code) || !uri?.startsWith("http") ||
      !match || extra !== undefined
    ) {
      throw new Error(
        `${CROSSWALK}:${
          k + 2
        }: expected an O*NET-SOC code, a URI, and a match type, received "${l}". ${fix}`,
      );
    }
    (m.get(uri) ?? m.set(uri, []).get(uri)!).push(code);
  });
  if (!m.size) {
    throw new Error(`${CROSSWALK}: expected pairs, received none. ${fix}`);
  }
  return m;
}

// The ref of a Cert Atlas objective: its exam id and its index among the
// exam's objectives, counted across domains in file order.
export const certatlasRef = (exam: string, k: number) =>
  `certatlas:${exam}/${k}`;
// The first HASH_HEX hex digits of the SHA-256 of v as JSON: the hash that a
// judge answer carries of the text its prompt shows.
const HASH_HEX = 8;
const jsonHash = async (v: unknown): Promise<string> =>
  hex(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(JSON.stringify(v)),
      ),
    ),
  ).slice(0, HASH_HEX);
// NOTE: Each answer of CERTATLAS_MAP carries the hash of its objective's exam
// id, title, and sub-objectives, and stage certatlas drops an answer whose
// objective has a new hash: a refreshed exams.json.gz can move an objective to
// a new index. The ref keeps the index. Alternative: the hash in the ref. Then
// each edit of an objective changes a ref of skills.tsv.
export const certatlasHash = (
  exam: string,
  o: { title: string; sub: string[] },
): Promise<string> => jsonHash([exam, o.title, o.sub]);
// NOTE: Each answer of DOWNWARD_MAP carries the hash of DOWNWARD_VERSION and
// of the skill text that its prompt shows: the title, the description, and the
// titles of the O*NET elements. Stage dedupe titles a row by its shortest member, so a merge can
// retitle an ESCO row while its ref stays. The candidates stay out of the
// hash: stage downward drops an answer whose pick left the graded pool.
// Alternative: hash the whole prompt. Then any change among the 267,048
// school standards moves some candidate lists, and their paid prompts ask
// again.
// NOTE: Raise DOWNWARD_VERSION when the prompt or the candidate rules of stage
// downward change, so each paid answer asks again. Version 2: an academic pool
// without CTE standards, an academic bridge, a tier 1 queried with the O*NET
// element, and a prompt that asks for foundations. Alternative: hash the
// prompt text. Then a fix of one word re-asks all 13,939 rows, and a change
// of the candidate rules, outside the text, re-asks none.
const DOWNWARD_VERSION = 2;
export const downwardHash = (
  s: { title: string; description: string; elements: string[] },
): Promise<string> =>
  jsonHash([DOWNWARD_VERSION, s.title, s.description, s.elements]);

// Written by data/download.ts (certAtlas).
export const CERTATLAS = "data/certatlas/exams.json.gz";
export type CertExam = {
  id: string;
  name: string;
  body: string;
  objectives: { ref: string; domain: string; title: string; sub: string[] }[];
};
// Each Cert Atlas exam and its objectives. Throws on the first field that
// does not fit, and names the exam. A domain with no objectives adds none:
// its names are exam sections (Reading, Writing), not skills.
export function readCertAtlas(): CertExam[] {
  const fix = `Re-download it: rm ${CERTATLAS}; deno run -A data/download.ts`;
  const bad = (where: string, expected: string, got: unknown): never => {
    throw new Error(
      `${CERTATLAS} ${where}: expected ${expected}, received ${
        JSON.stringify(got)?.slice(0, 80)
      }. ${fix}`,
    );
  };
  const field = (o: unknown, k: string, where: string): unknown => {
    if (typeof o !== "object" || o === null || Array.isArray(o)) {
      bad(where, "an object", o);
    }
    return (o as Record<string, unknown>)[k];
  };
  const str = (v: unknown, where: string): string =>
    typeof v === "string" && v ? v : bad(where, "a non-empty string", v);
  const list = (v: unknown, where: string): unknown[] =>
    Array.isArray(v) ? v : bad(where, "an array", v);
  let parsed: unknown;
  try {
    parsed = JSON.parse(gunzipText(CERTATLAS, fix));
  } catch (e) {
    if (!(e instanceof SyntaxError)) throw e;
    bad("", "JSON", e.message);
  }
  if (!Array.isArray(parsed) || !parsed.length) {
    bad("", "a non-empty array of exams", parsed);
  }
  const seen = new Set<string>();
  return (parsed as unknown[]).map((e, i) => {
    const w = `exam ${i}`;
    const id = str(field(e, "id", w), `${w} id`);
    // The id goes in a ref, before "/<index>".
    if (!/^[^\s,/]+$/.test(id) || seen.has(id)) {
      bad(`${w} id`, "distinct ids with no space, comma, or slash", id);
    }
    seen.add(id);
    const x = `exam ${id}`;
    let k = 0;
    return {
      id,
      name: str(field(e, "name", x), `${x} name`),
      body: str(field(e, "body", x), `${x} body`),
      objectives: list(field(e, "domains", x), `${x} domains`).flatMap(
        (d, j) => {
          const dw = `${x} domains[${j}]`;
          const domain = str(field(d, "name", dw), `${dw} name`);
          return list(field(d, "objectives", dw), `${dw} objectives`).map(
            (o, m) => {
              const ow = `${dw} objectives[${m}]`;
              return {
                ref: certatlasRef(id, k++),
                domain,
                title: str(field(o, "title", ow), `${ow} title`),
                sub: list(field(o, "sub", ow), `${ow} sub`).map((t, n) =>
                  str(t, `${ow} sub[${n}]`)
                ),
              };
            },
          );
        },
      ),
    };
  });
}

// A picking judge's answer (stages certatlas and downward): the hash of the
// text its prompt showed, then the target refs of 1 to PICKS candidates, best
// first; "none"; or REFUSED.
export const PICKS = 3;
export type PickAnswer =
  & { hash: string }
  & (
    | { label: "tag"; targets: string[] }
    | { label: "none" | typeof REFUSED }
  );
const pickAnswerCell = (
  hashOf: string,
  hashFn: string,
  targets: string,
  fits: (t: string) => boolean,
): Cell<PickAnswer> => ({
  as:
    `${hashOf} ${HASH_HEX}-digit hex hash (${hashFn}), a space, and "none", "${REFUSED}", or "tag" and 1 to ${PICKS} distinct ${targets}, each after a space`,
  parse: (v: string): PickAnswer | undefined => {
    const [hash, label, ...targets] = v.split(" ");
    if (!new RegExp(`^[0-9a-f]{${HASH_HEX}}$`).test(hash)) return undefined;
    if ((label === "none" || label === REFUSED) && !targets.length) {
      return { hash, label };
    }
    return label === "tag" && targets.length >= 1 &&
        targets.length <= PICKS &&
        new Set(targets).size === targets.length &&
        targets.every((t) => REF.parse(t) !== undefined && fits(t))
      ? { hash, label, targets }
      : undefined;
  },
});
const prefixedRef = (prefix: string): Cell<string> => ({
  as: `a ${prefix}: ref`,
  parse: (s) => s.startsWith(`${prefix}:`) ? REF.parse(s) : undefined,
});

// Claude's answer for each Cert Atlas objective (stage certatlas): the rows
// it tests. A target is an ESCO skill, or an O*NET or Lightcast item that
// stage onet or lightcast put under the spine ("child").
const certTarget = (t: string) => /^(esco|onet|lightcast):/.test(t);
export const CERTATLAS_MAP = table({
  path: `${BUILD}/3g_certatlas_map.tsv.gz`,
  key: "ref",
  headerless: true,
  columns: {
    ref: prefixedRef("certatlas"),
    answer: pickAnswerCell(
      "the objective's",
      "certatlasHash",
      "ESCO, O*NET, or Lightcast refs",
      certTarget,
    ),
  },
});
// What stage certatlas decided for stage dedupe. A row with targets: dedupe
// adds the ref to the row that holds each target. A Cert Atlas objective, or
// a Lightcast certification whose name matches one exam (its targets: those
// of the exam's objectives). A row with a reason: a Cert Atlas objective that
// tags nothing, which dedupe rejects (DEDUPE_REJECTED).
export const CERTATLAS_REASONS = [
  "certatlas-none",
  "claude-refused",
  "no-latin-letter",
];
export const CERTATLAS_LINKS = table({
  path: `${BUILD}/3h_certatlas_links.tsv`,
  key: "ref",
  columns: {
    ref: {
      as: "a certatlas: or lightcast: ref",
      parse: (s: string) =>
        /^(certatlas|lightcast):/.test(s) ? REF.parse(s) : undefined,
    },
    targets: refList,
    reason: {
      as: `empty, or one of ${CERTATLAS_REASONS.join(", ")}`,
      parse: (s: string) =>
        s === "" || CERTATLAS_REASONS.includes(s) ? s : undefined,
    },
  },
});
// The links of CERTATLAS_LINKS; throws on a row with both targets and a
// reason or neither, a target outside the spine, or a Lightcast ref with a
// reason.
export function readCertAtlasLinks(): {
  tags: Map<string, string[]>;
  rejected: Map<string, string>;
} {
  const tags = new Map<string, string[]>();
  const rejected = new Map<string, string>();
  readTable(CERTATLAS_LINKS).forEach(({ ref, targets, reason }, k) => {
    const ok = targets.length
      ? reason === "" && targets.every(certTarget)
      : reason !== "" && ref.startsWith("certatlas:");
    if (!ok) {
      throw new Error(
        `${CERTATLAS_LINKS.path}:${
          k + 2
        }: expected ESCO, O*NET, or Lightcast targets and no reason, or a certatlas: ref with a reason and no targets, received ${
          JSON.stringify([ref, targets.join(","), reason])
        }. ${rerun(CERTATLAS_LINKS.path)}`,
      );
    }
    if (targets.length) tags.set(ref, targets);
    else rejected.set(ref, reason);
  });
  return { tags, rejected };
}
// A school standard row: a grade:* tag from K to 12, and no ESCO concept.
// Stage downward links occupational skills to such rows.
export const schoolRow = (s: { tags: string; refs: string[] }): boolean =>
  !s.refs.some((r) => r.startsWith("esco:")) &&
  tagGrades(s.tags).some((g) => g >= 1 && g <= 13);
// Claude's answer for each ESCO skill and knowledge row (stage downward),
// keyed by its ESCO ref: the school standards a learner needs before the
// skill. A target is the first ref of a school row (schoolRow).
export const DOWNWARD_MAP = table({
  path: `${BUILD}/3i_downward_map.tsv.gz`,
  key: "ref",
  headerless: true,
  columns: {
    ref: prefixedRef("esco"),
    answer: pickAnswerCell(
      "the skill text's",
      "downwardHash",
      "refs of school standards",
      (t) => !t.startsWith("esco:"),
    ),
  },
});
export const DOWNWARD_REASONS = ["downward-none", "claude-refused"];
// What stage downward decided, one row per ESCO skill and knowledge row: the
// ids of its prerequisite standards, best first, or the reason it has none.
// `subject` says whether a pick sits in an academic subject that the row's
// O*NET elements bridge to: "in", "out", or empty when the row has no pick or
// no academic bridge. Stage status grades it.
export const DOWNWARD_LINKS = table({
  path: `${BUILD}/3j_downward_links.tsv`,
  key: "id",
  columns: {
    id: SLUG,
    standards: slugList,
    reason: {
      as: `empty, or one of ${DOWNWARD_REASONS.join(", ")}`,
      parse: (s: string) =>
        s === "" || DOWNWARD_REASONS.includes(s) ? s : undefined,
    },
    subject: {
      as: "in, out, or empty",
      parse: (s: string) => ["in", "out", ""].includes(s) ? s : undefined,
    },
  },
});
// The prerequisite standards of each row of `rows` that has any: its own
// links, else those of its nearest ancestor through `parent` that has a row
// in DOWNWARD_LINKS. So an O*NET or Lightcast row under an ESCO skill takes
// the skill's links. Throws on a links row that does not fit, or on an id
// outside `rows`.
export function readDownwardLinks(
  rows: { id: string; parent: string }[],
): Map<string, string[]> {
  const parentOf = new Map(rows.map((r) => [r.id, r.parent]));
  const own = new Map<string, string[]>();
  readTable(DOWNWARD_LINKS).forEach(({ id, standards, reason, subject }, k) => {
    const ok = standards.length
      ? reason === "" && standards.every((s) => parentOf.has(s))
      : reason !== "" && subject === "";
    if (!ok || !parentOf.has(id)) {
      throw new Error(
        `${DOWNWARD_LINKS.path}:${
          k + 2
        }: expected a row id with standards and no reason, or with a reason, no standards, and no subject, each id a row of ${TAGGED}, received ${
          JSON.stringify([id, standards.join(","), reason, subject])
        }. ${rerun(DOWNWARD_LINKS.path)}`,
      );
    }
    own.set(id, standards);
  });
  const out = new Map<string, string[]>();
  for (const { id } of rows) {
    let at = id;
    for (let n = 0; !own.has(at); n++) {
      at = parentOf.get(at) ?? "";
      if (!at) break;
      if (n > 100) {
        throw new Error(
          `${TAGGED}: expected a parent chain under 100 rows from ${id}, received a longer one. A cycle: ${
            rerun(TAGGED)
          }`,
        );
      }
    }
    const got = own.get(at);
    if (got?.length) out.set(id, got);
  }
  return out;
}
export const SKILLS_OUT = table({
  path: "skills.tsv",
  key: "id",
  columns: SKILLS_COLUMNS,
});

export type Tagged = Row<typeof TAGGED_COLUMNS>;

// Typed rows of a build table. Throws on the first row its writer would reject.
export function readTable<C extends Columns>(s: Schema<C>): Row<C>[] {
  return parseTable(s, readText(need(s.path)));
}

export function parseTable<C extends Columns>(
  s: Schema<C>,
  body: string,
): Row<C>[] {
  const fix = rerun(s.path);
  const fail = (line: number | null, msg: string): never => {
    throw new Error(`${s.path}${line ? `:${line}` : ""}: ${msg}. ${fix}`);
  };
  const names = Object.keys(s.columns);
  if (body && !body.endsWith("\n")) {
    fail(
      body.split("\n").length,
      `expected a newline after the last row, received "${
        body.slice(body.lastIndexOf("\n") + 1).slice(0, 80)
      }"`,
    );
  }
  const lines = body ? body.slice(0, -1).split("\n") : [];
  const first = s.headerless ? 1 : 2;
  if (!s.headerless && lines[0] !== names.join("\t")) {
    fail(
      1,
      `expected header ${JSON.stringify(names.join("\t"))}, received ${
        lines.length ? JSON.stringify(lines[0].slice(0, 200)) : "an empty file"
      }`,
    );
  }
  const data = lines.slice(first - 1);
  if (!data.length && !s.empty) {
    fail(
      null,
      `expected at least one row${
        s.headerless ? "" : " after the header"
      }, received none`,
    );
  }
  const seen = new Set<string>();
  return data.map((l, i) => {
    const line = first + i;
    const cells = l.split("\t");
    if (cells.length !== names.length) {
      fail(
        line,
        `expected ${names.length} tab-separated fields, received ${cells.length}`,
      );
    }
    const row: Record<string, unknown> = {};
    names.forEach((n, j) => {
      const v = s.columns[n].parse(cells[j]);
      if (v === undefined) {
        fail(
          line,
          `expected ${n} as ${s.columns[n].as}, received ${
            JSON.stringify(cells[j].slice(0, 80))
          }`,
        );
      }
      row[n] = v;
    });
    if (s.key) {
      const k = cells[names.indexOf(s.key)];
      if (seen.has(k)) {
        fail(line, `expected unique ${s.key}, received a second "${k}"`);
      }
      seen.add(k);
    }
    return row as Row<C>;
  });
}

// deno-lint-ignore no-explicit-any -- Schema<C> is invariant in C
type Write = [Schema<any>, string[][]] | [string, Uint8Array];

// Checks every table with readTable's checks, then renames them in order,
// so put the table that others depend on last.
export function writeTables(writes: Write[]) {
  const out = writes.map(([target, data]): [string, string | Uint8Array] => {
    if (typeof target === "string") return [target, data as Uint8Array];
    const names = Object.keys(target.columns);
    const lines = (data as string[][]).map((r) => r.join("\t"));
    const body = [...(target.headerless ? [] : [names.join("\t")]), ...lines]
      .map((l) => l + "\n").join("");
    parseTable(target, body);
    return [target.path, body];
  });
  for (const [path, data] of out) writeAtomic(path, data);
}

export const writeTable = <C extends Columns>(s: Schema<C>, rows: string[][]) =>
  writeTables([[s, rows]]);

// NOTE: A same-band prereq may sit up to RAW_DELTA above its dependent in raw
// score. 0.5 is about the median raw excess (0.48) of the 595 same-band seed
// pairs, held-out pairs out, whose prereq scores higher: the raw score is that
// noisy inside a band. In the 9 Dec sample build it lifts held-out paths 116 →
// 128 of 749 and gold positives 22 → 25 of 82, with backwards (19) and gold
// negatives (0) unchanged. Alternative: 1.0 (near the 75th percentile, 0.94).
// It adds 1 held-out path and 1 backwards pair. Alternative: the old margin,
// −0.05. It drops 106,029 edges, not 57,076, and loses the 12 held-out paths.
export const RAW_DELTA = 0.5;

// NOTE: A prereq is easier than its skill when it sits in a lower band, or in
// the same band at most RAW_DELTA above it in raw score: the rule of postproc
// filters 0 and 0a, so stage prereq offers no candidate that postproc drops.
// Without the cosine slots it lifts held-out pool reach from 62 to 90 of 749.
// Alternative: a lower raw or a lower band, as before. It offered a candidate
// of a higher band, which postproc drops, and barred a same-band prereq a
// little above its skill: Khan `add-polynomials-intro` (raw 9.93) from
// `add-subtract-complex-numbers` (9.76). Alternative: raw only. Raw (kNN, no
// seeds) squeezes college topics into 9-10, so it barred linear-algebra (raw
// 9.89, band 8) from logistic-regression (raw 8.92, band 15), and expert
// recall fell from 11 to 7 of 258.
export const easier = (
  p: { band: number; raw: number } | undefined,
  s: { band: number; raw: number } | undefined,
): boolean =>
  !!p && !!s &&
  (p.band < s.band || (p.band === s.band && p.raw <= s.raw + RAW_DELTA));

export function readDifficulty(): Map<
  string,
  { band: number; raw: number; anchored: boolean }
> {
  return new Map(
    readTable(DIFFICULTY).map((r) => [r.id, {
      band: r.difficulty,
      raw: r.difficulty_raw,
      anchored: r.anchored,
    }]),
  );
}

// Which prereq pairs of each source no stage but status reads: "all", one in
// five by a hash of the pair ("fifth"), or "none". LectureBank and Junyi never
// reach stage seed-edges; stage status reads their files directly.
// NOTE: Hold out the four sources nothing else needs, whole, and one fifth of
// the sources that seed the bands. Alternative: one fifth of every source. A
// held-out pair then shares a source, and its labelling habits, with the seeds
// the build fit. OpenSALT grade order, foundations, and DigComp hold nothing
// out: their pairs follow from tags and grades, so they test no prereq.
const HOLDOUT: Record<string, "all" | "fifth" | "none"> = {
  lecturebank: "all",
  junyi: "all",
  alcpl_data_mining: "all",
  alcpl_geometry: "all",
  alcpl_physics: "all",
  alcpl_precalculus: "all",
  metacademy: "all",
  khan: "fifth",
  learningcommons: "fifth",
  oak_thread: "fifth",
  courses: "fifth",
  opensalt_grade: "none",
  foundation: "none",
  digcomp: "none",
};

// `raw` is the pair as its source spells it, so the fifth stays stable when a
// label resolves to another skill.
export function heldOut(source: string, raw: string): boolean {
  if (!Object.hasOwn(HOLDOUT, source)) {
    throw new Error(
      `heldOut: expected a source in HOLDOUT (lib.ts), received "${source}" for pair ${raw}. Add the source to HOLDOUT with "all", "fifth", or "none".`,
    );
  }
  const rule = HOLDOUT[source];
  return rule === "all" ||
    (rule === "fifth" && h32(`${source}|${raw}`) % 5 === 0);
}

// Expert seed edges outside the holdout, with dedupe aliases applied.
export function readSeeds(): { pre: string; dep: string; source: string }[] {
  const alias = loadAliasesCollapsed();
  return readTable(SEEDS).filter((r) => !r.holdout).map((r) => ({
    pre: alias.get(r.src_id) ?? r.src_id,
    dep: alias.get(r.dst_id) ?? r.dst_id,
    source: r.source,
  }));
}

// A stage-trees file: slug → ancestor slugs, nearest first.
export function readTree(path: string): Map<string, string[]> {
  const m = new Map<string, string[]>();
  Deno.readTextFileSync(need(path)).split("\n").forEach((line, i) => {
    if (!line) return;
    const [slug, anc, extra] = line.split("\t");
    if (!slug || !anc || extra !== undefined) {
      throw new Error(
        `${path}:${i + 1}: expected "slug<TAB>a1,a2", received "${
          line.slice(0, 80)
        }". ${rerun(path)}`,
      );
    }
    m.set(slug, anc.split(","));
  });
  return m;
}

// ---------- Learning Commons ----------

type LearningCommons = {
  // One attribution statement per framework (a state and a subject).
  frameworks: string[];
  components: {
    id: string;
    text: string;
    grades: string[];
    // The index of its attribution in `frameworks`.
    framework: number;
  }[];
  items: {
    id: string;
    text: string;
    code: string;
    type: string;
    grades: string[];
    // The index of its framework in `frameworks`.
    framework: number;
  }[];
  edges: {
    rel: "buildsTowards" | "hasStandardAlignment";
    from: string;
    to: string;
  }[];
};

export function gunzipText(path: string, fix: string): string {
  try {
    return new TextDecoder().decode(gunzipSync(Deno.readFileSync(path)));
  } catch (e) {
    throw new Error(
      `${path}: expected a gzip file, received ${(e as Error).message}. ${fix}`,
    );
  }
}

export const LC_EXTRACT = "data/learningcommons/graph.jsonl.gz";

// The extract is the output of data/download.ts, one JSON object per line.
export function readLearningCommons(): LearningCommons {
  const fix = `Re-download it: rm ${LC_EXTRACT}; deno run -A data/download.ts`;
  const lc: LearningCommons = {
    frameworks: [],
    components: [],
    items: [],
    edges: [],
  };
  const ids = new Set<string>();
  let sawAttributions = false;
  const lines = gunzipText(LC_EXTRACT, fix).split("\n");
  if (lines.pop() !== "") {
    throw new Error(
      `${LC_EXTRACT}: expected a newline after the last row. ${fix}`,
    );
  }
  lines.forEach((line, i) => {
    const where = `${LC_EXTRACT}:${i + 1}`;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch { /* the check below reports it */ }
    if (
      typeof parsed !== "object" || parsed === null || Array.isArray(parsed)
    ) {
      throw new Error(
        `${where}: expected a JSON object, received ${
          line.slice(0, 80)
        }. ${fix}`,
      );
    }
    const o = parsed as Record<string, unknown>;
    const str = (k: string, nonEmpty = true): string => {
      const v = o[k];
      if (typeof v !== "string" || (nonEmpty && !v)) {
        throw new Error(
          `${where}: expected ${k} as ${
            nonEmpty ? "non-empty " : ""
          }text, received ${JSON.stringify(v)}. ${fix}`,
        );
      }
      return v;
    };
    const grades = (): string[] => {
      const v = o.grades;
      if (!Array.isArray(v) || !v.every((g) => typeof g === "string" && g)) {
        throw new Error(
          `${where}: expected grades as an array of text, received ${
            JSON.stringify(v)
          }. ${fix}`,
        );
      }
      return v;
    };
    const k = o.k;
    if (k === "attributions") {
      const v = o.statements;
      if (!Array.isArray(v) || !v.every((x) => typeof x === "string" && x)) {
        throw new Error(
          `${where}: expected statements as an array of text, received ${
            JSON.stringify(v)
          }. ${fix}`,
        );
      }
      if (sawAttributions || ids.size) {
        throw new Error(
          `${where}: expected one attributions row before every item, received a second one or one after an item. ${fix}`,
        );
      }
      lc.frameworks = v;
      sawAttributions = true;
    } else if (k === "component" || k === "item") {
      const id = str("id");
      if (ids.has(id)) {
        throw new Error(
          `${where}: expected a unique id, received a second "${id}". ${fix}`,
        );
      }
      ids.add(id);
      const f = o.attribution;
      if (
        typeof f !== "number" || !Number.isInteger(f) || f < 0 ||
        f >= lc.frameworks.length
      ) {
        throw new Error(
          `${where}: expected attribution as the index of one of the ${lc.frameworks.length} statements of the attributions row, received ${
            JSON.stringify(f)
          }. ${fix}`,
        );
      }
      if (k === "component") {
        lc.components.push({
          id,
          text: str("text"),
          grades: grades(),
          framework: f,
        });
      } else {
        lc.items.push({
          id,
          text: str("text"),
          code: str("code", false),
          type: str("type", false),
          grades: grades(),
          framework: f,
        });
      }
    } else if (k === "edge") {
      const rel = str("rel");
      if (rel !== "buildsTowards" && rel !== "hasStandardAlignment") {
        throw new Error(
          `${where}: expected rel as buildsTowards or hasStandardAlignment, received "${rel}". ${fix}`,
        );
      }
      lc.edges.push({ rel, from: str("from"), to: str("to") });
    } else {
      throw new Error(
        `${where}: expected k as attributions, component, item, or edge, received ${
          JSON.stringify(k)
        }. ${fix}`,
      );
    }
  });
  if (!sawAttributions) {
    throw new Error(
      `${LC_EXTRACT}: expected an attributions row, received none. ${fix}`,
    );
  }
  for (const e of lc.edges) {
    if (!ids.has(e.from) || !ids.has(e.to)) {
      throw new Error(
        `${LC_EXTRACT}: expected both ends of ${e.rel} ${e.from} -> ${e.to} among the items, received a missing one. ${fix}`,
      );
    }
  }
  // buildsTowards feeds seed edges (lcSeedEdges), so its order must hold.
  const item = new Map(lc.items.map((it) => [it.id, it]));
  const low = (id: string) => {
    const gs = (item.get(id)?.grades ?? []).map((g) =>
      g === "PK" ? -1 : g === "K" ? 0 : /^\d+$/.test(g) ? Number(g) : NaN
    ).filter((g) => !Number.isNaN(g));
    return gs.length ? Math.min(...gs) : undefined;
  };
  const builds = lc.edges.filter((e) => e.rel === "buildsTowards");
  const keys = new Set(builds.map((e) => `${e.from}\t${e.to}`));
  const seen = new Set<string>();
  const next = new Map<string, string[]>();
  const bad: string[] = [];
  builds.forEach((e) => {
    const a = item.get(e.from), b = item.get(e.to);
    const la = low(e.from), lb = low(e.to);
    const key = `${e.from}\t${e.to}`;
    const why = e.from === e.to
      ? "a self-loop"
      : seen.has(key)
      ? "a duplicate"
      : keys.has(`${e.to}\t${e.from}`)
      ? "a two-way pair"
      : !a || !b
      ? "an end that is no item"
      : a.framework !== b.framework
      ? "two frameworks"
      : la !== undefined && lb !== undefined && la > lb
      ? `a prereq at grade ${la} above its dependent at ${lb}`
      : "";
    if (why) bad.push(`${a?.code ?? e.from} -> ${b?.code ?? e.to}: ${why}`);
    seen.add(key);
    next.set(e.from, [...next.get(e.from) ?? [], e.to]);
  });
  for (const c of stronglyConnected(next)) {
    bad.push(`a cycle through ${c.map((id) => item.get(id)?.code ?? id)}`);
  }
  if (bad.length) {
    throw new Error(
      `${LC_EXTRACT}: expected buildsTowards edges with no self-loop, duplicate, two-way pair, cycle, cross-framework edge, or prereq whose lowest grade exceeds its dependent's, received ${bad.length}, first ${
        bad.slice(0, 5).join("; ")
      }. The Learning Commons export changed; ${fix}. If the fresh export still fails, drop such edges in readLearningCommons with a NOTE.`,
    );
  }
  return lc;
}

// A Learning Commons node as the framework check sees it: its framework, its
// code, and its statement.
export type LcNode = { framework: number; code: string; statement: string };
// The statement is the first sentence, lowercase, without articles or
// parentheses: "Compose simple shapes to form larger shapes. *For example, …"
// and "Compose simple shapes to form larger shapes." are one statement.
export const lcNode = (
  it: { framework: number; code: string; text: string },
): LcNode => ({
  framework: it.framework,
  code: it.code,
  statement: it.text.split(/\.\s|\*|\n/)[0].toLowerCase()
    .replace(/\([^)]*\)/g, " ").split(/[^a-z0-9]+/)
    .filter((w) => w && w !== "a" && w !== "an" && w !== "the").join(" "),
});
// NOTE: Two nodes of one framework with two codes and two statements are two
// standards ("3.OA.A.1" products, "3.OA.A.2" quotients), so no row holds both.
// A framework that gives one statement two codes ("G.GPE.2", "G.GPE.H.2")
// states one standard twice. Alternative: two codes alone clash. Then the
// eight Mathematical Practices, which a framework repeats under a code per
// grade, split into one row per grade.
export const lcClashes = (a: LcNode[], b: LcNode[]): boolean => {
  const byFramework = new Map<number, LcNode[]>();
  for (const n of a) {
    if (!n.code) continue;
    (byFramework.get(n.framework) ??
      byFramework.set(n.framework, []).get(n.framework)!).push(n);
  }
  return b.some((m) =>
    m.code !== "" &&
    (byFramework.get(m.framework) ?? []).some((n) =>
      n.code !== m.code && n.statement !== m.statement
    )
  );
};

// ---------- shared by two stage files ----------

export const TOPIC_REFS = `${BUILD}/1l_topic_refs.tsv`;

// A title with each word's plural and -ing/-ed ending folded off: "Hidden
// Markov Models" and "Hidden Markov Model" share a key, as do "ordering
// fractions" and "Order fractions".
function foldKey(title: string): string {
  return title.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean).map((w) =>
    w.length > 4 && w.endsWith("ies")
      ? w.slice(0, -3) + "y"
      : w.length > 5 && w.endsWith("ing")
      ? w.slice(0, -3)
      : w.length > 4 && w.endsWith("ed")
      ? w.slice(0, -2)
      : w.length > 3 && w.endsWith("s") && !w.endsWith("ss")
      ? w.slice(0, -1)
      : w
  ).join(" ");
}

// Lookups from a skill title or slug to its id, for resolveConcept. foldToId
// holds null for a key that two skills share, so a fold never guesses.
// REVIEW: Fold plurals and -ing/-ed only. On the expert labels they add 80
// LectureBank and 9 Junyi pairs, all 29 checked right. Alternative: also strip
// a title's leading verb ("Solve radical equations") and its parenthetical
// (+64 LB, +33 Junyi pairs), but 2 of 23 checked were wrong, and stage
// seed-edges shares this resolver, so a wrong match plants a wrong seed edge.
// NOTE: A label that names both a learnable row and a hierarchy row (an ESCO
// skill group, an O*NET element) resolves to the learnable row. A seed pair
// names a learnable topic, not a taxonomy node. Alternative: map to the
// hierarchy row. That puts prereq edges on hierarchy rows.
// NOTE: Each id that stage dedupe merged away (`aliases`, collapsed) still
// resolves, by its slug and its fold, to the row that holds it: a Lightcast
// or O*NET item that merges into an ESCO row loses its title. Alternative:
// match only the titles of the rows. "Financial Accounting" then names no row.
export function skillIndex(
  skills: { id: string; title: string; tags: string }[],
  aliases: Map<string, string>,
): {
  idSet: Set<string>;
  titleToId: Map<string, string>;
  slugToId: Map<string, string>;
  foldToId: Map<string, string | null>;
} {
  const idSet = new Set<string>();
  const hierarchy = new Set<string>();
  const titleToId = new Map<string, string>();
  const slugToId = new Map<string, string>();
  const foldIds = new Map<string, Set<string>>();
  const addFold = (k: string, id: string) => {
    if (k) foldIds.set(k, (foldIds.get(k) ?? new Set()).add(id));
  };
  for (const { id, title, tags } of skills) {
    idSet.add(id);
    if (tags.split(",").includes(ESCO_GROUP) || onetElement(tags)) {
      hierarchy.add(id);
    }
    const t = title.toLowerCase().trim();
    const had = titleToId.get(t);
    if (t && (had === undefined || hierarchy.has(had) && !hierarchy.has(id))) {
      titleToId.set(t, id);
    }
    slugToId.set(id, id);
    const altSlug = slugify(title);
    if (altSlug && !slugToId.has(altSlug)) slugToId.set(altSlug, id);
    addFold(foldKey(title), id);
  }
  for (const [dropped, id] of aliases) {
    // A caller that passes a subset (stage snap, skills.tsv) leaves rows out.
    if (!idSet.has(id)) continue;
    // NOTE: A merged id whose slug is also the title slug of a row resolves to
    // that row: the rows' slugs fill slugToId first. Alternative: the alias
    // first. Then a label that names a row by its exact title resolves to
    // another row, the one that merged an item of that slug.
    if (!slugToId.has(dropped)) slugToId.set(dropped, id);
    addFold(foldKey(dropped), id);
  }
  const foldToId = new Map<string, string | null>();
  for (const [k, ids] of foldIds) {
    const learnable = [...ids].filter((id) => !hierarchy.has(id));
    const pick = ids.size === 1 ? [...ids] : learnable;
    foldToId.set(k, pick.length === 1 ? pick[0] : null);
  }
  return { idSet, titleToId, slugToId, foldToId };
}

export function resolveConcept(
  raw: string,
  idx: ReturnType<typeof skillIndex>,
): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/_/g, " ").replace(/\([^)]*\)/g, " ").replace(
    /\s+/g,
    " ",
  ).trim();
  if (!cleaned) return null;
  const lc = cleaned.toLowerCase();
  if (idx.titleToId.has(lc)) return idx.titleToId.get(lc)!;
  const slug = slugify(cleaned);
  if (idx.idSet.has(slug)) return slug;
  if (idx.slugToId.has(slug)) return idx.slugToId.get(slug)!;
  const rawSlug = slugify(raw.replace(/_/g, " "));
  if (idx.idSet.has(rawSlug)) return rawSlug;
  if (idx.slugToId.has(rawSlug)) return idx.slugToId.get(rawSlug)!;
  return idx.foldToId.get(foldKey(cleaned)) ?? null;
}

// Every grade:* tag of a skill, as difficulty values. "grade:09.10" names two.
export function tagGrades(tags: string): number[] {
  const out: number[] = [];
  for (const m of tags.matchAll(/grade:([^,]+)/g)) {
    for (const part of m[1].split(".")) {
      const d = gradeToDifficulty(part);
      if (d !== null) out.push(d);
    }
  }
  return out;
}

function gradeToDifficulty(token: string): number | null {
  const t = token.toUpperCase().trim();
  if (t === "PK" || t === "PR" || t === "PRE-K" || t === "EC") return 0;
  if (t === "KG" || t === "K") return 1;
  const m = t.match(/^0?(\d{1,2})$/);
  if (m) {
    const n = Number(m[1]);
    if (n >= 1 && n <= 12) return n + 1;
  }
  if (t === "IT" || t === "CTE") return 14;
  if (/AP|COLLEGE|UG|UNDERGRAD/.test(t)) return 15;
  return null;
}

// REVIEW: An inverted-file index bounds the cosine top of a pool over
// IVF_EXACT_MAX skills, and of the full scan: a query scans the members of its
// IVF_PROBE nearest lists. On 938 of 93,795 skills it cut the cosine top from
// 9.4 s to 1.3 s; mean pool Jaccard vs exact 0.966, 826 pools identical. The
// index builds in 55 s. Alternative: HNSW (hnswlib-node), a native npm addon
// and a new dependency; or exact scans, which grow with skills squared.
export const IVF_EXACT_MAX = 4000;
const IVF_PROBE = 24;
const IVF_ITERATIONS = 8;
// Spherical k-means: √n lists, centroids from a stride sample, then trained
// on at most 50 vectors per list.
// An inverted file: √n centroids, and the rows nearest each one.
export type Ivf = { cent: Float32Array; lists: number[][] };
export function ivfIndex(vecs: Float32Array, n: number): Ivf {
  const C = Math.max(1, Math.round(Math.sqrt(n)));
  const cent = new Float32Array(C * EMBED_DIM);
  for (let c = 0; c < C; c++) {
    const off = Math.floor(c * n / C) * EMBED_DIM;
    cent.set(vecs.subarray(off, off + EMBED_DIM), c * EMBED_DIM);
  }
  const nearest = (i: number) => {
    let best = 0, bestSc = -Infinity;
    for (let c = 0; c < C; c++) {
      const sc = dot(vecs, i * EMBED_DIM, cent, c * EMBED_DIM);
      if (sc > bestSc) [best, bestSc] = [c, sc];
    }
    return best;
  };
  const step = Math.max(1, Math.floor(n / (50 * C)));
  for (let it = 0; it < IVF_ITERATIONS; it++) {
    const sum = new Float64Array(C * EMBED_DIM);
    for (let i = 0; i < n; i += step) {
      const c = nearest(i), off = i * EMBED_DIM, cOff = c * EMBED_DIM;
      for (let d = 0; d < EMBED_DIM; d++) sum[cOff + d] += vecs[off + d];
    }
    for (let c = 0; c < C; c++) {
      const cOff = c * EMBED_DIM;
      let norm = 0;
      for (let d = 0; d < EMBED_DIM; d++) norm += sum[cOff + d] ** 2;
      // An empty list keeps its centroid.
      if (norm === 0) continue;
      norm = Math.sqrt(norm);
      for (let d = 0; d < EMBED_DIM; d++) cent[cOff + d] = sum[cOff + d] / norm;
    }
  }
  const lists: number[][] = Array.from({ length: C }, () => []);
  for (let i = 0; i < n; i++) lists[nearest(i)].push(i);
  return { cent, lists };
}

// The k best rows by cosine to q among those that pass ok, from the members of
// q's nearest IVF_PROBE lists, or more lists until k pass. Best first.
export function ivfTop(
  ivf: Ivf,
  vecs: Float32Array,
  q: Float32Array,
  k: number,
  ok: (j: number) => boolean,
): { idx: number; score: number }[] {
  const cs = new Float32Array(ivf.lists.length);
  for (let c = 0; c < cs.length; c++) {
    cs[c] = dot(q, 0, ivf.cent, c * EMBED_DIM);
  }
  const order = [...cs.keys()].sort((a, b) => cs[b] - cs[a]);
  // Ascending, so top[0] is the worst kept row.
  const top: { idx: number; score: number }[] = [];
  for (let r = 0; r < order.length && (r < IVF_PROBE || top.length < k); r++) {
    for (const j of ivf.lists[order[r]]) {
      if (!ok(j)) continue;
      const sc = dot(q, 0, vecs, j * EMBED_DIM);
      if (top.length < k) {
        top.push({ idx: j, score: sc });
        if (top.length === k) top.sort((a, b) => a.score - b.score);
      } else if (sc > top[0].score) {
        top[0] = { idx: j, score: sc };
        top.sort((a, b) => a.score - b.score);
      }
    }
  }
  return top.sort((a, b) => b.score - a.score);
}

// One worker's share of the nearest-skill scan: labels w, w + of, w + 2·of, …
// It writes each label's nearest row of mat above floor into nearest, else -1.
// The arrays sit on SharedArrayBuffers, so no worker copies them.
export type NearestShare = {
  job: "nearest";
  mat: Float32Array;
  labels: Float32Array;
  floor: number;
  nearest: Int32Array;
  w: number;
  of: number;
};

export function nearestShare(
  { mat, labels, floor, nearest, w, of }: NearestShare,
): null {
  const n = mat.length / EMBED_DIM;
  // Skills outside, labels inside: each skill row leaves memory once for all
  // of this worker's labels, not once per label.
  const mine: number[] = [];
  for (let li = w; li < labels.length / EMBED_DIM; li += of) mine.push(li);
  const best = new Int32Array(mine.length).fill(-1);
  const bestScore = new Float64Array(mine.length).fill(floor);
  for (let si = 0; si < n; si++) {
    for (let k = 0; k < mine.length; k++) {
      const sc = dot(labels, mine[k] * EMBED_DIM, mat, si * EMBED_DIM);
      if (sc > bestScore[k]) {
        best[k] = si;
        bestScore[k] = sc;
      }
    }
  }
  mine.forEach((li, k) => nearest[li] = best[k]);
  return null;
}

// Runs each job in its own worker.ts, in parallel, and returns the replies in
// job order.
export function inWorkers<M, R>(
  jobs: M[],
  stage: string,
  what: string,
): Promise<R[]> {
  return Promise.all(jobs.map((job, w) =>
    new Promise<R>((resolve, reject) => {
      const worker = new Worker(new URL("./worker.ts", import.meta.url), {
        type: "module",
      });
      const fail = (why: string) => {
        worker.terminate();
        reject(
          new Error(
            `[${stage}] worker ${w} of ${jobs.length}: expected ${what}, received ${why}. Rerun: deno run -A pipeline.ts ${stage}`,
          ),
        );
      };
      worker.onmessage = (e) => {
        worker.terminate();
        resolve(e.data);
      };
      worker.onerror = (e) => {
        e.preventDefault();
        fail(`an error: ${e.message}`);
      };
      worker.onmessageerror = () => fail("a message it could not read");
      worker.postMessage(job);
    })
  ));
}

// Labels with no exact skill, matched by embedding. A match needs a nearest
// skill above cosine 0.90 that shares a token. `dropped` maps a label to its reason.
export async function embeddingFallback(
  labels: string[],
  skills: { id: string; title: string }[],
  stage: string,
): Promise<{ matched: Map<string, string>; dropped: Map<string, string> }> {
  // REVIEW: Gate 0.90, the lowest that stays right 9 times in 10. A gpt-oss
  // judge, then a hand check of its "no"s, put 141 matches at >= 0.90 at about
  // 96% and 67 labels at 0.85-0.90 at about 85%. The errors are siblings:
  // like vs unlike denominators, fractions to decimals vs decimals to
  // fractions. Alternative: 0.85. It adds about 1 wrong seed per 7.
  const FALLBACK = 0.90;
  const sigTokens = (s: string): Set<string> => {
    const out = new Set<string>();
    for (
      const t of s.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
        .filter(Boolean)
    ) {
      if (t.length >= 3 && !STOPWORDS.has(t)) out.add(t);
    }
    return out;
  };
  const idSet = new Set(skills.map((s) => s.id));
  const titleById = new Map(skills.map((s) => [s.id, s.title]));
  const matched = new Map<string, string>();
  const dropped = new Map<string, string>();
  const { ids: embIds, emb, idToEmbIdx } = loadRawEmbeddings();
  const matIds = embIds.filter((id) => idSet.has(id));
  console.error(`[${stage}] active vectors: ${matIds.length}/${embIds.length}`);
  const vecs = (await embedBatch(labels, stage)).map((v, i) =>
    normalize(v, `label "${labels[i]}"`)
  );
  // NOTE: A label matches only when its nearest skill shares a token, so a
  // label with no token-sharing skill above FALLBACK drops without the full
  // scan; only the rest go to it. The matches stay those of a full scan of
  // every label. Stage status: 505 LectureBank labels scanned 363k skills in
  // 13 s, and each build changes the skills. Alternative: a cache of resolved
  // labels keyed by the skill set. It misses on the first status run after
  // each build, the run that grades it.
  const posting = new Map<string, number[]>();
  matIds.forEach((id, j) => {
    for (const t of sigTokens(titleById.get(id) || id)) {
      (posting.get(t) ?? posting.set(t, []).get(t)!).push(j);
    }
  });
  // The prefilter reads the raw vectors, so its cosine can differ from the
  // scan's in the last float bits: a label within 1e-4 of FALLBACK goes to the
  // scan, which decides.
  const invNorm = new Float32Array(matIds.length).fill(NaN);
  const scan: number[] = [];
  labels.forEach((l, li) => {
    const near = new Set(
      [...sigTokens(l)].flatMap((t) => posting.get(t) ?? []),
    );
    for (const j of near) {
      const off = idToEmbIdx.get(matIds[j])! * EMBED_DIM;
      if (Number.isNaN(invNorm[j])) {
        const sq = dot(emb, off, emb, off);
        if (!(sq > 0)) {
          throw new Error(
            `embedding of "${
              matIds[j]
            }": expected a nonzero, finite vector, received squared norm ${sq}. Rerun: deno run -A pipeline.ts embed`,
          );
        }
        invNorm[j] = 1 / Math.sqrt(sq);
      }
      if (dot(vecs[li], 0, emb, off) * invNorm[j] > FALLBACK - 1e-4) {
        scan.push(li);
        return;
      }
    }
    dropped.set(l, `no-token-sharing-skill-above-cos-${FALLBACK}`);
  });
  if (!scan.length) {
    console.error(
      `[${stage}] fallback matched 0/${labels.length} @ cos>${FALLBACK}`,
    );
    return { matched, dropped };
  }
  const mat = normalizedEmbeddingsForSkills(matIds);
  const labelVecs = new Float32Array(
    new SharedArrayBuffer(scan.length * EMBED_DIM * 4),
  );
  scan.forEach((li, k) => labelVecs.set(vecs[li], k * EMBED_DIM));
  // REVIEW: An exact scan finds each label's nearest skill, its labels split
  // across one worker per core. Stage status: 66 s on one thread with the IVF
  // index (145k skills, 665 labels), the index build 43 s of it. Alternative:
  // the IVF index of stage prereq. Its build runs on one thread, about n·√n
  // dot products, so it costs about as much as the parallel scan at 400k
  // skills and 9k labels, and it misses a few nearest skills.
  const nearest = new Int32Array(new SharedArrayBuffer(scan.length * 4));
  const of = Math.min(navigator.hardwareConcurrency, scan.length);
  await inWorkers(
    Array.from({ length: of }, (_, w): NearestShare => ({
      job: "nearest",
      mat,
      labels: labelVecs,
      floor: FALLBACK,
      nearest,
      w,
      of,
    })),
    stage,
    "nearest skills",
  );
  scan.forEach((li, k) => {
    const best = nearest[k];
    if (best < 0) {
      dropped.set(labels[li], `below-cos-${FALLBACK}`);
      return;
    }
    const tt = sigTokens(titleById.get(matIds[best]) || matIds[best]);
    if ([...sigTokens(labels[li])].some((t) => tt.has(t))) {
      matched.set(labels[li], matIds[best]);
    } else dropped.set(labels[li], "no-token-overlap");
  });
  console.error(
    `[${stage}] fallback matched ${matched.size}/${labels.length} @ cos>${FALLBACK}; ${scan.length} labels took the full scan`,
  );
  return { matched, dropped };
}

// ---------- LectureBank expert prerequisite pairs ----------

const LB = "data/lecturebank/LB-Paper";

export type ExpertPair = { pre: string; dep: string; positive: boolean };

// An annotation row `A,B,1` means topic A is a prerequisite of topic B. Each
// file lists every ordered pair of its topics, so a 0 is a real negative.
// A row naming a topic id that its topic file lacks counts as
// unresolved and is dropped, like a topic that matches no skill. LB1 has 829
// such rows, 8 of them positive: it names ids 210 and 211 but its topic file
// stops at 209. Alternative: throw. It blocks the whole eval on an upstream
// error that no code of ours can fix.
export function readLectureBank(): { pairs: ExpertPair[]; unnamed: number } {
  const sets: [string, RegExp, string, string][] = [
    // LB1 topics are `id,name,url`; the url is `NULL` for some, and a name may hold commas.
    [
      "",
      /^(\d+),(.+?)(?:,(?:NULL|https?:\/\/[^,]*))+$/,
      "208topics.csv",
      "prerequisite_annotation.csv",
    ],
    [
      "LectureBank2/data/",
      /^(\d+)\|(.+)$/,
      "322topics_final.tsv",
      "final_new_annotation.csv",
    ],
    [
      "LectureBankCD/data/",
      /^(\d+)\t(.+)$/,
      "CV.topics.tsv",
      "CV.annotation.csv",
    ],
    [
      "LectureBankCD/data/",
      /^(\d+)\t(.+)$/,
      "BIO.topics.tsv",
      "BIO.annotation.csv",
    ],
  ];
  const lines = (path: string): [number, string][] => {
    let text: string;
    try {
      text = Deno.readTextFileSync(path);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      throw new Deno.errors.NotFound(
        `${path}: missing. Run: deno run -A data/download.ts`,
      );
    }
    return text.split("\n").map((
      l,
      i,
    ): [number, string] => [i + 1, l.replace(/\r$/, "")]).filter(([, l]) => l);
  };
  const pairs: ExpertPair[] = [];
  let unnamed = 0;
  for (const [dir, topicRe, topicsFile, annFile] of sets) {
    const names = new Map<string, string>();
    for (const [n, l] of lines(`${LB}/${dir}${topicsFile}`)) {
      const m = l.match(topicRe);
      if (!m || names.has(m[1])) {
        throw new Error(
          `${LB}/${dir}${topicsFile}:${n}: expected a topic line with a new id, received ${
            JSON.stringify(l.slice(0, 80))
          }. The LectureBank format changed: update readLectureBank in lib.ts.`,
        );
      }
      names.set(m[1], m[2].trim());
    }
    for (const [n, l] of lines(`${LB}/${dir}${annFile}`)) {
      const m = l.match(/^(\d+),(\d+),([01])$/);
      if (!m) {
        throw new Error(
          `${LB}/${dir}${annFile}:${n}: expected "topic,topic,0|1", received ${
            JSON.stringify(l.slice(0, 80))
          }. The LectureBank format changed: update readLectureBank in lib.ts.`,
        );
      }
      const pre = names.get(m[1]), dep = names.get(m[2]);
      if (pre && dep) pairs.push({ pre, dep, positive: m[3] === "1" });
      else unnamed++;
    }
  }
  return { pairs, unnamed };
}

// ---------- Junyi Academy crowd prerequisite labels ----------

// PSLC DataShop dataset 1198 (Chang et al., EDM 2015): crowd workers rated
// pairs of Junyi Academy exercises (a Khan Academy fork) from 1 to 9. The
// licence bars commercial use, so git does not track it: eval only.
const JUNYI = "data/junyi";

// REVIEW: Exercise_B is the prereq of Exercise_A, and a mean above 5, the
// scale's midpoint, is a positive. Where Junyi's exercise table links the
// pair, "B is a prereq of A" averages 6.12 and "A of B" 5.17 (all pairs 4.59),
// so the crowd half-rates relatedness too. Alternative: drop the 4–6 band as
// unlabeled. It is cleaner, but it drops about half the pairs.
export function readJunyi(): { pairs: ExpertPair[]; unnamed: number } {
  // "addition_2" is the second "addition" exercise, "division_2.9" a level.
  const name = (e: string) =>
    e.replace(/_\d+(\.\d+)?$/, "").replaceAll("_", " ");
  const pairs: ExpertPair[] = [];
  for (const part of ["training", "testing"]) {
    const path = `${JUNYI}/relationship_annotation_${part}.csv`;
    let rows: string[][];
    try {
      rows = readCsv(path);
    } catch (e) {
      if (!(e instanceof Deno.errors.NotFound)) throw e;
      throw new Deno.errors.NotFound(
        `${path}: missing. Log in to pslcdatashop.web.cmu.edu, open dataset 1198, tab Files, and save both relationship_annotation CSVs into ${JUNYI}/.`,
      );
    }
    const [iA, iB, iS] = ["Exercise_A", "Exercise_B", "Prerequisite_avg"].map(
      (c) => col(rows, c, path),
    );
    rows.slice(1).forEach((r, k) => {
      const score = Number(r[iS]);
      if (!r[iA] || !r[iB] || !(score >= 1 && score <= 9)) {
        throw new Error(
          `${path}:${
            k + 2
          }: expected two exercise names and a mean score from 1 to 9, received ${
            JSON.stringify([r[iA], r[iB], r[iS]])
          }. Re-download dataset 1198.`,
        );
      }
      pairs.push({ pre: name(r[iB]), dep: name(r[iA]), positive: score > 5 });
    });
  }
  return { pairs, unnamed: 0 };
}

// The transitive prereqs of a skill, memoized. graph maps dep → prereqs.
export function ancestorsOf(
  graph: Map<string, string[]>,
): (id: string) => Set<string> {
  const memo = new Map<string, Set<string>>();
  return (id) => {
    let seen = memo.get(id);
    if (seen) return seen;
    seen = new Set();
    const stack = [...graph.get(id) ?? []];
    while (stack.length) {
      const u = stack.pop()!;
      if (seen.has(u)) continue;
      seen.add(u);
      stack.push(...graph.get(u) ?? []);
    }
    memo.set(id, seen);
    return seen;
  };
}

// Pairs are skill ids. `graph` maps a skill to its direct prereqs. A pair is
// annotated once, and positive when any set marks it so.
// Precision counts only the graph edges whose pair an expert annotated,
// because an unannotated edge has no label. Alternative: divide by every edge
// between matched topics. It reads a missing annotation as a wrong edge.
export function expertScores(
  graph: Map<string, string[]>,
  pairs: ExpertPair[],
): { positives: number; predicted: number; hits: number; recovered: number } {
  const annotated = new Map<string, boolean>();
  for (const p of pairs) {
    if (p.pre === p.dep) continue;
    const k = `${p.pre}\t${p.dep}`;
    annotated.set(k, annotated.get(k) || p.positive);
  }
  let predicted = 0, hits = 0;
  for (const [dep, pres] of graph) {
    for (const pre of pres) {
      const positive = annotated.get(`${pre}\t${dep}`);
      if (positive === undefined) continue;
      predicted++;
      if (positive) hits++;
    }
  }
  const above = ancestorsOf(graph);
  let positives = 0, recovered = 0;
  for (const [k, positive] of annotated) {
    if (!positive) continue;
    positives++;
    const [pre, dep] = k.split("\t");
    if (above(dep).has(pre)) recovered++;
  }
  return { positives, predicted, hits, recovered };
}
