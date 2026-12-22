# skill-tree

Aggregates open datasets into a unified skill prerequisite graph.

## Setup

```sh
git config core.hooksPath .githooks  # pre-commit runs gitleaks, shellcheck, check, test; pre-push runs deno audit
```

## Run

```sh
sh chain.sh                        # the full build, then status (load .env first)
deno run -A pipeline.ts seed-edges # one stage
deno task check                    # fmt, lint, typecheck
deno task test                     # runs stage list for real, in seconds
deno task status                   # prints the grades of the last build; exits 1 on a failing condition
sh chain.sh prereq                 # that stage, then every later one
deno task audit                    # audit viewer on http://localhost:8000
```

`audit.ts` serves the built graph for review: each skill with its prereqs,
dependents, the step that wrote each edge (`6_edges.tsv`), and the deepest chain
that sets its band, drawn as a neighbourhood graph (four ancestor levels and the
direct dependents, coloured by source); 50 random edges of one source at a time;
the ESCO hierarchy at `/tree`; and on the home page the edge counts between
sources and each source's bands. ✓ or ✗ on an edge appends
`prereq, skill, 1 or 0, why` to `data/_gold_edges.tsv`, so stage `status` grades
the next build against the verdict. Commit the file to keep it.

`chain.sh` holds the stage order. Stage `trees` runs by hand when a SKOS dump
changes. `pipeline.ts` dispatches the stages; `sources.ts`, `graph.ts`, and
`prereq.ts` hold them; `lib.ts` holds what they share.

Final output: `skills.tsv`
(`id title display_title description difficulty prereqs occupations topics grade_start grade_end sources`).
Per-stage caches live in `build/`.

Requires a local Ollama at `localhost:11434` with `nomic-embed-text`
(embeddings), and `ANTHROPIC_API_KEY` for stages `enrich`, `onet`, `downward`,
`prereq`, and `snap`, which generate text with Claude Haiku 5.5 through the
Batches API. `SKIP_LLM=1` makes stages `prereq` and `snap` reuse their caches,
less the stale rows (see `claude.md`).

The dataset catalog, schemas, and stage details follow the Attributions.

## Attributions

O*NET (`data/onet/`): CC BY 4.0 (https://www.onetcenter.org/license_db.html).

> This page includes information from the O*NET 30.1 Database by the U.S.
> Department of Labor, Employment and Training Administration (USDOL/ETA). Used
> under the CC BY 4.0 license. O*NET® is a trademark of USDOL/ETA. skill-tree
> has modified all or some of this information. USDOL/ETA has not approved,
> endorsed, or tested these modifications.

ESCO (`data/esco/`): Commission Decision 2011/833/EU
(https://esco.ec.europa.eu/en/about-esco/faq). This service uses the
[ESCO classification](http://ec.europa.eu/esco) of the European Commission.
skill-tree modifies it: it merges, renames, and summarizes skills.

DBpedia (`data/dbpedia/`, topic labels): CC BY-SA 3.0 and the GNU Free
Documentation License
(https://downloads.dbpedia.org/wiki-archive/downloads-2016-10.html). skill-tree
keeps the category names and their broader links, and drops most of them.

The `sources` column of `skills.tsv` names the sources of each skill.
`SOURCE_LICENCE` (`lib.ts`) gives one line per source, and Learning Commons
states its licence under Datasets.

## Datasets

All data lives in `data/`. Schemas below.

### data/esco/ — European Skills/Occupations (CSV)

EU taxonomy of skills linked to occupations. Key files:

- **skills_en.csv** —
  `conceptType, conceptUri, skillType, reuseLevel, preferredLabel, altLabels, hiddenLabels, status, modifiedDate, scopeNote, definition, inScheme, description`
- **occupations_en.csv** — the occupations, `conceptUri` and `preferredLabel`
  among the columns. A test checks the crosswalk against it.
- **occupationSkillRelations_en.csv** (largest) —
  `occupationUri, occupationLabel, relationType, skillType, skillUri, skillLabel`.
  relationType is "essential" or "optional"; skillType is "knowledge" or
  "skill/competence"
- **broaderRelationsSkillPillar_en.csv** —
  `conceptType, conceptUri, conceptLabel, broaderType, broaderUri, broaderLabel`.
  Skill hierarchy
- **skillGroups_en.csv** — the 640 skill groups (skillsHierarchy levels 0–3,
  ISCED-F groups among them) with `code` field
- **skillsHierarchy_en.csv** — one row per path from a root group (levels 0–3);
  its rows are ragged, so no stage reads it
- **onet_crosswalk.tsv.gz** — the ESCO–O\*NET occupation crosswalk (version 1,
  Sep 2022), slimmed by `data/download.ts` to
  `O*NET Id, ESCO or ISCO URI, Type of Match`. Stage `status` reads it.

All entities use URI identifiers for semantic linkage.

### data/onet/ — U.S. O*NET (TSV files)

Occupations with quantitative ratings. Common column structure:
`O*NET-SOC Code, Element ID, Element Name, Scale ID, Data Value, N, Standard Error, Lower CI Bound, Upper CI Bound, Recommend Suppress, Not Relevant, Date, Domain Source`.
Scale IDs: IM (Importance), LV (Level).

Key files:

- **Occupation Data.txt** — `O*NET-SOC Code, Title, Description`
- **Skills.txt** — skills rated per occupation
- **Knowledge.txt** — knowledge areas rated per occupation
- **Abilities.txt** — abilities rated per occupation
- **Task Statements.txt** —
  `O*NET-SOC Code, Task ID, Task, Task Type, Incumbents Responding, Date, Domain Source`
- **Technology Skills.txt** — specific tools/software per occupation

### data/lcsh/ — Library of Congress Subject Headings (gzipped N-Triples)

SKOS concepts spanning all fields of knowledge, curated by the Library of
Congress. Downloaded from https://id.loc.gov/download/.

**subjects.skosrdf.nt.gz** — N-Triples RDF. Each subject heading is a
`skos:Concept` with:

- `skos:prefLabel` — canonical English label
- `skos:altLabel` — variant forms
- `skos:broader` / `skos:narrower` — hierarchical relations
- `skos:related` — associative relations
- `skos:inScheme` — all belong to `<http://id.loc.gov/authorities/subjects>`
- `skos:changeNote` — provenance/revision metadata via blank nodes

URI pattern: `http://id.loc.gov/authorities/subjects/sh{id}`

### data/dbpedia/ — DBpedia Category Hierarchy (bzip2 Turtle)

Wikipedia's category graph extracted by DBpedia (2016-10 release). Downloaded
from https://downloads.dbpedia.org/2016-10/core-i18n/en/.

**skos_categories_en.ttl.bz2** — SKOS categories with `skos:broader` edges. Each
category is a `skos:Concept` with `skos:prefLabel` and `skos:broader` links to
parent categories. URI pattern: `http://dbpedia.org/resource/Category:{Name}`

### data/learningcommons/ — Learning Commons Knowledge Graph (gzipped JSON lines)

US state standards and learning components, CC BY 4.0 on every row.
`data/download.ts` streams the export and keeps **graph.jsonl.gz**, a filtered
extract that git tracks. One JSON object per line, `k` names the kind:

- `attributions` — `statements[]`, each row cites one by index (`attribution`).
- `component` — `id, text, grades[]`. `grades` is the union of the grades of the
  standards it `supports`.
- `item` — `id, text, code, type, grades[]`: a `StandardsFrameworkItem` of a
  framework with `isCurrent` true. The export's own groupings are left out.
- `edge` — `rel, from, to`, only `buildsTowards` (Coherence Map, source is the
  prereq) and `hasStandardAlignment` (state to CCSS) between kept items.

### data/junyi/ — Junyi Academy Crowd Prerequisite Ratings (gitignored)

PSLC DataShop dataset 1198 (Chang et al., EDM 2015). The licence bars commercial
use, so git does not track it, and only stage `status` reads it, to grade the
edges against it. A DataShop login downloads it by hand (tab Files).

- **relationship_annotation_training.csv**,
  **relationship_annotation_testing.csv** —
  `Exercise_A, Exercise_B, …, Prerequisite_avg, Prerequisite_raw`: crowd scores
  1–9. `readJunyi` (`pipeline.ts`) reads Exercise_B as the prereq of Exercise_A
  and a mean over 5 as a positive; an exercise name `addition_2` reads as
  "addition".
- **junyi_Exercise_table.csv**, **README.txt** — the exercises (Chinese display
  names, Junyi's own prereq links) and the licence.

## Scripts

### pipeline.ts — Unified Skill Extraction Pipeline

`deno run -A pipeline.ts <stage>` runs one stage; `sh chain.sh` runs the full
build.

| File          | Holds                                                                  |
| ------------- | ---------------------------------------------------------------------- |
| `pipeline.ts` | Entry point: stage dispatch, stage `status`, and its `report`.         |
| `lib.ts`      | Names that two files share: text cleanup, TSV/CSV, Claude, embeddings. |
| `sources.ts`  | Stages `list`, `enrich`, `trees`, `seed-edges`.                        |
| `graph.ts`    | Stages `embed` to `dedupe`, `downward`, `difficulty`.                  |
| `prereq.ts`   | Stages `prereq`, `snap`, `postproc`, `finalize`.                       |
| `worker.ts`   | One core's share of the prereq candidate or nearest-skill search.      |

Parses datasets into a unified schema, embeds via Ollama `nomic-embed-text`,
assigns occupations/topics, dedupes, scores a raw difficulty for tiebreaks and
the ancestor slots of the candidate pools (kNN over grade anchors; NOTE at the
anchors of `stageDifficulty`), ranks prerequisites via Claude Haiku 5.5, breaks
cycles, sets each band from tree depth, and emits `skills.tsv`. Stage outputs
live in `build/`.

**Parsers**:

- Stage `list` gives each row the `refs` of the source items it holds, and
  writes each item it drops to `build/1n_rejected.tsv` with a reason. Each ESCO
  skill and skill group is one row: two rows that hold an ESCO concept never
  merge, and a group merges with no row (`spineApart`, `lib.ts`). A group row
  has tag `esco:group` and is class area without a prompt. Of a concept that
  `skills_en.csv` lists twice, the row with the later `modifiedDate` counts.
- Stage `list`: each O\*NET element, DWA, task, tool commodity, and technology
  example is its own row, which merges with no other row (`onetItem`, `lib.ts`);
  a supplemental task is rejected.
- Stage `list`: ESCO, O\*NET (Skills/Knowledge/Abilities/Tasks/DWAs/Tools/Tech),
  Learning Commons, and the hubs in `data/_foundations.json` (Parked sources
  lists the rest). Learning Commons statements parse as HTML with `deno-dom` and
  pass the scaffolding filters (`cleanStandard`). A component is one skill with
  tag `learningcommons:component`, plus `grade:*` when it names at most 4
  grades. A standard is one skill per distinct statement, tags
  `learningcommons:standard`, `grade:*` from each item that names at most 4
  grades, and `code:<statementCode>`. A `buildsTowards` endpoint also gets
  `learningcommons:coherence`. It and an aligned standard
  (`hasStandardAlignment`) skip the long-title drop. Other sources keep `<…>` as
  text.
- Stage `seed-edges`: foundations (`data/_foundations.json`) and Learning
  Commons `buildsTowards`. Learning Commons resolves through
  `build/1m_lc_ids.tsv` and `3b_aliases.tsv`, and foundations by skill id. A
  Learning Commons pair with an end that has no skill goes to
  `build/1e_unresolved.tsv` with its reason; a foundation pair with such an end
  stops the stage. A source that gives both A → B and B → A loses both
  (`contested-order`).
- Stage `trees`: LCSH (gunzip) and DBpedia (bzcat) SKOS broader chains, cached
  as `slug → ancestors[]`. The same pass picks each dump's 5000 most-used
  broader targets as the topic refs of stage `tag`.

**LLM enrichment** (stage `enrich`): summarize each title over 120 characters or
with a slug over 80 into a 3-7 word name; expand short O\*NET task statements.
Resumable via the `1b`–`1d` caches. Stage `list` applies them on its next run.

**Prereq inference** (stage `prereq`): per-skill top-K candidates by cosine
similarity (within-topic + ancestor + cross-topic pools; an IVF index serves the
big pools), then the LLM picks true prerequisites. A candidate may sit at any
difficulty; the prompt bars one that needs the skill or is a harder form of it,
and `gradeGap` (`prereq.ts`) bars one whose official grades start more than 2
grades after the skill's. Then Claude names each skill's prereqs
(`5b_expand.tsv.gz`). Stage `snap` matches each name to a skill: an exact match,
else Claude picks from the name's 10 nearest skills (`5c_snap.tsv.gz`, keyed by
name slug). Stage `postproc` adds these named edges, less one that starts in a
later official grade than its skill (`gradeGap`) or crosses two languages. A
pair picked both ways loses both picks. Resumable via the three caches; a row
that names an id outside the build drops, and its prompt goes out again, as does
a row whose candidate pool hash (`poolHash`, which folds in `PREREQ_VERSION`)
changed.

**O\*NET mapping** (stage `onet`): Claude Haiku 5.5 judges each DWA, tool, and
technology, then each task, against 10 ESCO skills by embedding: first the ESCO
concepts its DWAs map onto and their narrower concepts (tasks only), then the
skills of the ESCO occupations crosswalked to its O\*NET occupations, then the
whole spine. The answer is `same`, `child`, or `none`
(`build/3c_onet_map.tsv.gz`, a paid cache keyed by ref). The stage writes
`build/3d_onet_links.tsv`: stage `dedupe` merges each `same` row into its ESCO
row and drops each `rare` or `refused` row; stage `finalize` sets the `parent`
of each `child` row, and adds each `topic` element as a topic of its ESCO row. A
prompt that Claude refuses on both rounds of one run caches `refused`
(`JUDGE_REFUSAL_ASKS`, `lib.ts`) in both judge caches; stage `dedupe` drops its
row with reason `claude-refused`.

**Downward links** (stage `downward`): each ESCO skill and knowledge row is one
prompt to Claude Haiku 5.5, with 10 school standards (`schoolRow`, `lib.ts`: a
K–12 `grade:*` tag and no ESCO concept), each shown with its grade. The pool
holds each standard with a ref and a subject that its Learning Commons framework
or component attribution names. The stage log prints the pool and what it leaves
out. First come the 2 nearest standards that end a training seed (stage
`seed-edges`, so it runs first); then, up to 6, the nearest in an academic
subject (math, ELA, science, social studies) that the row's O\*NET Knowledge and
Skills elements bridge to, queried with the sum of the skill's and the element's
embeddings; then the nearest of all to the skill. An element bridges to an
academic subject that is over-represented among its nearest standards; a soft
skill such as Persuasion bridges to none, and the stage log prints the bridge. A
row with no element takes those of its nearest ancestor. Claude picks 1 to 3
standards that hold foundational knowledge of the skill, never one that restates
it, or `none` (`build/3i_downward_map.tsv.gz`, a paid cache keyed by ESCO ref;
NOTEs at `DOWNWARD_K`, `graph.ts`, and `downwardHash`, `lib.ts`). Under
`SKIP_LLM=1` a skill with no fresh answer links to nothing, with reason
`unasked`. The stage writes `build/3j_downward_links.tsv`, and the count of ESCO
skills and of unasked ones to `build/3j_stats.json`. `readDownwardLinks`
(`lib.ts`) gives each row its own links, else those of its nearest ancestor, so
an O\*NET row under an ESCO skill takes the skill's.

**Merge step** (stage `dedupe`): token-sort signature merge + per-topic
Jaccard+cosine merge + each Learning Commons `hasStandardAlignment` pair + each
pair of standards of two frameworks at one start grade and cosine 0.92. Two
groups whose `grade:*` tags share no grade never merge: they are two steps of a
progression. Two rows that hold an ESCO concept never merge, an ESCO group
merges with no row, and an O\*NET item merges only through its `same` link, or
through a `child` link to a parent of the same slugged title (O\*NET tool
"Milling machines" under ESCO "milling machines"). Canonical ID = shortest
title; the canonical row holds the refs of its group. Dropped IDs become aliases
in `3b_aliases.tsv`; stages `postproc` and `finalize` remap edges through it.

### data/download.ts — Dataset Downloader

Downloads the Learning Commons extract and the ESCO–O\*NET crosswalk; the
command sits in `claude.md`. Git tracks every other dataset.

### Checks

- `.githooks/pre-commit` — gitleaks, shellcheck, `deno task check`, and
  `deno task test`. It makes no network call and reads only committed files.
  `.githooks/pre-push` runs `deno audit`, which needs the network.
- `deno task check` — fmt, lint, typecheck.
- `deno task test` — runs stage `list` for real (no Ollama) in a temp dir, on
  every source, and asserts on its output (stage `status` reruns its title
  checks, `listDefects`, on every row), plus fixture runs of the other stages.
  Keep it under 10 s: start each fixture run at module load so the runs overlap;
  `run` lets `RUN_SLOTS` go at once, so the full list run keeps a core.
- `deno task status` — prints the grades that stage `status` stored in
  `build/status.json` at the end of the last build, plus one condition that
  fails when a file it graded, or the code that grades it, changed since. Exits
  1 when any condition scores below 1.0. snitch runs it hourly. To regrade:
  `sh chain.sh status`.
- Stage `status` — grades the build, stores the grades, and prints them. It ends
  each build (`chain.sh`). Three conditions grade the edges against the Junyi
  pairs: the matched-pair count, precision, and recall. `status` resolves the
  topic names with `resolveConcept`, then `embeddingFallback` (`lib.ts`; it
  calls Ollama for names with no exact skill, and the embedding cache keeps
  later runs offline). Precision counts the `skills.tsv` edges whose pair an
  expert annotated. Recall counts the positive pairs inside the transitive
  closure.

## Output Files

Generated by `pipeline.ts` into the project root. Gitignored, except the paid
Claude caches in `build/` that `.gitignore` lists.

### skills.tsv / skills.tsv.gz — Unified Skill Table

Columns:
`id, title, display_title, description, difficulty, prereqs, occupations, topics, grade_start, grade_end, sources, parent, refs`

- `id` — slugified title: NFKD-folded to ASCII, lowercase, single hyphens with
  none at the edges, ≤80 chars (hex-hashed suffix for overflow, `-N` for a
  collision).
- `display_title` — the title when it has ≤80 chars; else the first `code:*` tag
  value of ≤80 chars; else the title cut at a sentence end, or at a word with a
  closing `…`. For UIs that can't render long compliance statements.
- `difficulty` — integer band 1-20 from the skill's depth, the longest prereq
  path from a root: `min(20, 1 + round(19 · depth / D))`, where D is the
  99th-percentile depth of the same build (stage `finalize`). A band says how
  much a skill needs, not when schools teach it: official grades and job zones
  set nothing, and stage `status` checks depth against the grades. Stage
  `postproc` keeps every seed edge, as an edge or as a path after the transitive
  reduction, except an edge from a subject area (a skill whose id is the topic
  of 50 or more skills, `SUBJECT_MIN`) to a skill that carries it as a topic.
- `prereqs` — comma-separated prereq IDs. Strict DAG, no self-loops, all IDs
  resolve within the file.
- `occupations` — comma-separated slugs that the source names: ESCO or O\*NET. A
  dedupe group lists the first 3 of the union of its members' occupations.
- `topics` — comma-separated slugs from embedding match + ESCO direct tags. A
  topic of 10 to 100 skills is a badge: `/badge/<topic>` of `deno task audit`
  lists its skills and the prereqs it needs first. The column also holds the id
  of each prereq of class area or other (`5d_testable.tsv.gz`), and on an ESCO
  row the row of each broader ESCO concept that is no ancestor through `parent`.
- `grade_start` / `grade_end` — integer grade (PK=-1, K=0, 1-12): the lowest and
  highest of the skill's `grade:*` tags, empty with no grade tag.
- `parent` — the id of the row of the broader ESCO concept
  (`broaderRelationsSkillPillar_en.csv`), or empty: a root group, or a row with
  no ESCO concept. A concept with several broader concepts takes the one whose
  parent chain holds the most of the others, then a skill over a group, then the
  smallest URI (`escoParents`, `graph.ts`). Each ESCO skill and group is one
  row; stage finalize keeps an ESCO row of class area or other.
- `refs` — comma-joined persistent ids of the source items the row holds:
  `esco:<uuid>` (or `esco:isced-f/<code>`), `onet:<element, DWA, or task id>`,
  `onet:tool/<UNSPSC commodity code>`, `onet:tech/<escaped lowercase example>`,
  `learningcommons:<node id>`. Foundations have none. An item that no row holds
  sits in `build/1n_rejected.tsv`, `build/3b_rejected.tsv`, or
  `build/7_rejected.tsv` with a reason.
- `sources` — comma-joined source names, each a key of `SOURCE_LICENCE`
  (`lib.ts`): its licence and credit. See Attributions.

### build/ — Intermediate Stage Outputs

Caches for per-stage resumption. Key files:

- `1_skills.tsv` — post-parse, post-dedupe skill list (id, title, description,
  sources, tags). `1_stats.json` — its per-source counts.
- `1n_rejected.tsv` — each source item that stage list drops (`ref, reason`):
  long-title, scaffolding-type, and so on. `7_rejected.tsv` — the same for stage
  finalize: `class-area`, `class-other`. `3b_rejected.tsv` — the same for stage
  dedupe: `onet-rare`, `claude-refused`.
- `1m_lc_ids.tsv` — Learning Commons node id to skill id (`node_id, skill_id`),
  written by stage `list`.
- `1c_summarize.tsv`, `1d_onet_desc.tsv` — LLM enrichment caches,
  `key<TAB>value`.
- `1e_seed_edges.tsv` — resolved prereq pairs from foundations and Learning
  Commons. A pair with `holdout` 1 (`heldOut`, `lib.ts`) is for stage `status`
  only.
- `1e_unresolved.tsv` — seed pairs that failed to resolve, with a reason.
- `1j_lcsh_tree.tsv`, `1k_dbpedia_tree.tsv` — SKOS broader-chain caches:
  `slug → ancestor_slugs`. `1l_topic_refs.tsv` — topic labels, one per line.
- `2_embeddings.bin` (float32 × 768 × N), `2_ids.tsv`, `2_cache.bin` (SHA256 →
  vector).
- `3_tagged.tsv`, then `3b_tagged_deduped.tsv` and `3b_aliases.tsv`.
- `3c_onet_map.tsv.gz` — Claude's O\*NET answers, `ref<TAB>same <esco ref>`,
  `ref<TAB>child <esco ref>`, `ref<TAB>none`, or `ref<TAB>refused`; git tracks
  it with the paid caches. `3d_onet_links.tsv` — `ref, link, target`: links
  `same`, `child`, `none`, `rare`, `refused`, and `topic` (an ESCO ref and its
  O\*NET element).
- `3i_downward_map.tsv.gz` — Claude's downward answers,
  `esco ref<TAB><hash> tag <ref> <ref>`, `<hash> none`, or `<hash> refused`,
  where `<hash>` is the `downwardHash` (`lib.ts`) of the prompt version and the
  skill text, and each `<ref>` is the first ref of a school standard row; git
  tracks it with the paid caches. `3j_downward_links.tsv` —
  `id, standards, reason, subject`: the standards of each ESCO skill and
  knowledge row, best first, or the reason it has none (`downward-none`,
  `claude-refused`, `unasked`); `subject` is `in` or `out` when the row has an
  academic bridge and a pick.
- `4_difficulty.tsv` (id, raw). `raw` breaks ties (the cycle breaker's rank, the
  hub caps' nearness, the onet:tech gap) and gates the ancestor slots of a
  candidate pool.
- `5_prereqs.tsv.gz` — LLM picks: `skill<TAB>p1,p2` or `skill<TAB>none`.
  `5_prereq_pools.tsv.gz` — `skill<TAB>hash` of the candidate pool behind each
  pick row; a row whose pool hash changed asks again. Git tracks it with the
  paid caches: without it, every row asks again.
- `5b_expand.tsv.gz` — named prereqs: `skill<TAB>name; name` or
  `skill<TAB>none`. `5c_snap.tsv.gz` — `name-slug<TAB>skill-id` or
  `name-slug<TAB>none`. `5d_testable.tsv.gz` — `skill<TAB>class`: task,
  knowledge, area, or other. The first two are testable. Stage `finalize` drops
  each skill of class area or other from `skills.tsv`, adds its id as a topic of
  each dependent, and drops each edge through it.
- `6_edges.tsv` — post-processed DAG edges (skill_id, prereq_id, source),
  transitively reduced: no edge is implied by a path of other edges. `source`
  names the step that wrote the edge: a seed source, `pick`, `snap`, or
  `downward`.
- `8_prereq_sample.tsv` — `id, sources`: each skill that a graded pair of stage
  status names, and the sources of those pairs (`PREREQ_SAMPLE`, `lib.ts`).
  Stage status writes it; stage prereq asks these skills first.
- `status.json` — stage `status`'s grades, its start time, and the mtime and
  size of each file it graded. `deno task status` reads it.

## Parked sources

Rows come from ESCO, O\*NET, and Learning Commons only (decision, 10 Dec;
Lightcast and Khan left on 12 Dec). The seeds of foundations and Learning
Commons coherence stay as evidence, and Junyi and hand gold stay as evals;
AL-CPL, Metacademy, courses, and Khan left as seeds, and LectureBank as an eval,
the same day.

- NOTE: The repo holds no parked data, paid cache, or reader; git history keeps
  them. Alternative: keep them in the working copy. It costs over 28,000 files
  in each checkout. To restore one, run `jj restore --from <commit> <paths>`
  with its row below, take its reader, tests, and status conditions from the
  same commit, add its prefix to `REF_SOURCES` and its licence to
  `SOURCE_LICENCE` (`lib.ts`), and rerun from stage `enrich` or `list`.
- NOTE: Park the non-spine row sources. Alternative: keep them. CSP alone gave
  most rows, and their school placements set the bands, the candidate rules, and
  most stage `list` time; the spine evals do not need them.
- NOTE: Park Lightcast: it harms the graph more than it helps (your decision, 12
  Dec). Alternative: keep it under the ESCO spine. It adds about 29,000 rows of
  job-posting names, 28,865 paid Opus judge prompts, and a 200-row gold that
  Claude labelled, not a person.
- NOTE: Park AL-CPL, Metacademy, and courses (your decision, 12 Dec). Lightcast
  gave the only rows of their CS and ML concepts, so stage `seed-edges` stopped
  at their floors: AL-CPL data mining 1/292 (floor 0.172), geometry 12/524
  (0.029), physics 17/487 (0.044), precalculus 44/699 (0.072), Metacademy 0/419
  (0.034), courses 306/21,108 (0.065). Alternative: lower the floors. Then
  sources that resolve almost nothing pass, and a course seed needs its own
  `gradeGap` veto and seed-cycle drop.
- NOTE: Park Khan rows and seeds (your decision, 12 Dec). Alternative: keep
  them. They gave 1,486 exercise rows and 1,921 of 1,999 seed pairs (375 held
  out). If Khan returns, its exercises are rows of the school layer with no
  grade tag, and its seeds resolve by `khan:<Code>` ref: as seeds resolved by
  title, with CSP and OpenSALT parked, 31 of 1,943 pairs resolved.
- NOTE: Park LectureBank with Khan. Its ML, NLP, CV, and BIO topic names
  resolved mostly to Khan rows: 591 of 130,139 annotated pairs resolved (22
  positive, 1 predicted edge, precision and recall 0); without Khan, 91 resolve
  with 0 positive and 0 predicted, and stage status stops (it needs at least 1
  of each). Alternative: keep it and let its condition score 0 instead of
  stopping. Then a condition grades an eval that no row can reach. Junyi stays:
  137 of 1,954 pairs resolve, 8 positive (minimum 3).

| Source                       | Commit     | Paths                                                                                                                       |
| ---------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| CSP                          | `e240a25b` | `data/csp build/1h_csp_english.tsv build/1i_csp_translate.tsv`                                                              |
| Skills England               | `e240a25b` | `data/skillsengland`                                                                                                        |
| OpenSALT                     | `e240a25b` | `data/opensalt build/1e_opensalt_desc.tsv`                                                                                  |
| BNCC                         | `e240a25b` | `data/bncc build/1g_bncc_translate.tsv`                                                                                     |
| Oak rows                     | `e240a25b` | `data/oak`                                                                                                                  |
| Oak threads                  | `38d8d0a2` | `data/oak build/1f_oak_thread.tsv`                                                                                          |
| DigComp                      | `e240a25b` | `data/digcomp`                                                                                                              |
| Cert Atlas                   | `e240a25b` | `data/certatlas build/3g_certatlas_map.tsv.gz`                                                                              |
| Lightcast                    | `ed2d34ad` | `data/lightcast data/_gold_lightcast.tsv data/_gold_lightcast_sample.tsv build/1b_infill.tsv build/3e_lightcast_map.tsv.gz` |
| AL-CPL                       | `e14b7475` | `data/al-cpl`                                                                                                               |
| Metacademy                   | `e14b7475` | `data/metacademy`                                                                                                           |
| Courses                      | `e14b7475` | `data/courses`                                                                                                              |
| Khan                         | `7a4fa2bd` | `data/khanacademy`                                                                                                          |
| Unread ESCO and O\*NET files | `060db99a` | `data/esco data/onet`                                                                                                       |
| LectureBank                  | `7a4fa2bd` | none: git never held it, because it states no licence. `data/download.ts` of that commit clones it.                         |

## Architecture

Evidence for each note: `research.md`.

- NOTE: A skill's band comes from its depth in the final DAG: band =
  `min(20, 1 + round(19 · depth / D))`, with D the 99th-percentile depth of the
  build. Stage `difficulty` keeps a raw kNN score to break ties (the cycle
  breaker's rank, the hub caps' nearness, the onet:tech gap) and to gate the
  ancestor slots of a candidate pool. No band or raw score vetoes a content
  edge. Alternative: a log map fitted to the official-grade medians. It puts
  grades back in as an input and compresses the middle bands. The old bands
  encoded where schools teach a skill: `linear-algebra` sat in band 8 and
  `machine-learning` could not take it. A scratch rebuild with depth bands (10
  Dec) raised held-out paths from 138 to 149, LectureBank recall from 23 to 44,
  and ρ(depth, grade) from 0.62 to 0.65.
- NOTE: The only direction rule left is `gradeGap` (`prereq.ts`): when both ends
  carry official grades, a candidate or a downward link may start at most 2
  grades after its skill, and a named (snap) edge may not start later at all. A
  pick gets no direction veto in stage `postproc`. The prompt bars a candidate
  that needs the skill or is a harder form of it, and a pair picked both ways
  loses both picks. Alternative: the old easier-than rule (lower band, or the
  same band within `RAW_DELTA`), the chain lift, and `LIFT_CAP`. They tied
  content edges to school placement.

- NOTE: The prereq DAG stays the source of truth. Embeddings serve only
  candidate retrieval, dedupe, and interest ranking. Alternative: learned box or
  order embeddings that encode the partial order. They need training labels,
  lose hand edits, and cannot explain a path to a goal.
- NOTE: `skills.tsv` keeps one edge type, prereq, and topics keep the hierarchy.
  Sponge derives implicit-review credit from prereq edges with one fixed weight.
  Alternative: an LLM-scored "encompasses" weight (0–1) per edge, as Math
  Academy sets by hand. It costs one more LLM pass and one more column before
  learner data shows that the fixed weight fails.
- NOTE: Stages `prereq` and `difficulty` stay. A top-down LLM tree does not
  replace them. A pilot grew the tree from 20 roots: Electricians → National
  Electrical Codes → … → Professional Communication → Instructional Design → … →
  Applied Behavior Analysis. It reached 5,953 nodes; 47% matched no skill, 3,019
  edges closed a cycle, chains ran 100 to 380 steps, and 22% of edges between
  banded skills climbed a band. The tree drifts sideways through lateral prereqs
  and wrong snaps ("checking responsiveness" in CPR became `viewport-meta-tag`).
  A closure audit of 20 occupational skills then found the direct edges of
  `skills.tsv` mostly right, and the wrong closures came from duplicate pre-K
  skills and seed chains, which a tree does not fix. Alternative: the tree, with
  a guard that each prereq is easier than its skill and a stricter snap. It
  recalled 42% of the 50 expert positives it reached against 12%, but held 17%
  of the negatives against 1%.

- NOTE: ESCO `essential` skill–skill relations (`skillSkillRelations_en.csv`) do
  not enter as candidate prereqs: research.md's ESCO-PrereqSkill rejection
  applies. Of 189 pairs, 107 end on a knowledge topic, and the skill pairs are
  lateral ("check the production schedule" needs "work efficiently").
  Alternative: add each pair to its skill's candidate pool. Claude would judge
  them, but each pool hash changes and its paid pick asks again, for pairs that
  are mostly not learning order.

## TODO

- TODO: You build skill-tree from an ESCO spine: O\*NET maps onto it, and the
  education sources hang below it. Evals come first.
  1. NOTE: Rebuild in place, one stage at a time, and delete each old stage when
     its replacement passes the evals. Alternative: delete the old pipeline now.
     It loses the baseline that the new build must beat.
  2. The evals are the conditions of `stageStatus`, `pipeline.ts`. The grades in
     `build/status.json` (`deno task status`) are the baseline that each step
     below must beat.
  3. Land Learning Commons alignments on one row: the Learning Commons item
     below.
  4. Prereqs between rows: reuse stage `prereq` on the new rows, then delete the
     old stages that lost. The hand-gold downward condition stays red until
     stage `prereq` supplies the chains between standards (NOTE after
     `DOWNWARD_K`, `graph.ts`).
- TODO: You: approve the full paid run of stage `prereq`, which asks the 50,459
  skills outside the sample.
  1. The sample beat the baseline: held-out pairs as paths rose from 18% to 29%,
     and depth ρ from 0.20 to 0.44. Backwards held-out pairs rose from 0.8% to
     1.5% (pass under 2%).
  2. Cost: the sample used 848 input and 367 output tokens per prompt, so the
     picks cost about $7 at batch prices ($0.05 and $0.25 per million); with
     expand and snap of the new names, about $10–15.
  3. Asked 2026-12-20: you approved the snap fix alone; the full run waits for
     your go.
  4. Land the alignments item below first: its new rows change the candidate
     pools, and each changed pool asks its skill again.
  5. Run `sh chain.sh prereq` twice: the scores of stage `difficulty` moved
     pools, so the first run asks the sample skills again, and the second asks
     the rest.
- TODO: You: 95% of Learning Commons alignments land on one row, or on a parent
  and its child. The code is in; set `ANTHROPIC_API_KEY` for the approved run.
  1. Asked 2026-12-22: you approved this run up to $2.
  2. Quote: about $1 at the batch prices above. It pays for 6,707 title
     summaries, the classes and names of the new rows, and their snaps. The
     picks of stage `prereq` belong to the item above.
  3. Run `deno run -A pipeline.ts list`, so that stage `enrich` reads the long
     titles that stage `list` keeps. Then run `sh chain.sh`. Its stage `prereq`
     must ask only the sample skills. Do not start it a second time: that asks
     every skill (the item above).
  4. Until then, start a free rebuild at stage `tag`, not at `list`: the new
     rows have no class and no names.
  5. A clone build without the summaries joins 87% of the alignments, up from
     72%. Most of the rest have two rows that stay apart.
  6. NOTE: Two rows under one ancestor do not count as joined. Alternative:
     count them. It adds 142 pairs by a looser condition, not a better graph.
  7. After the run, count the summary titles that two rows of `1_skills.tsv`
     share ("Solving word problems with addition and subtraction" twice). The
     prompt now keeps the limit that tells them apart. The old summaries stay
     cached: ask those keys again, with the code's grade in the prompt.
- TODO: You: `skills.tsv` credits each source of its prereq edges and topics,
  and holds no edge that a licence bars.
  1. Asked 2026-11-29. You chose to mark `skills.tsv` non-commercial share-alike
     (Attributions).
  2. Decide: DBpedia labels are CC BY-SA 3.0, which bars an added non-commercial
     term. Either drop the DBpedia topics from `skills.tsv`, or mark the file CC
     BY-SA without the non-commercial term.
  3. Open `https://id.loc.gov/about/` in a browser and copy its terms for LCSH:
     it answers 403 to a script, and `loc.gov/legal` states none for metadata.
  4. Then add LCSH to Attributions.
- TODO: You: ASN standards that CSP lacks appear in `skills.tsv` (CSP is
  parked). Blocker: ASN's reply. You sent the bulk-access request through
  `asn.desire2learn.com/content/contact-us` (12 Nov).
  1. Only single documents download
     (`asn.desire2learn.com/resources/{id}_full.json`). CSP first imported its
     states from ASN, so ASN adds mostly duplicates.
  2. Asked 2026-11-28.
- TODO: You: give an expert skill, and Sonnet returns its prerequisite tree down
  to kindergarten, with the same skills on each run. Approve the 9 paid Sonnet
  runs of step 3 first: nothing free can check steps 1 and 2. Asked 2026-12-22:
  not now.
  1. Allow a prerequisite of the same grade at grade 13 and above; keep the tree
     acyclic with a check on the path to the root. The rule "each prerequisite
     has a lower grade" drops same-grade steps: the blood culture start never
     names "perform a venipuncture".
  2. Give grades 0 to 5 as a fixed list that the model picks from, and reject a
     title outside it. NOTE: The list comes from the catalogue skills of bands 2
     to 7. Alternative: merge the K–5 skills of many runs by embedding. It needs
     a threshold, and pairs at cosine 0.84 are still one skill.
  3. Rerun the 9 runs of `decompose/decompose.ts` into `decompose/runs/` (paid
     Sonnet calls). Goal: two runs of one start share 80% of K–5 skills by exact
     title (25 Nov: 7%), and K–2 holds under half of each tree (25 Nov: 59% to
     88%). `deno run -A decompose/decompose.ts cmp` prints the comparison (needs
     Ollama).
  4. Compare each tree with the closure of the nearest catalogue skill in
     `skills.tsv`: the share of tree skills with a catalogue match, per grade.
