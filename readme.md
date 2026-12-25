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
deno task view && open build/library.html # explore the skill library, and how things connect it
deno task status                   # prints the grades of the last build; exits 1 on a failing condition
sh chain.sh prereq                 # that stage, then every later one
deno task audit                    # audit viewer on http://localhost:8000
```

`audit.ts` serves the built graph for review: each skill with its prereqs,
dependents, the step that wrote each edge (`6_edges.tsv`), and the deepest chain
that sets its band, drawn as a neighbourhood graph (four ancestor levels and the
direct dependents, coloured by source); 120 random edges of one source at a
time; the ESCO hierarchy at `/tree`; and on the home page the edge counts
between sources and each source's bands. ✓ or ✗ on an edge appends
`prereq, skill, 1 or 0, why, sample` to `data/_gold_edges.tsv`, so stage
`status` grades the next build against the verdict. `sample` holds the edge
source of a verdict from a random `/sample` page, such as
`/sample?source=concept`: only those grade precision. Commit the file to keep
it.

`chain.sh` holds the stage order. Stage `trees` runs by hand when a SKOS dump
changes. `pipeline.ts` dispatches the stages; `sources.ts`, `graph.ts`, and
`prereq.ts` hold them; `lib.ts` holds what they share.

Final output: `skills.tsv`
(`id title display_title description difficulty prereqs occupations topics grade_start grade_end sources`).
Per-stage caches live in `build/`.

Requires a local Ollama at `localhost:11434` with `nomic-embed-text`
(embeddings), and `ANTHROPIC_API_KEY` for stages `enrich`, `onet`, `prereq`, and
`snap`, which generate text with Claude Haiku 5.5 through the Batches API.
`SKIP_LLM=1` makes stages `prereq` and `snap` reuse their caches, less the stale
rows (see `claude.md`).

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
- **DWA Reference.txt** — detailed work activities; **Tasks to DWAs.txt** names
  the occupations of each
- **Technology Skills.txt** — software per occupation; `Hot Technology` = Y
  marks the ones that load
- **Task Statements.txt** — the occupation of each task, for the topic votes of
  stage `onet`
- **UNSPSC Reference.txt** — read only by the test that checks the O\*NET files
  come from one release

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

US national standards, CC BY 4.0 on every row. The extract holds Common Core
(math, ELA), NGSS, C3, and Florida's grade 9–12 math (`LC_KEEP`,
`data/download.ts`). It leaves out the learning components, which are fragments
of standards. `data/download.ts` streams the export and keeps
**graph.jsonl.gz**, a filtered extract that git tracks. One JSON object per
line, `k` names the kind:

- `attributions` — `statements[]`, each row cites one by index (`attribution`).
- `item` — `id, text, code, type, grades[]`: a `StandardsFrameworkItem` of a
  framework with `isCurrent` true. The export's own groupings are left out.
- `edge` — `rel, from, to`: `rel` is `buildsTowards` (Coherence Map, `from` is
  the prereq), and both ends are kept items.

## Scripts

### pipeline.ts — Unified Skill Extraction Pipeline

`deno run -A pipeline.ts <stage>` runs one stage; `sh chain.sh` runs the full
build.

| File          | Holds                                                                  |
| ------------- | ---------------------------------------------------------------------- |
| `pipeline.ts` | Entry point: stage dispatch, stage `status`, and its `report`.         |
| `lib.ts`      | Names that two files share: text cleanup, TSV/CSV, Claude, embeddings. |
| `sources.ts`  | Stages `list`, `enrich`, `trees`, `seed-edges`.                        |
| `graph.ts`    | Stages `embed` to `dedupe`, and `difficulty`.                          |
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
- Stage `list`: each O\*NET element, DWA, and hot technology is its own row,
  which merges with no other row (`onetItem`, `lib.ts`). O\*NET tasks, tools,
  and other technologies get no row, and no rejection lists them. Claude mapped
  the tasks and technologies onto ESCO once: `data/_onet_votes.tsv` (columns
  `esco` and `ref`) keeps those answers, and stage `onet` counts them only
  toward the element topics.
- Stage `list`: ESCO, O\*NET (Skills/Knowledge/Abilities/DWAs/Hot Tech),
  Learning Commons, and the hubs in `data/_foundations.json` (Parked sources
  lists the rest). Learning Commons statements parse as HTML with `deno-dom` and
  pass the scaffolding filters (`cleanStandard`). A standard is one skill per
  distinct statement, tags `learningcommons:standard`, `grade:*` from each item
  that names at most 4 grades, and `code:<statementCode>`. It keeps its row at
  any length, and stage `enrich` shortens its title. An item type that names a
  heading (a C3 discipline, an NGSS sub-idea, no type) drops
  (`scaffolding-type`), and a C3 title starts after its lead-in ("Individually
  and with others, students…"). Other sources keep `<…>` as text.
- Subjects (`subjects` in `data/_foundations.json`): a school subject
  ("Calculus") is an area row whose prereqs are the standards that its `codes`
  pattern matches, less those that another one implies (source `subject` in
  `6_edges.tsv`). No skill needs a subject.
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
with a slug over 80 into a 3-7 word name; describe each O\*NET DWA. Resumable
via the `1b`–`1d` caches. Stage `list` applies them on its next run.

**Prereq inference** (stage `prereq`): per-skill top-K candidates by cosine
similarity (within-topic + ancestor + cross-topic pools; an IVF index serves the
big pools), then the LLM picks true prerequisites. A candidate may sit at any
difficulty; the prompt bars one that needs the skill or is a harder form of it,
and the pool leaves out one that starts in a later official grade (`gradeGap`,
`prereq.ts`) or differs in kind or school subject (`sameKind`). Then Claude
names each skill's prereqs (`5b_expand.tsv.gz`). Stage `snap` matches each name
to a skill: an exact match, else Claude picks from the name's 10 nearest skills
(`5c_snap.tsv.gz`, keyed by name slug). Stage `postproc` adds these named edges,
and drops each named edge or cached pick that breaks `gradeGap` or `sameKind`,
or crosses two languages. A pair picked both ways loses both picks. Resumable
via the three caches; a row that names an id outside the build drops, and its
prompt goes out again, as does a row whose candidate pool hash (`poolHash`,
which folds in `PREREQ_VERSION`) changed.

**Core concepts** (stage `prereq`, `askConcepts`): Claude reads the whole list
of `data/_concepts.tsv` and names up to 3 concepts that a job skill always needs
(`5e_concepts.tsv.gz`). A job skill is a row with no Learning Commons item that
is not of class area or other. Stage `postproc` links each answer as an edge of
source `concept`, after the hub caps. A row that holds a core concept is a skill
whatever its class. A changed prompt (the list, a title, a description) asks
again, as does a row whose concept moved to another ref.

**O\*NET mapping** (stage `onet`): Claude Haiku 5.5 judges each DWA and
technology against 10 ESCO skills by embedding: first the skills of the ESCO
occupations crosswalked to its O\*NET occupations, then the whole spine. The
answer is `same`, `child`, or `none` (`build/3c_onet_map.tsv.gz`, a paid cache
keyed by ref). The stage writes `build/3d_onet_links.tsv`: stage `dedupe` merges
each `same` row into its ESCO row and drops each `refused` row; stage `finalize`
sets the `parent` of each `child` row, and adds each `topic` element as a topic
of its ESCO row. A prompt that Claude refuses on both rounds of one run caches
`refused` (`JUDGE_REFUSAL_ASKS`, `lib.ts`); stage `dedupe` drops its row with
reason `claude-refused`.

**Merge step** (stage `dedupe`): token-sort signature merge + per-topic
Jaccard+cosine merge + each pair of standards of two frameworks at one start
grade and cosine 0.92. Two groups that start at two grades never merge: they are
two steps of a progression. Two rows that hold an ESCO concept never merge, an
ESCO group merges with no row, and an O\*NET item merges only through its `same`
link, or through a `child` link to a parent of the same slugged title (O\*NET
technology "C++" under ESCO "C++"). Canonical ID = shortest title; the canonical
row holds the refs of its group. Dropped IDs become aliases in `3b_aliases.tsv`;
stages `postproc` and `finalize` remap edges through it.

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
  each build (`chain.sh`). A condition is one measurement, or the share of its
  checks that pass; the log (`build/chain/status.log`) scores each check.
  - Integrity: the build lost and broke nothing.
  - Truth: the edges are right. Precision comes from your verdicts on random
    edges, recall from held-out Learning Commons pairs and hand gold.
    `data/_job_gold.tsv` (`id, kind, concept, pattern`) says what 40 job skills
    need and what has no place in their paths, each as a title pattern.
  - Use: a person can follow a path. `data/_famous.tsv` lists 100 names that
    people look up first.
  - Change: no truth score fell since the last build, and `build/spend.tsv`
    (tokens per Claude batch) stays under a monthly cap.
  - Names in the gold and famous files resolve with `resolveConcept`, then
    `embeddingFallback` (`lib.ts`; it calls Ollama for names with no exact
    skill, and the embedding cache keeps later runs offline).

## Output Files

Generated by `pipeline.ts` into the project root. Gitignored, except the paid
Claude caches in `build/` that `.gitignore` lists.

### skills.tsv / skills.tsv.gz — Unified Skill Table

Columns:
`id, title, display_title, description, difficulty, prereqs, occupations, topics, grade_start, grade_end, sources, parent, refs, aliases`

- `id` — slugified title: NFKD-folded to ASCII, lowercase, single hyphens with
  none at the edges, ≤80 chars (hex-hashed suffix for overflow, `-N` for a
  collision).
- `display_title` — the title when it has ≤80 chars; else the first `code:*` tag
  value of ≤80 chars; else the title cut at a sentence end, or at a word with a
  closing `…`. For UIs that can't render long compliance statements. A parent
  that shares its title with a child ends in `(field)` (an ESCO group) or
  `(whole standard)`.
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
- `aliases` — ESCO's other names of the skill, lowercase, joined by `|`. Some
  are narrower things: `fortran` is an alias of "Computer programming". A name
  that fits two rows, or is the title of another row, is left out.
- `refs` — comma-joined persistent ids of the source items the row holds:
  `esco:<uuid>` (or `esco:isced-f/<code>`), `onet:<element or DWA id>`,
  `onet:tech/<escaped lowercase example>`, `learningcommons:<node id>`.
  Foundations have none. An item that no row holds sits in
  `build/1n_rejected.tsv`, `build/3b_rejected.tsv`, or `build/7_rejected.tsv`
  with a reason.
- `sources` — comma-joined source names, each a key of `SOURCE_LICENCE`
  (`lib.ts`): its licence and credit. See Attributions.

### build/ — Intermediate Stage Outputs

Caches for per-stage resumption. Key files:

- `1_skills.tsv` — post-parse, post-dedupe skill list (id, title, description,
  sources, tags). `1_stats.json` — its per-source counts.
- `1n_rejected.tsv` — each source item that stage list drops (`ref, reason`):
  scaffolding-type, no-text, and so on. `7_rejected.tsv` — the same for stage
  finalize: `class-area`, `class-other`. `3b_rejected.tsv` — the same for stage
  dedupe: `claude-refused`.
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
  `same`, `child`, `none`, `refused`, and `topic` (an ESCO ref and its O\*NET
  element).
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
  each dependent, and drops each edge to it. An ESCO row stays and keeps its own
  prereqs, unless it is a skill group.
- `5e_concepts.tsv.gz` — core concepts of each job skill:
  `skill<TAB>hash ref,ref` or `skill<TAB>hash none`, most needed first. `hash`
  is the prompt's. Git tracks it with the paid caches.
- `6_edges.tsv` — post-processed DAG edges (skill_id, prereq_id, source),
  transitively reduced: no edge is implied by a path of other edges. `source`
  names the step that wrote the edge: a seed source, `pick`, `snap`, or
  `concept`.
- `8_prereq_sample.tsv` — `id, sources`: each skill that a graded pair of stage
  status names, and the sources of those pairs (`PREREQ_SAMPLE`, `lib.ts`).
  Stage status writes it; stage prereq asks these skills first.
- `status.json` — stage `status`'s grades, its start time, and the mtime and
  size of each file it graded. `deno task status` reads it.

## Parked sources

Rows come from ESCO, O\*NET, and Learning Commons only (decision, 10 Dec;
Lightcast and Khan left on 12 Dec). The seeds of foundations and Learning
Commons coherence stay as evidence, and hand gold stays as an eval; AL-CPL,
Metacademy, courses, and Khan left as seeds, and LectureBank as an eval, the
same day.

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
  stopping. Then a condition grades an eval that no row can reach.
- NOTE: Park the Junyi crowd pairs as an eval (22 Dec). Alternative: keep them.
  Of 1,954 pairs, 136 resolved and 5 named an edge, so precision rested on 5
  edges.

| Source                          | Commit     | Paths                                                                                                                       |
| ------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| CSP                             | `e240a25b` | `data/csp build/1h_csp_english.tsv build/1i_csp_translate.tsv`                                                              |
| Skills England                  | `e240a25b` | `data/skillsengland`                                                                                                        |
| OpenSALT                        | `e240a25b` | `data/opensalt build/1e_opensalt_desc.tsv`                                                                                  |
| BNCC                            | `e240a25b` | `data/bncc build/1g_bncc_translate.tsv`                                                                                     |
| Oak rows                        | `e240a25b` | `data/oak`                                                                                                                  |
| Oak threads                     | `38d8d0a2` | `data/oak build/1f_oak_thread.tsv`                                                                                          |
| DigComp                         | `e240a25b` | `data/digcomp`                                                                                                              |
| Cert Atlas                      | `e240a25b` | `data/certatlas build/3g_certatlas_map.tsv.gz`                                                                              |
| Lightcast                       | `ed2d34ad` | `data/lightcast data/_gold_lightcast.tsv data/_gold_lightcast_sample.tsv build/1b_infill.tsv build/3e_lightcast_map.tsv.gz` |
| AL-CPL                          | `e14b7475` | `data/al-cpl`                                                                                                               |
| Metacademy                      | `e14b7475` | `data/metacademy`                                                                                                           |
| Courses                         | `e14b7475` | `data/courses`                                                                                                              |
| Khan                            | `7a4fa2bd` | `data/khanacademy`                                                                                                          |
| Unread ESCO and O\*NET files    | `060db99a` | `data/esco data/onet`                                                                                                       |
| O\*NET tasks, tools, other tech | `c82c55e5` | `data/onet build/3c_onet_map.tsv.gz`                                                                                        |
| State standards                 | `c82c55e5` | `data/learningcommons`                                                                                                      |
| LectureBank                     | `7a4fa2bd` | none: git never held it, because it states no licence. `data/download.ts` of that commit clones it.                         |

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
  carry official grades, a candidate or a named prereq starts no later than its
  skill. The prompt bars a candidate that needs the skill or is a harder form of
  it, and a pair picked both ways loses both picks. Alternative: the old
  easier-than rule (lower band, or the same band within `RAW_DELTA`), the chain
  lift, and `LIFT_CAP`. They tied content edges to school placement.
- NOTE: The school layer holds one national set per subject, not every state's
  standards. Alternative: all states. They restate one skill 50 times.
- NOTE: Each edge joins two skills of one kind, job or school, and two standards
  of one subject; only a core concept or an expert seed crosses (`sameKind`). A
  foundation row has no subject, so a science standard can need `percentages`.
  Alternative: keep every pick. One link from mathematics to reading brings most
  of the reading standards into each path above it.
- NOTE: A job skill reaches school through core concepts (`data/_concepts.tsv`):
  a hand-written list, each concept on the row that teaches it, shown whole to
  Claude. Alternative: Claude picks 1 to 3 standards from those nearest the
  skill by embedding. In a judged sample 43% of those links were right, against
  67% from the list. The list costs upkeep: each ref must sit on a row, or stage
  `prereq` stops.
- NOTE: `data/_wrong_edges.tsv` holds model edges that Claude judged wrong by
  hand, and stage `postproc` drops them. One wrong edge near the root sits under
  most job skills ("Read engineering drawings" ← "Engineering principles"), so
  the list covers the edges of most reach, not a random sample. Alternative: a
  model that checks every edge (NOTE at `WRONG_EDGES`, `lib.ts`).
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

### The skill library

`decompose/library.json` holds testable skills, apart from the pipeline above. A
skill is a function from things to things:

```json
{
  "id": "crosscut",
  "title": "Saw a board to a line across the grain",
  "for": { "L": [50, 1200] },
  "given": {
    "board": { "wide_mm": [20, 200], "thick_mm": [10, 50] },
    "line": { "on": "board", "at_mm": "L±0.5" }
  },
  "with": { "saw": {} },
  "makes": { "board": { "long_mm": "L±1", "end_gap_mm": [0, 1] } },
  "keeps": {
    "board": ["wide_mm", "thick_mm", "face_gap_mm", "edge_gap_mm", "surface"]
  },
  "costs": { "success": 0.9, "minutes": 3 },
  "practice_minutes": 180
}
```

- `given` is gone afterwards, and only what `makes` names is there. Flour is not
  in a dough's `makes`, so it is used up. A sawn board is a new board: `keeps`
  names the properties that it carries over, and `"rest"` means all of them.
- `with` is needed and comes back unchanged: a saw, or a board that gets a line.
  In a whole skill, it ends with the properties that it started with, and holds
  only what its `makes` puts there.
- `on` puts a thing on another. It goes when the other does: planing a board
  takes its line off.
- `count`, `g`, and `mm` are amounts: a skill takes its share and leaves the
  rest. On a thing with a count of 2, a skill runs twice, and it needs two of
  each other thing that it uses up, unless that one names an amount. A `count`
  is a whole number, and `g` and `mm` are for each piece. A thing with `g` or
  `mm` never also states its full weight or length, since what is left of it
  would keep that.
- `for` lists sizes, and the skill works for each one in the range. A size can
  be copied, or sit in a simple sum: `"L"`, `"L±1"`, `"L±2%"`, `"0.7*F+20"`. An
  examiner picks a new size for each trial. A harder formula is a skill of its
  own, such as working out a cut list.
- A number is exact, or a range: `[lowest, highest]`, with `null` for an open
  end. Use a number for anything that there can be more or less of; "none" is 0.
  An output fits a given that asks for the same or looser. A list of words means
  any one of them.
- `<property>_age_min` is the time since a skill set that property.
- `things` lists each thing, property, and word; no skill uses another.
  `"leg": "board"` makes a leg a kind of board, so each skill that needs a board
  works on a leg, and a skill that makes a board does not make a leg. A noun of
  one capital letter is any thing with the named properties: one `unclamp`
  serves a panel, a frame, and a joint.
- A borrowed thing is named for what it does, and a property says what the step
  needs of it. A colander and a cheesecloth are both a `strainer`, with
  `hole_mm` up to 5 or up to 0.2, and a spade and a garden fork are both a
  `digging_tool`. Give it a property only where a wrong one would fail the test
  or hurt somebody: a scanner that finds only studs leaves a cable in the wall,
  so `scanner` says what it `finds`. Two things stay apart when one skill needs
  both at once and they differ, such as a `knife` and a `saw`.
- A tool that one trade uses has no noun of its own: it is in `tools`,
  `kitchen_tools`, `care_tools`, or `lab_tools`, what it reads is on a `meter`,
  and the papers that a task hands over are its `brief`. The step's title or a
  tip names the tool. NOTE: The list of a whole skill then says `tools`, and not
  which. Alternative: a noun for each, such as `hoof_pick`. It gave hundreds of
  things that one skill used. Keep a noun where another step could wrongly do
  with any tool: `sharpen-with-guide` needs a `honing_guide`, or each skill with
  a plane finds a guide that nobody brought.
- What a step makes of a material is a state of that material: cracked eggs are
  `eggs` with `shell_bits`, a mitred rail is a `frame` not yet glued, and
  steamed milk is `milk` with a `temp_c`.
- `questions` are the sheet, cards, stories, or figures that the examiner picks
  to fit the title, as `texts` are for reading. NOTE: One thing for all of them.
  Alternative: a thing for each kind, such as `chance_stories` and
  `percent_stories`. It gave each step a noun of its own and repeated its title.
- Maths tools come as three sets: `drawing_tools` are a ruler, a protractor, a
  compass, and graph and tracing paper, `counters` are small things, bundles of
  sticks, and blocks to count (`sticks` are to build with), and `chance_tools`
  are dice, a cup, and random digits. A step that bars one of them says so in
  its title.
- NOTE: The learner brings a clean one that suits the trade, and no check sees
  it. Alternative: a property such as `food_safe` on each. It costs a property
  in most steps, and a step may name only a few.
- An act that several trades share is one step for any thing, hooked on a state
  that each trade sets: a shelf, a door, and a stool each get `fixing` "marked",
  and then one `drill-pilots` and one `drive-screws` serve all three. Share it
  only where the same test passes in each trade. Wall filler dries in an hour
  and plasterboard filler in a day, so they keep two sanding steps.
- The state can carry a number. A basket, a hook, and a stool each start with
  `holds_g` 0, a load not tried yet, and `hold-a-load` takes its size from the
  goal: 3, 10, or 120 kg. A thing holds a load when it carries it for a minute
  with nothing cracked, bent, or pulled loose. When two trades disagree on the
  order or on a limit, the shared step takes the stricter one.
- Where the end does not show whether a step was done, its count starts at 1 or
  more, never at 0: a wall starts with `lines_unmarked` 1 to 5, and minutes with
  `unagreed_lines` 1 or more. From 0, a learner who skips the step meets the
  goal.
- A licence is mostly a few duties that many trades share, so each duty is one
  property with one step that changes it: `inspect-by-list` brings
  `unchecked_points` to 0 on a drone, a truck, a dive kit, a sprayer, or a
  delivery, `read-it-back` does it to `unagreed_lines`, `log-the-work` to
  `unlogged`, `label-it` to `unlabelled`, and `shut-off-area` turns an open
  `area` shut. The checklist, the logbook, and the rule book are borrowed, so
  the step stays the same when a rule changes.
- `put-on-gear` turns `gear` from not `worn` to `worn`, and
  `take-off-dirty-gear` takes it off with nothing dirty on the skin. `gear`
  comes with sound spares for the damaged pieces. One `reference_book` serves
  each trade, for its rules and its tables, and the title says which ones count.
- A patient, a guest, and a swimmer in trouble are each a `person`, and a
  `condition` says why they need somebody, such as `fainted` or
  `cannot stand alone`. A skill moves their `state` on. NOTE: Alternative: a
  noun for each, such as `patient`. Then one act on a person, such as rolling
  them, needs a copy for each noun.
- Whoever needs a skill to help you, or stands guard, is a `helper`, and `can`
  says which, such as `belay` or `guard`. Anybody else who lends a hand, such as
  a spotter, is a `person`. A `helper` with `called` "yes" is the ambulance on
  its way. NOTE: The call is a state of the helper. Alternative: a state of the
  person who fainted. Then the presses wait until the call ends.
- A `manikin` stands in for a person where the real act would hurt one, and
  `age` says whether it is an adult or a baby. NOTE: Alternative: a `person`
  with a mark for "not real". Then a step for the manikin could be done to
  somebody.
- A `supervisor` is trained to step in when something goes wrong: an instructor
  or a lifeguard. NOTE: It is a thing of its own. Alternative: a word of `can`.
  Then three helpers and an instructor become three instructors.
- A thing has a plain noun, and what is true of it now is a property. A dull
  kitchen knife is a `knife` with an `edge`, and judged arguments are
  `arguments` with `missed` at 0. NOTE: Keep a second word only where the plain
  noun already means something else, as `functions` in maths and
  `broken_functions` in a program, where both would pass 9 properties, or where
  one skill needs both, as a wall needs a `brick` and a `half_brick`.
  Alternative: always one word. Then a step that mends code could be done to a
  graph.
- A result belongs to the thing that it is about, not to a noun of its own.
  Judged welds are `welds` with `missed` and `false` at 0, not `weld_calls`. A
  drill is an early state of what it leads to where the properties fit: one
  ball, then two, then three are all `juggle` on `you`. Where no thing is at
  hand, paper holds it: `questions` for judged cases, `notes` for what was read
  or worked out, and `plan` for what will be done, with an `about` that says of
  what. Cases that people play, live or on film, are `questions` too, with what
  they are `acting`.
- An activity is a skill, not a thing. It takes something in one state and
  leaves it in another: `breathe-before-you-press` takes a `manikin` whose
  `breath` stopped in water, and its two breaths land on the `lungs`. So there
  is no `resuscitation`, since the `chest` holds the presses.
- What you do with your own body is a state of `you`, one property for each
  activity: `waltz` goes from `alone` to `led` to `danced`, and `dive` from
  `drilled` to `hovered` to `dived`. The titles give the limits, and
  `steps_wrong` counts them. NOTE: Alternative: a thing for each, such as
  `diver` and `lifter`. Then one learner has a name for each sport, and the goal
  of a dance is a thing called a waltz. The cost is that a measure, such as the
  metres swum, is no longer a number of its own and that a new activity ends the
  one before. `you` may have twice the properties of another thing (`LIMITS`),
  since each is a whole activity. A stretch of time, such as a `drive`, `cpr`,
  or `playing` a guitar, stays a thing, because the search adds up its minutes,
  and so does a work that you perform, such as a `song` or a `scene`. `hands`
  stay a thing too: they get wet and dirty while the rest of you does not.
- A trip is a road of states on one thing. A light plane, a drone, and a
  motorcycle are each a `vehicle` that goes from `parked` to `out`, `handled`,
  and back to `parked`; the two that fly also have `emergencies met` before they
  land. A motor boat goes `out` and back, and a truck that is only checked ends
  at `brakes proved`. Each step asks for the state that the step before it
  leaves, so nobody lands before they have met an engine failure. A visit to a
  `tank` does the same.
- What a thing is made from is an early state of it, where one becomes the
  other: `compost` is `laid`, `hot`, and `turned once` before it is `proved`,
  and a `swatch` is `cast on`. NOTE: Two things that lie side by side, such as a
  plug and its fuse, stay two. Alternative: one noun for both. Then a step
  cannot take one without the other.
- Work with people, and a performance, are roads too: a `complaint` is `heard`,
  `settled`, and `noted`, a `table_order` is `taken`, `plated`, `served`, and
  `cleared`, and a `scene` is `marked`, `blocked`, and `played`. The draft, the
  event, and its score are one thing.
- `steps_wrong` stays at 0 all the way along such a road. On a step, it counts
  each limit in its title and tips, such as 30 metres of height. On a whole
  skill, it counts each limit in the titles and tips of its steps. NOTE:
  Alternative: a property for each limit, on things such as `air_drill` and
  `landing`. It shows which limit failed, but each trip then needs nouns of its
  own.
- Two results stay apart when a limit on one is false for the other. The long
  swim bars the back, and the brick has to be carried on it, so its result is on
  the `dive_brick` and not on `you`.
- NOTE: Two steps wait for each other when one writes on a thing that the other
  uses. Alternative: a noun for each result. It lets them overlap, which
  shortens "at least" for a few skills, and costs a noun for each.
- A new count takes one of these names: `cases` met, `missed` and left out,
  `false` alarms, and `wrong` answers. A second count on one thing says what it
  counts, as `symbols_wrong` does on `welds`, and so does one that a learner
  could miss, as `zeros_unsafe` does on a dose.
- One measure has one name, whatever it measures: `off_mm` is how far off,
  `gap_mm` a gap, `took_s` the time that it took, `call_delay_s` the time until
  a call, `moved_m` how far somebody swam, drove, or walked, `done` how many
  turns, and `long_mm`, `wide_mm`, `high_mm`, `deep_mm`, and `thick_mm` the
  size. In a new name, the noun comes first and the verdict last, as in
  `hazards_missed`.
- A property keeps its noun where the short name would say something else, or
  would not tell a learner what can hurt somebody: a tank has `air_bad`, not
  `bad`, and a trailer has `lines_crossed` for its brake lines, not
  `lines_touched`. It also keeps it where the thing has two of that measure.
  NOTE: Two measures on one thing stay apart, even two that are both 0.
  Alternative: one count for both. It hides which of them failed. A trip is the
  exception, above.
- NOTE: At most eight subjects for each `about`. Alternative: no limit on it.
  One `questions` with forty subjects hides forty nouns in a word list. At the
  limit, look for the thing that the result is about.
- NOTE: A limit that a law sets is a number in `makes`, such as a `line_gap_m`
  of 6.1 or more between a crane and a power line. Alternative: only "inside the
  rules". It cannot be graded without the rule book, and a learner does not see
  what to hold. A number that changes each year, such as a tax rate, stays in
  the borrowed guide. Where a law sets many limits at once, as driving hours do,
  the title names them and `over_limit` counts each break.
- `core_faults` counts each core in the wrong terminal, loose, or trapped.
- `tells` replaces `makes` in a skill that finds a value out and changes
  nothing.
- A goal states each result that a bad attempt could miss, since a list that is
  empty has no wrong lines: `"missed": 0` beside `"wrong": 0`. A title adds no
  test, except through `missed`, `parts_missing`, and `steps_wrong`, which count
  what it names; `steps_wrong` counts the limits in the tips too. On a car,
  `conflicts` counts each time that another road user has to brake or swerve, or
  that the driver breaks a traffic law, other than speed and distance, which
  have limits of their own. A `road` with a marked course has a light, sign, or
  junction for each minute.
- A result that nobody can see at the end needs a property that lasts to the
  goal, or a learner skips its step: `roots` stay `loose` on a planted tree, and
  a changed wheel has `unsafe_moves` 0. No check finds this one either. An
  unsafe move is a car raised with no chocks or handbrake, a nut loosened in the
  air, or a body part under the car. At a lathe it is a measurement while the
  spindle turns or an arm over the chuck, and in lino a hand in front of the
  blade. On a tree it is an unsteady ladder, with a trailer an unhitching before
  the chocks, and with acid a pipette in the mouth. With any blade it is a body
  part in the path of the cut, at a forge gas opened before the flame or steel
  picked up untested, and with a horse a rope round the hand or a stand behind
  its legs. With a pesticide it is bare skin or a face over the concentrate, a
  drop spilled, a hose in the tank, rinse water poured away, an empty bottle not
  rinsed three times or not punched, or spray clothes washed with others, and
  under a truck a brake left off or an engine left on. A dirty move is an
  unwashed hand, a bare hand that wipes a site or puts a needle in, a used glove
  on a clean wound, or an old dressing left out of its bag.
- A skill that lasts, such as watching the road, makes a stretch of time: a
  thing with `min` minutes, what has to be there, and a limit on each mistake.
  Nobody interrupts a route: a hazard that the driver misses is one mistake.

  ```json
  "makes": {
    "drive": {
      "min": "T",
      "hazards_met": ["0.5*T", null],
      "hazards_missed": 0,
      "hazards_false": [0, "0.1*T"],
      "lines_touched": [0, "0.1*T"]
    }
  },
  "costs": { "success": 0.85, "per_min": 10 }
  ```

  - `_met`, `_missed`, and `_false` go together: nobody misses a hazard on an
    empty road, and a driver who brakes for each shadow misses none. A hazard is
    missed after 1 second with no reaction, and a pan is `unstirred` after 5
    minutes. A danger is what a child does, such as a climb.
  - State the work too when a learner could sit still: a parked car touches no
    line, so a drive has `moved_m`. No check finds this one.
  - Each limit grows with `min`, and the chance is for each `per_min` minutes:
    an hour is six stretches of 10 in a row. Where people tire, `for` ends.
  - A stretch is only ever a result. Ten minutes in the lane and then ten at the
    right speed are two stretches, and do not make one with both.
  - A skill with several mistakes to avoid needs smaller ones that avoid some of
    them, for as long and as well. `library.ts` finds these parts by their words
    and adds their practice. They are no steps of a route.
- A skill with no `costs` is whole, and names its `field`, one of `FIELDS`
  (`library.ts`), for the map. `library.ts` finds its steps, a route for each
  case of its given, and the amounts that it uses.
- A step waits only for the steps that it needs, so a route is a graph, and two
  times come with it: all the work, and the soonest that it can be over. Nobody
  writes down that pasta can cook while a sauce simmers. An age holds between
  the two steps that it links: the pasta is fresh when it is served, however
  long the sauce took. A route does not check for a third hand; how well a
  learner overlaps the steps is part of the whole skill, and its trials test it.
- A whole skill is also one step of a bigger one below it in the file, where its
  given and output fit; nobody declares that. The first thing in `makes` is what
  it is for. So a roast dinner is a chicken, a tray of potatoes, a pan of
  carrots, and the few steps between them. Its small steps count only where the
  big one does not fit. The bigger skill knows when each thing comes free: an
  oven is free when the pie is out, before it is cut.
- `covers` lists the Common Core standards that a learner who passes the skill
  has met in full: maths, and literacy, which is reading (`RL`, `RI`), writing
  (`W`), and speaking (`SL`). `library.ts` prints how many it covers of each,
  and `library_test.ts` fails below 80%. Claim a standard only when the title
  states each thing that it asks and `makes` counts each failure at it.
- NOTE: A language is a borrowed thing, so one skill serves English and Korean.
  `texts` are texts that the learner has not seen, in the language that the
  examiner picks. The learner reads a work of over ten pages before the test
  starts, except where the skill is to read it. A `helper` who can
  `speak natively` judges what the learner writes or says. Alternative: a copy
  of each skill for each language. Spelling and grammar need that; finding the
  main point of a text does not.
- The examiner plants what a learner could miss with nobody the wiser: an
  unclear remark for a learner to ask about, a false step for `planted_missed`,
  a find that changes the question for `scope_misjudged`.
- Reading, writing, and talk are a few core things, each named for what it does
  and not for its form. The whole part of `for_age` is the level: 8, 11, 14, or
  18, the age of the native speakers that a work, or a result about one, is made
  for.
  - To understand a work is to answer: what does it say, with the lines that
    prove it (`quotes`), what does it come to and what leads to what in it
    (`meaning`), what do its words, build, teller, and pictures do (`craft`),
    how is it like another (`text_pairs`), and does it hold (`arguments`). A
    learner reads `books` with no help, and hears `lectures`. A story and a text
    of real life get the same questions, so one skill tests both.
  - To make a work is to win a reader over or to make a thing clear (`essay`),
    or to have somebody live through it (`story`). `speech` says any of them
    aloud, in a `register` that fits, `book_review` argues about a work,
    `evidence` and `research` find what to say, and `draft` and `publication`
    bring it to its readers. A `discussion` ends in `views`.
  - `meaning`, `craft`, and `essay` are strands with steps, as in maths: `craft`
    with `for_age` 11 is word choice, 11.1 form, 11.2 the teller, and 11.3
    pictures and film. NOTE: One road for each. Alternative: a thing for each
    step, such as `word_effects`. It gave eight nouns to three ideas that one
    lesson takes together. The road costs overlap, and one reader could not do
    two of its steps at once anyway.
  - The faults share their names too. `missed` counts each thing that the title
    asks for and that is not there or too few, and `details_missed` the small
    ones that a good reader may miss. `wrong` is what the text does not bear
    out, `unproved` a claim with no line that shows it, and `unbacked` a point
    of your own with no true and fitting support. `unlinked` is a part out of
    order or with no link, `unclear` a line that the reader or listener does not
    follow, and `parts_missing` each part of a piece that the title names, or an
    amount of them that falls short, such as three kinds of link where it asks
    for four. `misjudged` is a choice that does not suit the task, the purpose,
    or the reader, and `weak_parts_left` a part that fails them and that nobody
    mended.
- Maths is a few strands: `numbers`, `sums`, `products`, `fractions`, `ratios`,
  `measures`, `shapes`, `areas`, `grid_points`, `data`, `probability`,
  `expressions`, `equations`, `functions`, `vectors`, `proofs`, and
  `word_problems`, which turn a real question into maths and solve it.
  - A step moves its strand on. The whole part of `for_age` is the school age,
    and the decimal is the place in that year: `numbers` with `for_age` 8.3 is
    the third step at age 8. Its number promises each step before it.
  - `tasks` is how many the learner does, and the title states each other
    amount. `wrong` counts wrong answers, `working_wrong` a wrong way, reason,
    drawing, or check, and `missed` what the title asks for and that is not
    there.
- NOTE: The steps of a strand are one line, in the order that a school year
  takes them. Alternative: a thing for each result, such as `fitted_line` and
  `two_way_table`, which lets a learner skip a step that the next one does not
  need. It cost about 300 things that two or three skills used, and it hid that
  they are one road.
- NOTE: A drill is an early step of what it builds: beats, signs, and words come
  before `recital` at 8, and the facts found in a book before `evidence`.
  Alternative: a `sound_drill` and a `word_drill`. They name the exercise and
  not what it is for.
- NOTE: A level grows from the one below it: `argue-a-claim` takes an `essay`
  with `for_age` 11.1 and makes one with 14. Alternative: a thing for each level
  and form, such as `opinion_piece` and `claim_essay`. It gave one idea four
  names and hid that they are one road.
- One thing at two stages has one name, and its state says how far it is: milk
  in the pail and milk in the jar are both `goat_milk`, with `hairs` 0 once it
  is strained.
- `working_wrong` counts a missing answer as a wrong one, so nobody passes in
  silence.
- A drill has a test of its own, such as the times tables, a step of `products`:
  fifty cards, at most two wrong, 4 seconds each. A later step of another strand
  borrows it in `with`. A drill that another whole skill teaches sits in the
  `with` of this one, so a route starts there and not at counting to 20.
- NOTE: A given is out of scope: no skill needs the skill that made it. So flour
  to bread is harder than flour to dough and than dough to bread. Alternative:
  need the makers of each given. Then every path runs back to raw materials.
- NOTE: `tips` say how; the output says what passes, and its `steps_wrong`
  counts each limit that a tip gives. No program reads a tip. Alternative: test
  the technique. It fails a learner whose result is right.

## TODO

- TODO: You look up a skill of any trade and get steps that you can test, down
  to elementary ones. `decompose/library.json` holds the first ones, and
  `deno run --allow-read decompose/library.ts` prints their steps.
  1. This replaces the graph that the items below improve. Assume that the old
     scripts go, and that their data sources stay for two jobs: to find skills
     worth writing, and to grade the library. Decide how each source does either
     before you delete a script. `research.md`, "Skill and qualification
     sources", lists the outside sources: start with Ofqual and Korea NCS for
     names, and "Open tests by occupation" there for what passes.
  2. Agree on the words of a trade before anyone writes its skills. In a trial,
     one author wrote 5 whole carpentry skills and another 26 atomic ones,
     blind: 0 of 5 had a route, then 2 of 5 once one author's words were
     translated and the tools listed. The other 3 lacked skills that nobody had
     written.
  3. `moves`, `library.ts`, tries the middle of the size that a step needs and
     the size at the start, and never resizes with one skill twice. So it can
     report "no route" where an uneven size fits, or miss a quicker one. Fix it
     when a real skill needs it.
  4. The numbers (chance, minutes, practice, tolerances) are Claude's guesses.
     Someone who knows the trade checks them; blood, wiring, and driving come
     first.
  5. Practice is hands-on minutes until a learner who already passes its
     subskills passes 3 of 3 fresh trials the next day. Under 10 minutes is
     elementary. Open: the floor, since counting to 20 takes a child months.
  6. A tip that learners get stuck on, and that a test can grade, becomes a
     skill. A skill that keeps failing after practice has a case that nobody
     named.
  7. Split a judgement ("a good essay") into countable defects, each with a
     limit, plus what must be there, since a blank page has no defects.
  8. Two steps that both need the hands in the same last minute still make a
     route, such as carving a chicken while the gravy thickens. Mark it only
     when learners fail a whole skill whose steps they all pass.
  9. The chance of a stretch assumes that nobody tires. Holding a plank for 2
     minutes is far harder than twice 1 minute. Find numbers before a curve.
  10. A step that is a whole skill needs all its things from its first minute,
      so nobody seasons the chicken while the oven warms. State when it first
      needs each one, as `outs` states when it is free.
  11. A whole skill whose size is only in its given is never a step, since a
      size comes from what a step makes. Solve it from the start too, in
      `moves`.
  12. The rows of class task in `5d_testable.tsv.gz` are candidates; many are
      too vague to test.
  13. Each `covers` claim passed one blind judge, Claude Sonnet, who saw the
      full text of the standard. Judge a claim again when its skill changes. For
      the standards without a skill, print `missing` of `coverage`,
      `library.ts`; most have a skill that tests all but one thing they ask.
  14. NOTE: Links between school skills say "usually taught before", not
      "needed". In a trial without the model-made ones, the median job path fell
      from 287 skills to 71 and unrelated topics from 44 to 4 of 230; needed
      topics fell from 59 to 57 of 70. Keep steps apart from teaching order.
- TODO: You build skill-tree from an ESCO spine: O\*NET maps onto it, and the
  education sources hang below it. Evals come first.
  1. NOTE: Rebuild in place, one stage at a time, and delete each old stage when
     its replacement passes the evals. Alternative: delete the old pipeline now.
     It loses the baseline that the new build must beat.
  2. The evals are the conditions of `stageStatus`, `pipeline.ts`. The grades in
     `build/status.json` (`deno task status`) are the baseline that each step
     below must beat.
  3. Prereqs between rows: reuse stage `prereq` on the new rows, then delete the
     old stages that lost.
- TODO: A median job skill needs at most 60 prereqs. `deno task status` prints
  the median. Most of a path is school rows below one or two core concepts.
  1. List the model edges that lie under the most job skills, by how many
     prereqs each one alone adds to a path. Judge them by their titles, and add
     the wrong ones to `data/_wrong_edges.tsv`. Expect less from the next round:
     the largest edges are judged. A cut stands only when a second, blind judge
     does not call the edge right.
  2. NOTE: Do not drop the named prereqs between standards. It halves the path,
     but fewer held-out pairs become paths.
- TODO: Claude's core-concept links are right 4 times in 5. In judged samples 67
  of 100 and 87 of 121 were: office and planning skills take arithmetic they do
  not need ("Arrange equipment repairs" took coins and bills).
  1. NOTE: Two stricter prompts did not clearly win on 90 skills. One was right
     82% of the time but found 40% of the needed concepts, against 72% and 64%
     now; the other was no better. A second prompt that checks the first one's
     links lost 45% of the right ones. Haiku with thinking is untested: it costs
     about $3 over every job skill.
- TODO: You look up "video editing", "Python", or "punctuation" and get a skill
  with a path. `deno task status` prints the names of `data/_famous.tsv` that
  match no skill or have no prereq.
  1. Add the names that no row holds ("welding", "cooking", "drawing") as rows
     that need the ESCO skills under them, as a school subject needs its
     standards. "Punctuation" needs a list of standards: its Common Core strand
     is mostly spelling and capital letters.
  2. Give the natural languages (English, Spanish) a path. No cache holds a
     prereq for them.
- TODO: Two rows of `1_skills.tsv` never share a summary title. About 700 titles
  sit on two or more rows.
  1. Ask those summaries again with the other row's statement in the prompt. It
     costs cents, but each new title is a new id: the row loses its cached names
     and picks, and those ask again.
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
- TODO: The library's kitchen `minutes` match measured times.
  1. Match kitchen skills to CaptainCook4D steps
     (`github.com/CaptainCook4D/annotations`, MIT,
     `annotation_csv/step_annotations.csv`; drop rows with a negative time).
  2. Replace each guess that falls outside the measured range with the median of
     the clean runs.
- TODO: Read the limits in Korea's practical test papers for the jobs that no
  open test covers (`research.md`, "Open tests by occupation").
  1. List them at `q-net.or.kr/cst006.do?id=cst00601s01&brdId=Q006&code=1204`,
     which takes `page`, `schType=T`, and `schText=<trade>`. Read, do not copy:
     nearly every paper bars it.
  2. Set each skill's own limit tighter than the paper's, which only
     disqualifies.
  3. Skip the NCS criteria (수행준거). Their host `ncs.go.kr` refuses
     connections from here, and a sample of 418 elements held no work limit.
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
