# skill-tree

Aggregates open datasets into a unified skill prerequisite graph.

## Setup

```sh
git config core.hooksPath .githooks  # pre-commit runs gitleaks, shellcheck, check, test; pre-push runs deno audit
```

## Run

```sh
deno run -A pipeline.ts            # all stages, then status
deno run -A pipeline.ts seed-edges # one stage
deno task check                    # fmt, lint, typecheck
deno task test                     # runs stage list for real, in seconds
deno task status                   # prints the grades of the last build; exits 1 on a failing condition
sh chain.sh prereq                 # that stage, then every later one except trees (load .env first for enrich and prereq)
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

Stages, in order: `list` → `enrich` → `trees` → `embed` → `tag` → `dedupe` →
`seed-edges` → `difficulty` → `prereq` → `snap` → `postproc` → `finalize` →
`status`. `pipeline.ts` dispatches them; `sources.ts`, `graph.ts`, and
`prereq.ts` hold them; `lib.ts` holds what they share.

Final output: `skills.tsv`
(`id title display_title description difficulty prereqs occupations topics grade_start grade_end sources`).
Per-stage caches live in `build/`.

Requires a local Ollama at `localhost:11434` with `nomic-embed-text`
(embeddings), and `ANTHROPIC_API_KEY` for stages `enrich` and `prereq`, which
generate text with Claude Haiku 5.5 through the Batches API. `SKIP_LLM=1` makes
stages `prereq` and `snap` reuse their caches, less the stale rows (see
`claude.md`).

The dataset catalog, schemas, and stage details follow the Attributions.

## Attributions

Common Standards Project (`data/csp/`): each standard set states its own licence
in its `license` field. Both licences require credit to the rights holder, a
link to the licence, and a note of changes.

- CC BY 4.0 US (http://creativecommons.org/licenses/by/4.0/us/): most sets,
  mainly Common Curriculum, Inc.
- CC BY 3.0 US (http://creativecommons.org/licenses/by/3.0/us/): sets of
  Desire2Learn Incorporated (D2L Corporation).
- No licence stated: some sets, with the rights holder only. Run
  `gzip -dc data/csp/<setId>.json.gz | jq .data.license` to read one.

A skill that merges a CSP and an OpenSALT standard of one code keeps both
sources, so both credits apply.

Oak National Academy (`data/oak/`): Open Government Licence v3.0
(https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3).
Credit: "Contains Oak National Academy curriculum data, licensed under the Open
Government Licence v3.0."

Skills England (`data/skillsengland/`): every product built on this data must
show the Skills England logo and this statement:

> © Skills England 2025 This information is licensed under the Open Government
> Licence
> https://www.nationalarchives.gov.uk/doc/open-government-licence/version/3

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

OpenSALT (`data/opensalt/`): most frameworks state no licence. Run
`jq .CFDocument.licenseURI data/opensalt/<id>.json` to read one. Rights stay
with the publisher of each framework.

Lightcast Open Skills (`data/lightcast/`): Lightcast Open Terms of Use v2.0
(https://legal.lightcast.io/lightcast-legal/open-terms-of-use). It allows
non-commercial copying, redistribution, and derived works; commercial use needs
a written contract with Lightcast. Its skill descriptions come from Wikipedia
under CC BY-SA 3.0 (https://lightcast.io/open-skills/faqs).

> Skills data from the Lightcast Open Skills taxonomy
> (https://lightcast.io/open-skills), used under the Lightcast Open Terms of Use
> (https://legal.lightcast.io/lightcast-legal/open-terms-of-use). skill-tree has
> modified this data: it merges, renames, and summarizes skills. Lightcast does
> not endorse this use or these changes.

Khan Academy Math Prerequisite Graph (`data/khanacademy/`): the community data
map (a Google Sheet) states no licence (TODO below). It is parked: no stage
reads it. `SOURCE_LICENCE` credits the data map and Khan Academy.

AL-CPL (`data/al-cpl/`): CC BY-NC-SA 4.0
(http://creativecommons.org/licenses/by-nc-sa/4.0/). It is parked: no stage
reads it. If it returns, its pairs become prereq edges of `skills.tsv`, and
`skills.tsv` becomes non-commercial and share-alike. Cite Liang et al. 2018,
"Investigating Active Learning for Concept Prerequisite Learning", Proc. EAAI.

The `sources` column of `skills.tsv` names the sources of each skill.
`SOURCE_LICENCE` (`lib.ts`) gives one line per source, and BNCC, DigComp,
CertAtlas, and Learning Commons state their licences under Datasets.

Both crawls need a key in `.env`: `OAK_API_KEY` and `DWP_OCC_API_KEY`. Git
tracks the raw API bodies, so stage `list` needs no key.

## Datasets

All data lives in `data/`. Schemas below.

### data/esco/ — European Skills/Occupations (CSV)

EU taxonomy of skills linked to occupations. Key files:

- **skills_en.csv** —
  `conceptType, conceptUri, skillType, reuseLevel, preferredLabel, altLabels, hiddenLabels, status, modifiedDate, scopeNote, definition, inScheme, description`
- **occupations_en.csv** —
  `conceptType, conceptUri, iscoGroup, preferredLabel, altLabels, hiddenLabels, status, modifiedDate, regulatedProfessionNote, scopeNote, definition, inScheme, description, code, naceCode`
- **occupationSkillRelations_en.csv** (largest) —
  `occupationUri, occupationLabel, relationType, skillType, skillUri, skillLabel`.
  relationType is "essential" or "optional"; skillType is "knowledge" or
  "skill/competence"
- **skillSkillRelations_en.csv** —
  `originalSkillUri, originalSkillType, relationType, relatedSkillType, relatedSkillUri`.
  Inter-skill relationships (optional, prerequisite)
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
- **Work Activities.txt** (largest) — activity ratings
- **Task Statements.txt** —
  `O*NET-SOC Code, Task ID, Task, Task Type, Incumbents Responding, Date, Domain Source`
- **Task Ratings.txt** — frequency/importance ratings per task
- **Technology Skills.txt** — specific tools/software per occupation
- **Education, Training, and Experience.txt** — requirements
- **Interests.txt** — RIASEC codes

### data/lightcast/ — Lightcast Open Skills

**skills.json** — Array of skill objects:

```json
{
  "id": "KS126XS6CQCFGC3NG79X",
  "infoUrl": "https://skills.emsidata.com/skills/...",
  "name": ".NET Assemblies",
  "type": { "id": "ST1", "name": "Specialized Skill" }
}
```

Top-level also has `attributions` array.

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

**article_categories_en.ttl.bz2** (gitignored) — maps Wikipedia articles to
categories via `dcterms:subject`. URI pattern:
`http://dbpedia.org/resource/{Article_Name}` →
`http://dbpedia.org/resource/Category:{Category_Name}`

### data/al-cpl/ — Expert Prerequisite Pairs

Parked (Parked sources): no stage reads it. From
github.com/harrylclc/AL-CPL-dataset. Expert-labeled concept prerequisite pairs
across 4 domains: Data Mining, Geometry, Physics, Precalculus. CC BY-NC-SA 4.0
(its README): non-commercial and share-alike.

- **data/*.pairs** — all concept pairs considered: `ConceptA,ConceptB`
  (Wikipedia article titles)
- **data/*.preqs** — confirmed prerequisite pairs: `Target,Prerequisite`. The
  second column is a prerequisite of the first (subset of .pairs where experts
  agreed).
- **features/** — precomputed features for prerequisite prediction models

### data/metacademy/ — ML/AI Concept Prerequisite Graph

Parked (Parked sources): no stage reads it.
**Metacademy-prerequisite-pairs-transformed-to-wikipedia.csv** — prerequisite
pairs mapped to Wikipedia:
`prereq_wiki_canonical_title preq, MA preq, MA concept, concept_wiki_canonical_title_concept`

### data/courses/ — University Course Prerequisites (CSV, gzipped in git)

Parked (Parked sources): no stage reads it. From
data.mendeley.com/datasets/fs2hvkps7z (CC BY 4.0): catalogs of 13 universities.
`data/download.ts` checks the SHA-256 of each file, then keeps the gzip only.
Uncompressed .csv files are gitignored.

- **courses.csv.gz** — one row per course per edition. The parked reader read
  `dataset, code, title`.
- **prereq_edges.csv.gz** —
  `institution, dataset, edition, source_prereq, target_course, group_index, is_alternative, timing, min_grade`.
  A code means one course only inside its `dataset`. `timing` is `before`,
  `concurrent`, or `before_or_concurrent`; only `before` is a prereq. Rows of
  one OR group (`is_alternative` 1) each make a pair.
- At `e14b7475`, `readCoursePairs` (`lib.ts`) joins codes to titles, strips
  course wrapping with `courseTopic` ("Calculus III for Engineers" →
  "Calculus"), and dedupes by topic pair. A code with no course, two titles, an
  empty title, a code-only title ("CEN 271"), or a wrapper-only topic
  ("Practicum II", `no-topic`), and a pair of one topic ("Calculus I" →
  "Calculus II"), go to `1e_unresolved.tsv` with that reason. Each topic pair
  keeps the direction more institutions give (`minority-order`); a tie drops
  both (`contested-order`).

### data/khanacademy/ — Khan Academy Math Prerequisite Graph (TSV)

Parked (Parked sources): no stage reads it. Community-mapped prerequisite graph
of Khan Academy math exercises, from counting (K) through calculus (AP). Source:
[Google Sheets data map](https://docs.google.com/spreadsheets/d/1YiRwrDAuLx7K2NmPySs1K1GpR7Kxzfk5KjDTxpvP0rM/).

**khandata.tsv** — columns:
`Code, Data Name, Prereq(s), H-Position, V-Position, Display Name, Link to Practice problem`

- `Code` — numeric ID
- `Data Name` — exercise slug (e.g. `counting-out-1-20-objects`)
- `Prereq(s)` — semicolon-separated prerequisite references; mixed numeric Codes
  and Data Name slugs. Some cells run several slugs together with no semicolon,
  and 15 slugs name retired exercises. At `7a4fa2bd`, `readKhan` (`sources.ts`)
  splits a run by greedy longest-prefix match and maps each retired slug through
  `KHAN_ALIAS`. It drops one pair of each of the 2 cycles (`KHAN_CYCLE_DROPS`).
- `H-Position, V-Position` — layout coordinates for visualization (`x` =
  unpositioned)
- `Display Name` — human-readable exercise title
- `root` in Prereq(s) means no prerequisites

### data/digcomp/ — DigComp 3.0 Data Supplement (JSON-LD)

EU digital competence framework for adults, CC BY 4.0. **digcomp3.jsonld** holds
`@graph` nodes of `@type` CompetenceArea (5), Competence (21), ProficiencyLevel,
CompetenceStatement, LearningOutcome, and Glossary. A LearningOutcome has
`description`, `type`, `competence_area_id`, `competence_id`, and
`four_levels_proficiency_name` (Basic, Intermediate, Advanced, Highly advanced).

### data/certatlas/ — Certification Exam Objectives (gzipped JSON, MIT)

From github.com/hans6883/cert-atlas (QuizForge). **exams.json.gz** is one array
that `data/download.ts` slims from the repo's per-exam files:
`{id, name, body, domains: [{name, objectives: [{title, sub: string[]}]}]}`. It
omits `weight_percent` and Microsoft and AWS exams, whose site terms bar reuse.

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

### data/lecturebank/ — LectureBank Expert Prerequisite Pairs (gitignored clone)

Parked (Parked sources): no stage reads it. From
github.com/Yale-LILY/LectureBank. The repo states no licence, so git does not
track the clone; `data/download.ts` clones it (depth 1). All files sit under
`LB-Paper/`:

- **208topics.csv** + **prerequisite_annotation.csv** (LB1),
  **LectureBank2/data/322topics_final.tsv** + **final_new_annotation.csv**
  (LB2), **LectureBankCD/data/{CV,BIO}.topics.tsv** +
  **{CV,BIO}.annotation.csv**.
- An annotation row `A,B,1` means topic A is a prerequisite of topic B. A file
  lists every ordered pair of its topics, so a `0` is a real negative.
- At `7a4fa2bd`, `readLectureBank` (`lib.ts`) reads the four sets. A row that
  names a topic id with no name in its topic file is counted and dropped (LB1
  ids 210 and 211).

### data/junyi/ — Junyi Academy Crowd Prerequisite Ratings (gitignored)

PSLC DataShop dataset 1198 (Chang et al., EDM 2015). The licence bars commercial
use, so git does not track it, and only stage `status` reads it, to grade the
edges against it. A DataShop login downloads it by hand (tab Files).

- **relationship_annotation_training.csv**,
  **relationship_annotation_testing.csv** —
  `Exercise_A, Exercise_B, …, Prerequisite_avg, Prerequisite_raw`: crowd scores
  1–9. `readJunyi` (`lib.ts`) reads Exercise_B as the prereq of Exercise_A and a
  mean over 5 as a positive; an exercise name `addition_2` reads as "addition".
- **junyi_Exercise_table.csv**, **README.txt** — the exercises (Chinese display
  names, Junyi's own prereq links) and the licence.

### data/bncc/ — Brazil's National Curriculum (BNCC, gzipped JSON)

From github.com/bncc-dev/bncc-dados at the commit pinned in `data/download.ts`.
Data CC BY 4.0: credit "bncc.dev (maintained by Profy)" with a link to the repo.
Git tracks the gzips, because jj refuses a new file over 1 MiB.

- **educacao-infantil.json.gz** — `objetivos[]`: `codigo, texto, grupo_etario`.
- **ensino-fundamental.json.gz** — `habilidades[]`: `codigo, texto, anos[]`.
- **ensino-medio.json.gz** — `habilidades[]`: `codigo, texto, area`.
- The code holds grade and subject: `EF67LP08` is grades 6–7, Portuguese.
  `EI01`–`EI03` are age bands to 5 years (grade PK). `EM13` is grades 10–12.
- Stage `enrich` translates each `texto` with Claude into
  `build/1g_bncc_translate.tsv`, keyed by code. Stage `list` throws on a code
  with no translation.

### data/csp/ — Common Standards Project (gzipped JSON, tracked in git)

From api.commonstandardsproject.com/api/v1 (no key). `data/download.ts` writes
each standard set's raw API body to **{setId}.json.gz**. A set has `subject`,
`educationLevels`, `document.publicationStatus`, `jurisdiction`, `license`, and
`standards` keyed by id (`statementNotation`, `description`, `depth`,
`parentId`). Each set states its own licence (CC BY 4.0 US or CC BY 3.0 US);
some state none. Stage `list` reads every set.

### data/oak/ — Oak National Academy (gzipped JSON, tracked in git)

England's school curriculum, KS1–KS4, OGL v3. The API at
open-api.thenational.academy needs `OAK_API_KEY` and allows 1000 calls an hour,
so `data/download.ts` crawls one file at a time and resumes. Raw API bodies:

- **index.json.gz** — `{sequences: {subject: [sequenceSlug]}, units: [slug]}`.
  It is written last, so it marks a finished crawl.
- **sequences/{slug}.json.gz** — `/sequences/{slug}/units`: one block per year,
  holding `units`, `tiers[].units`, or `examSubjects[]` with `units` or `tiers`.
  A unit has `unitOrder`, `unitSlug` or `unitOptions[]`, and `threads[]`.
- **units/{slug}.json.gz** — `/units/{slug}/summary`: `unitTitle`,
  `description`, `year` (England's Year 1–11), `priorKnowledgeRequirements[]`.

### data/skillsengland/ — Skills England Apprenticeship Standards (gzipped JSON)

Occupational maps API, OGL v3; every derived product shows the Skills England
logo and its attribution (readme). Needs `DWP_OCC_API_KEY` (header `X-API-KEY`).

- **index.json.gz** — every `stdCode`, written last.
- **occupations/{stdCode}.json.gz** —
  `/Occupations/{stdCode}?expand=occupation.dutiesKSB`: `name`, `level` (2–7),
  `statusName`, and `knowledges[]`, `skills[]`, `behaviours[]`, each with
  `detail`. Stage `list` reads knowledge and skill statements only.

### data/opensalt/ — OpenSALT Standards Frameworks (CASE JSON)

K-12 standards frameworks from opensalt.net in 1EdTech CASE format. Includes
CCSS Math, NGSS, state standards (Alabama, Georgia, Indiana, Virginia, Oklahoma,
Florida, etc.), plus specialty frameworks (CASEL, 21st Century Skills, AP CS).

**index.json** — list of all frameworks with `identifier` and `title`

**{uuid}.json** — each framework as a CASE package with:

- `CFDocument` — framework metadata
- `CFItems` — individual standards/competencies with GUIDs
- `CFAssociations` — relationships between items (including "precedes"
  prerequisite type)
- `CFDefinitions` — concept/license definitions

## Scripts

### pipeline.ts — Unified Skill Extraction Pipeline

`deno run -A pipeline.ts [stage]` runs one stage, or every stage in order:
`list`, `enrich`, `trees`, `embed`, `tag`, `onet`, `dedupe`, `downward`,
`seed-edges`, `difficulty`, `prereq`, `snap`, `postproc`, `finalize`, `status`.

| File          | Holds                                                                  |
| ------------- | ---------------------------------------------------------------------- |
| `pipeline.ts` | Entry point: stage dispatch, stage `status`, and its `report`.         |
| `lib.ts`      | Names that two files share: text cleanup, TSV/CSV, Claude, embeddings. |
| `sources.ts`  | Stages `list`, `enrich`, `trees`, `seed-edges`.                        |
| `graph.ts`    | Stages `embed` to `dedupe`, `downward`, `difficulty`.                  |
| `prereq.ts`   | Stages `prereq`, `snap`, `postproc`, `finalize`.                       |
| `worker.ts`   | One core's share of the prereq candidate or nearest-skill search.      |

Parses datasets into a unified schema, embeds via Ollama `nomic-embed-text`,
assigns occupations/topics, dedupes, scores a raw difficulty for tiebreaks (kNN
over grade anchors; NOTE at the anchors of `stageDifficulty`), ranks
prerequisites via Claude Haiku 5.5, breaks cycles, sets each band from tree
depth, and emits `skills.tsv`. Stage outputs live in `build/`.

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
  `learningcommons:coherence` and skips the long-title drop. Other sources keep
  `<…>` as text.
- Stage `seed-edges`: foundations (`data/_foundations.json`) and Learning
  Commons `buildsTowards`. Learning Commons resolves through
  `build/1m_lc_ids.tsv` and `3b_aliases.tsv`, not by label. A pair with an end
  that stage `list` dropped goes to `build/1e_unresolved.tsv` with reason
  `no-skill`. Pairs resolve to skill IDs by exact match (case, plurals, and
  -ing/-ed folded, unless two skills share the fold), then by embedding (cosine
  ≥ 0.90 and a shared token). An exact scan, split across one worker per core,
  finds each label's nearest skill. Unresolved pairs go to
  `build/1e_unresolved.tsv` with a reason for each end. A source that gives both
  A → B and B → A loses both (`contested-order`).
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
name slug). Stage `postproc` adds these named edges, less one past `gradeGap` or
across two languages. A pair picked both ways loses both picks. Resumable via
the three caches; a row that names an id outside the build drops, and its prompt
goes out again, as does a row whose candidate pool hash (`poolHash`, which folds
in `PREREQ_VERSION`) changed.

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
out. First come the 6 nearest in an academic subject (math, ELA, science, social
studies) that the row's O\*NET Knowledge and Skills elements bridge to, queried
with the sum of the skill's and the element's embeddings; then the nearest of
all to the skill. An element bridges to an academic subject that is
over-represented among its nearest standards; a soft skill such as Persuasion
bridges to none, and the stage log prints the bridge. A row with no element
takes those of its nearest ancestor. Claude picks 1 to 3 standards that hold
foundational knowledge of the skill, never one that restates it, or `none`
(`build/3i_downward_map.tsv.gz`, a paid cache keyed by ESCO ref; NOTEs at
`DOWNWARD_K`, `graph.ts`, and `downwardHash`, `lib.ts`). Under `SKIP_LLM=1` a
skill with no fresh answer links to nothing, with reason `unasked`. The stage
writes `build/3j_downward_links.tsv`, and the count of ESCO skills and of
unasked ones to `build/3j_stats.json`. `readDownwardLinks` (`lib.ts`) gives each
row its own links, else those of its nearest ancestor, so an O\*NET row under an
ESCO skill takes the skill's.

**Merge step** (stage `dedupe`): token-sort signature merge + per-topic
Jaccard+cosine merge + each Learning Commons `hasStandardAlignment` pair. Two
groups whose `grade:*` tags share no grade never merge: they are two steps of a
progression. Two rows that hold an ESCO concept never merge, an ESCO group
merges with no row, and an O\*NET item merges only through its `same` link, or
through a `child` link to a parent of the same slugged title (O\*NET tool
"Milling machines" under ESCO "milling machines"). Canonical ID = shortest
title; the canonical row holds the refs of its group. Dropped IDs become aliases
in `3b_aliases.tsv`; stages `postproc` and `finalize` remap edges through it.

### data/download.ts — Dataset Downloader

Downloads all datasets from their sources; the command sits in `claude.md`.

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
  each build (`chain.sh`, or `pipeline.ts` with no stage). Three conditions
  grade the edges against the Junyi pairs: the matched-pair count, precision,
  and recall. `status` resolves the topic names with `resolveConcept`, then
  `embeddingFallback` (`lib.ts`, shared with stage `seed-edges`; it calls Ollama
  for names with no exact skill, and the embedding cache keeps later runs
  offline). Precision counts the `skills.tsv` edges whose pair an expert
  annotated. Recall counts the positive pairs inside the transitive closure.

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
- `topics` — comma-separated slugs from embedding match + ESCO direct tags. It
  also holds the id of each prereq of class area or other
  (`5d_testable.tsv.gz`), and on an ESCO row the row of each broader ESCO
  concept that is no ancestor through `parent`.
- `grade_start` / `grade_end` — integer grade (PK=-1, K=0, 1-12): the lowest and
  highest of the skill's `grade:*` tags, empty with no grade tag.
- `parent` — the id of the row of the broader ESCO concept
  (`broaderRelationsSkillPillar_en.csv`), or empty: a root group, or a row with
  no ESCO concept. A concept with several broader concepts takes the one whose
  parent chain holds the most of the others, then a skill over a group, then the
  smallest URI (`escoParents`, `prereq.ts`). Each ESCO skill and group is one
  row; stage finalize keeps an ESCO row of class area or other.
- `refs` — comma-joined persistent ids of the source items the row holds:
  `esco:<uuid>` (or `esco:isced-f/<code>`), `onet:<element, DWA, or task id>`,
  `onet:tool/<UNSPSC commodity code>`, `onet:tech/<escaped lowercase example>`,
  `learningcommons:<node id>`. Foundations have none. An item that no row holds
  sits in `build/1n_rejected.tsv`, `build/3b_rejected.tsv`, or
  `build/7_rejected.tsv` with a reason. `REF_SOURCES` and `SOURCE_LICENCE`
  (`lib.ts`) keep the prefixes of the parked sources, so a restored reader needs
  no schema change.
- `sources` — comma-joined source names, each a key of `SOURCE_LICENCE`
  (`lib.ts`): its licence and credit. See Attributions.

### build/ — Intermediate Stage Outputs

Caches for per-stage resumption. Key files:

- `1_skills.tsv` — post-parse, post-dedupe skill list (id, title, description,
  sources, tags). `1_stats.json` — its per-source counts.
- `1n_rejected.tsv` — each source item that stage list drops (`ref, reason`):
  long-title, scaffolding-type, and so on. `7_rejected.tsv` — the same for stage
  finalize: `class-area`, `class-other`, `orphan-cruft`. `3b_rejected.tsv` — the
  same for stage dedupe: `onet-rare`, `claude-refused`.
- `1m_lc_ids.tsv` — Learning Commons node id to skill id (`node_id, skill_id`),
  written by stage `list`.
- `1c_summarize.tsv`, `1d_onet_desc.tsv` — LLM enrichment caches,
  `key<TAB>value`. The caches of parked sources stay on disk (Parked sources).
- `1e_seed_edges.tsv` — resolved prereq pairs from foundations and Learning
  Commons. A pair with `holdout` 1 (`heldOut`, `lib.ts`) is for stage `status`
  only.
- `1e_unresolved.tsv` — seed pairs that failed to resolve, with a reason for
  each end (`src_reason`, `dst_reason`).
- `1j_lcsh_tree.tsv`, `1k_dbpedia_tree.tsv` — SKOS broader-chain caches:
  `slug → ancestor_slugs`. `1l_topic_refs.tsv` — topic labels, one per line.
- `2_embeddings.bin` (float32 × 768 × N), `2_ids.tsv`, `2_pathological.tsv` (ids
  whose vectors collide), `2_cache.bin` (SHA256 → vector).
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
- `4_difficulty.tsv` (id, raw), `4_stats.json` (anchor and seed counts, and the
  seed pairs inside a cycle, read by stage `status`). `raw` breaks ties only:
  the cycle breaker's rank, the hub caps' nearness, the onet:tech gap, and the
  orphan gap.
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
  names the step that wrote the edge: a seed source, `pick`, `snap`, `downward`,
  or `orphan`.
- `8_prereq_sample.tsv` — `id, sources`: each skill that a graded pair of stage
  status names, and the sources of those pairs (`PREREQ_SAMPLE`, `lib.ts`).
  Stage status writes it; stage prereq asks these skills first.
- `status.json` — stage `status`'s grades, its start time, and the mtime and
  size of each file it graded. `deno task status` reads it.

## Parked sources

Rows come from ESCO, O\*NET, and Learning Commons only (decision, 10 Dec;
Lightcast and Khan left on 12 Dec). The seeds of foundations and Learning
Commons coherence stay as evidence, and Junyi and hand gold stay as evals;
AL-CPL, Metacademy, and courses left as seeds and evals on 12 Dec, and Khan left
as rows and seeds and LectureBank as an eval the same day. Each parked source
below keeps its data folder and its paid caches in git; nothing reads them. To
restore one, take its reader from the commit in its row (`e240a25b`, the last
commit before parking, unless the row names another), with its tests and status
conditions, and rerun from stage `enrich` or `list`.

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

| Source         | Reader at `e240a25b`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Paid caches                                                                       |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| CSP            | `sources.ts`: the CSP section of stage `list`, `cspSubjects`, `unmojibake`; enrich's English and translate calls; `graph.ts`: `CSP_SUBJECT`, `SUBJECT_TEXT`                                                                                                                                                                                                                                                                                                                                                                         | `1h_csp_english.tsv`, `1i_csp_translate.tsv`                                      |
| Skills England | `sources.ts`: `readSkillsEngland` and its list block; `prereq.ts`: `seLevels`, `seInverted`                                                                                                                                                                                                                                                                                                                                                                                                                                         | none                                                                              |
| OpenSALT       | `sources.ts`: the OpenSALT list block, `opensaltFrameworks`, the `opensalt_grade` seeds, the Khan tag lookup; enrich's description call                                                                                                                                                                                                                                                                                                                                                                                             | `1e_opensalt_desc.tsv`                                                            |
| BNCC           | `sources.ts`: `readBncc` and its list block; enrich's translate call; `graph.ts`: `BNCC_SUBJECT`                                                                                                                                                                                                                                                                                                                                                                                                                                    | `1g_bncc_translate.tsv`                                                           |
| Oak rows       | `sources.ts`: the Oak list block, `oakSkillOf`, `oakPriorNames` (stage `snap`); `graph.ts`: `OAK_SUBJECT`                                                                                                                                                                                                                                                                                                                                                                                                                           | none                                                                              |
| Oak threads    | At `38d8d0a2`: `sources.ts`: `readOak`, `unquestion`, the crawl decoders, `gunzipJson`, `oakThreadPairs`, `oakJudgedPairs`, the seed-edges Oak block, enrich's thread judge; `lib.ts`: `oak_thread` in `HOLDOUT`                                                                                                                                                                                                                                                                                                                    | `1f_oak_thread.tsv`                                                               |
| DigComp        | `sources.ts`: the DigComp list block, `DIGCOMP_LEVELS`, `digcompSeedEdges`                                                                                                                                                                                                                                                                                                                                                                                                                                                          | none                                                                              |
| Cert Atlas     | `graph.ts`: `stageCertatlas`, `certLinks`, the dedupe tag join; `lib.ts`: `readCertAtlas`, `CERTATLAS_MAP`, `CERTATLAS_LINKS`; `prereq.ts`: exam topics                                                                                                                                                                                                                                                                                                                                                                             | `3g_certatlas_map.tsv.gz` (4,829 prompts, about $0.21)                            |
| Lightcast      | At `ed2d34ad`: `sources.ts`: the Lightcast list block, the graded-item guard of the key merge, enrich's infill call, `SHORT_TECH_WHITELIST`; `graph.ts`: `stageLightcast`, `lightcastJobs`, `escoAltLabels`, the dedupe link join, the embed tag filter, the `model` field of `judge`; `lib.ts`: `lightcastItem`, `LIGHTCAST_MAP`, `LIGHTCAST_LINKS`, `LIGHTCAST_MODEL`, `lightcastHash`, the `model` option of `resumableClaude`; `prereq.ts`: the specialized-skill ancestor gap; `chain.sh` and `pipeline.ts`: stage `lightcast` | `3e_lightcast_map.tsv.gz` (28,865 prompts), `1b_infill.tsv` (28,721 descriptions) |
| AL-CPL         | At `e14b7475`: `sources.ts`: the AL-CPL block of stage `seed-edges`, `normalizeLabel` and its `self-or-empty-label` drop; `lib.ts`: the four `alcpl_*` entries in `HOLDOUT`; the four `alcpl_*` floors in `SEED_FLOORS`                                                                                                                                                                                                                                                                                                             | none                                                                              |
| Metacademy     | At `e14b7475`: `sources.ts`: `readMetacademy`, its seed-edges block, its floor in `SEED_FLOORS`; `lib.ts`: `metacademy` in `HOLDOUT`                                                                                                                                                                                                                                                                                                                                                                                                | none                                                                              |
| Khan           | At `7a4fa2bd`: `sources.ts`: `readKhan`, `KHAN`, `KHAN_ALIAS`, `KHAN_CYCLE_DROPS`, the Khan list block and its `perSource` entry, `khanSeedEdges` and its seed-edges block, the `khan` floor in `SEED_FLOORS`, the `Khan` strip of `codeTag`; `lib.ts`: `khan` in `HOLDOUT`; `pipeline.ts`: the Khan coverage row, `KHAN` in the graded files, the `khan:` ref of the school-reach condition                                                                                                                                        | none                                                                              |
| LectureBank    | At `7a4fa2bd`: `lib.ts`: `readLectureBank`, `LB`; `pipeline.ts`: its `expertSources` entry ("Expert"), its graded-file walk, its `8_prereq_sample.tsv` source                                                                                                                                                                                                                                                                                                                                                                       | none                                                                              |
| Courses        | At `e14b7475`: `lib.ts`: `readCoursePairs`, `courseTopic`, `courses` in `HOLDOUT`; `sources.ts`: the course seed-edges block and its dropped-pair count, the course seed-cycle drop (`stronglyConnected`), its floor; `prereq.ts`: the course-seed `gradeGap` drop of stage `postproc` (`expertKeys`)                                                                                                                                                                                                                               | none                                                                              |

Stage `downward` keeps its paid answers in `3i_downward_map.tsv.gz`; most of
them pick a parked standard, so a free build links such a skill to nothing
(`unasked`) until a paid `sh chain.sh downward` re-asks it against the Learning
Commons pool.

Parked, not passing: these status conditions and tests graded only parked
sources, and left with them.

- Conditions: "At least 95% of OpenSALT skills from graded frameworks carry a
  grade tag."; "No anomalous hub (holiday retells, SCED catalog) has over 200
  dependents." (its ids are CSP and SCED rows); the coverage rows of DigComp
  outcomes and Cert Atlas objectives; "At least 90% of Cert Atlas objectives tag
  a row."; "At least 80% of tagged Cert Atlas objectives sit under the home ESCO
  branch of their exam.". The standards coverage row now grades Learning Commons
  only.
- Tests: the OpenSALT markup, grade, Khan-item, and title-folding list tests;
  the DigComp, BNCC, Oak-unit and Skills England, Cert Atlas, empty-CSP-folder,
  and CSP-translation list tests; `digcompSeedEdges`; `certLinks`; the two
  `certatlas` stage tests and the bad-exam-file test; the dedupe Cert Atlas tag
  test; the postproc Oak prior and Skills England level test; the dedupe code
  candidates (OpenSALT or CSP with Learning Commons on a `code:*` tag); the CSP
  subject decoders of stage `downward`; `oakThreadPairs`, `oakJudgedPairs`, and
  `readOak` (at `38d8d0a2`). Condition: the `oak_thread` floor of stage
  `seed-edges` (0.003 of 302 pairs).
- Lightcast (at `ed2d34ad`). Conditions: "At least 95% of Lightcast skills map
  onto the spine (same or child)."; "At least 85% of the hand-labelled Lightcast
  mappings (data/\_gold_lightcast.tsv) agree with the build on relation and ESCO
  target."; the coverage row "Every one of the Lightcast skills lands on a row
  or on a rejection with a reason.". The refusal condition now grades the O\*NET
  and downward judges only. Tests: the five `lightcast` stage tests (the cached
  answers become links; a prompt offers ESCO skills, O\*NET rows, and groups;
  refused once; refused twice; cut at max_tokens) and the malformed cache row
  and untyped row test; the Lightcast reader error case; the SKIP infill list
  test; the Lightcast parts of the list key-merge, dedupe, embed, finalize,
  downward, and status fixture tests. The refusal, max_tokens, and malformed-row
  tests now run on stage `onet`.
- AL-CPL, Metacademy, and courses (at `e14b7475`). Conditions: the seed-edges
  floors `alcpl_data_mining` (0.172), `alcpl_geometry` (0.029), `alcpl_physics`
  (0.044), `alcpl_precalculus` (0.072), `metacademy` (0.034), and `courses`
  (0.065). Their held-out pairs leave the two held-out conditions, which now
  grade Khan and Learning Commons only. Tests: "readMetacademy: Metacademy's own
  concept pairs, with no self-loop, two-way pair, cycle, or U+FFFD"; the six
  `readCoursePairs` tests and the `courseTopic` test; "postproc: a course seed
  past the grade gap drops; an expert seed stays"; the AL-CPL
  `self-or-empty-label` and Metacademy and courses parts of the seed-edges stage
  test; the whole-source cases of the `heldOut` test.
- Khan and LectureBank (at `7a4fa2bd`). Conditions: "Every one of the Khan
  exercises lands on a row or on a rejection with a reason."; the seed-edges
  floor `khan` (0.9); "Enough expert prereq pairs resolve to skills to grade
  them.", "Expert prereq edges have precision above the floor.", and "Expert
  prereq pairs have recall above the floor." (LectureBank). The school-reach
  condition now reads "At least 95% of ESCO skill and knowledge rows reach a
  Learning Commons row through prereq edges." (pass 95%, unchanged), and the
  held-out conditions grade Learning Commons only. Tests: "list: each Khan
  exercise is a khan:<Code> ref on a row of its Display Name, or a rejection";
  the two `readKhan` tests; the `khanSeedEdges` test; the Khan map-position part
  of the difficulty anchor test; the Khan cycle-drop seed-edges stage test, now
  a Learning Commons seed-edges stage test; the LectureBank parts of the status
  fixture, the expert precision and recall test, and the missing-file test. The
  status, finalize, postproc, and difficulty fixtures use `learningcommons`
  where they used `khan`.

## Architecture

Evidence for each note: `research.md`.

- NOTE: A skill's band comes from its depth in the final DAG: band =
  `min(20, 1 + round(19 · depth / D))`, with D the 99th-percentile depth of the
  build. Stage `difficulty` keeps a raw kNN score only to break ties (the cycle
  breaker's rank, the hub caps' nearness, the onet:tech gap, the orphan gap). No
  band or raw score vetoes a content edge. Alternative: a log map fitted to the
  official-grade medians. It puts grades back in as an input and compresses the
  middle bands. The old bands encoded where schools teach a skill:
  `linear-algebra` sat in band 8 and `machine-learning` could not take it. A
  scratch rebuild with depth bands (10 Dec) raised held-out paths from 138 to
  149, LectureBank recall from 23 to 44, and ρ(depth, grade) from 0.62 to 0.65.
- NOTE: The only direction rule left is `gradeGap` (`prereq.ts`): when both ends
  carry official grades, a prereq that starts more than 2 grades after its skill
  is no prereq. It bars candidates, named (snap) edges, and downward links; a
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

- TODO: You: confirm the Lightcast parking, which dropped three Lightcast status
  conditions and seven Lightcast tests, and the parking of the seed and eval
  sources AL-CPL, Metacademy, and courses, which dropped six seed-edges floors,
  eight reader tests, and the course-seed postproc test, and the parking of Khan
  rows and seeds and of the LectureBank eval, which dropped the Khan coverage
  condition, the `khan` seed floor, the three LectureBank conditions, and five
  Khan tests (Parked, not passing); and the `data/_sanity.tsv` re-points:
  `probability` → `understanding-probability-as-a-number` (7.SP.C.5, also in the
  `above` column of `machine-learning`), `phonics` →
  `know-and-apply-grade-level-phonics-and-word-analysis-skills-in-decoding-words`
  (RF.K.3, RF.1.3); then push it.

- TODO: You build skill-tree from an ESCO spine: O\*NET maps onto it, and the
  education sources hang below it. Evals come first.
  1. NOTE: Rebuild in place, one stage at a time, and delete each old stage when
     its replacement passes the evals. Alternative: delete the old pipeline now.
     It loses the baseline that the new build must beat.
  2. Evals as status conditions, before any new stage. Gold data and checks:
     - Structure: a DAG, every id resolves, `parent` forms a forest, each source
       ref sits on one row.
     - Coverage per source: the share of ESCO skills and skill groups, O\*NET
       elements, DWAs, tasks, tools, and technologies, and Learning Commons
       standards that land on a row, or on a rejection with a reason; and the
       refs that stage list read (`read_refs`, `1_stats.json`) against the refs
       on its rows and rejections. Each ref of `3b_tagged_deduped.tsv` lands on
       a `skills.tsv` row or a rejection of stage finalize.
     - ESCO hierarchy: each ESCO broader pair stays an ancestor pair, or the
       broader concept is a topic of the row.
     - Occupation crosswalk: the official ESCO–O\*NET crosswalk. For each
       occupation pair, the O\*NET element of each essential ESCO skill rates
       importance 3 or more.
     - Difficulty: depth rises with official grade (Spearman ρ above 0.5), and
       `data/_sanity.tsv` holds: placement rows for skills whose depth follows
       the school chain, and relative rows (a skill above named skills).
     - Held-out prereq pairs: Junyi whole, plus 20% of Learning Commons
       coherence pairs by a hash of the pair. No stage reads a held-out pair.
     - Grade order: a prereq's `grade_start` never exceeds its dependent's.
     - Cross-curriculum: each Learning Commons `hasStandardAlignment` pair lands
       on one row, or on a parent and its child.
     - Downward reach: each occupational skill reaches a K–12 skill.
     - Hand gold: `data/_gold_edges.tsv`, positive and negative pairs across
       trades, offices, and school subjects.
  3. Score the current build on the evals and record the scores as the baseline.
     Baseline (8 Dec): the build before `heldOut`, so its held-out pairs are 20%
     of every source, and AL-CPL and Metacademy were 80% seeds. After step 4:
     the SKIP_LLM build of 8 Dec with the ESCO spine, graded after the paid
     caches were restored. After step 5: the SKIP_LLM build of 8 Dec with the
     paid O\*NET mapping, graded from `3b_tagged_deduped.tsv` after the paid
     caches were restored; it stops at stage finalize, so each condition on
     `skills.tsv` is skipped. After step 8a: the SKIP_LLM build of 9 Dec from
     stage list, with the list guards and sub-standard parents of step 8a,
     graded the same way; the LC row now grades `3b_tagged_deduped.tsv` too. The
     step 5 column of the two new rows grades the step 5 build after the fact.
     After step 8b: the paid version 2 links of 9 Dec, after the subject decoder
     fixes of the same day and their paid re-ask of 302 rows; only the three
     downward rows are graded. The academic-bridge row stays red because tier 1
     shows generic standards (the retrieval `TODO:` in step 8b). Coverage: ESCO,
     O\*NET, Lightcast, Cert Atlas, and standards. LC: Learning Commons
     alignments on one row, or a parent and its child. Merged rows over 2
     grades: rows that stage dedupe merged whose members start more than 2
     grades apart. Framework clashes: rows that hold two Learning Commons
     standards of one framework (two codes, two statements), of the rows that
     hold two or more. After step 9 sample: the paid sample run of 9 Dec (step
     9), with `RAW_DELTA` and the repointed research-project sanity row, graded
     after stages postproc, finalize, and status reran. After parking and depth:
     the free build of 10 Dec (SKIP_LLM=1) with the parked sources out and depth
     bands in (Parked sources, Architecture). It is no quality reading: a row
     change renamed many ids (a slug that no longer collides loses its suffix),
     so the prune dropped 265,146 of 284,868 cached picks and 79,490 of 337,167
     named prereqs went unsnapped; 847 skills have no class; most downward
     answers named parked standards (`unasked`). Depth ρ grades depth against
     official grade (pass 0.5), not job zone; the sanity file now holds 13
     placement and 4 relative rows. LectureBank: precision 39.6%, recall 19.1%;
     Junyi: precision 100%, recall 6/11. A paid `sh chain.sh prereq` asks every
     row: `PREREQ_VERSION` changes each pool hash. After Khan rows: the free
     build of 10 Dec with Khan exercises as rows (1,486 exercises on 1,337
     rows), Khan seeds by ref, and Metacademy's own 418 concept pairs. Reach an
     LC or Khan row: ESCO skill and knowledge rows that hold or reach a Learning
     Commons or Khan row through prereq edges; it replaced the depth-2 reach
     condition, which any skill with one prereq passed. 21.6% of named prereqs
     are unsnapped and 1,210 skills have no class until a paid run.

     | Measure                   | Baseline       | After step 4         | After step 5          | After step 8a         | After step 8b         | After step 9 sample   | After parking and depth | After Khan rows      | Pass      |
     | ------------------------- | -------------- | -------------------- | --------------------- | --------------------- | --------------------- | --------------------- | ----------------------- | -------------------- | --------- |
     | `parent` forest defects   | waiting        | 0                    | 0                     | 0                     | not graded            | 0                     | 0                       | 0                    | 0         |
     | Refs on two rows          | waiting        | 0                    | 0                     | 0                     | not graded            | 0                     | 0                       | 0                    | 0         |
     | Coverage of each source   | waiting        | 100% each            | 100% each             | 100% each             | not graded            | 100% each             | 100% each               | 100% each            | 100%      |
     | ESCO broader pairs kept   | waiting        | 20,819/20,819 (100%) | 20,819/20,819 (100%)  | 20,819/20,819 (100%)  | not graded            | 20,819/20,819 (100%)  | 100%                    | 100%                 | 100%      |
     | Crosswalk importance 3+   | waiting        | 410/477 (86.0%)      | 55,368/58,591 (94.5%) | 55,368/58,591 (94.5%) | not graded            | 55,368/58,591 (94.5%) | 94.5%                   | 94.5%                | 80%       |
     | DWAs on an ESCO concept   | waiting        | waiting              | 2,027/2,087 (97.1%)   | 2,027/2,087 (97.1%)   | not graded            | 2,027/2,087 (97.1%)   | 97.1%                   | 97.1%                | 90%       |
     | Job zone ρ, then depth ρ  | −0.08 (11,594) | −0.11 (12,969)       | skipped               | skipped               | not graded            | −0.10 (13,007)        | depth ρ 0.27            | depth ρ 0.37         | 0.3       |
     | Sanity skills in band     | 12/23          | 12/23                | skipped               | skipped               | not graded            | 10/23                 | 3/17 (new file)         | 4/17                 | 80%       |
     | Held-out pairs as paths   | 24.7%          | 17.3%                | skipped               | skipped               | not graded            | 128/749 (17.1%)       | 18.4% (69/760)          | 16.3% (105/646)      | 50%       |
     | Held-out pairs backwards  | 0.5%           | 2.0%                 | skipped               | skipped               | not graded            | 19/749 (2.5%)         | 4.8% (18/760)           | 2.6% (17/646)        | under 2%  |
     | Edges from a later grade  | 0.2%           | 0.2%                 | skipped               | skipped               | not graded            | 0.2%                  | 14.2%                   | 14.3%                | 0         |
     | LC alignments joined      | 8,551/25,371   | 8,551/25,371 (33.7%) | skipped               | 18,251/25,371 (71.9%) | not graded            | 18,251/25,371 (71.9%) | 72.0%                   | 72.0%                | 95%       |
     | Merged rows over 2 grades | waiting        | waiting              | 11/21,671             | 0/21,843              | not graded            | 0                     | 0                       | 0                    | 0         |
     | Framework clashes         | waiting        | waiting              | 236/3,063             | 0/2,992               | not graded            | 0                     | 0                       | 0                    | 0         |
     | Reach a K–12 skill        | 98.8%          | 93.5%                | skipped               | skipped               | not graded            | 96.5%                 | 100%                    | 100%                 | 95%       |
     | Reach an LC or Khan row   | new            | new                  | new                   | new                   | new                   | new                   | new                     | 64.3% (7,809/12,140) | 95%       |
     | ESCO rows linked down     | waiting        | waiting              | waiting               | waiting               | 13,428/13,939 (96.3%) | 13,428/13,939 (96.3%) | 0.2% (unasked)          | 0.2% (unasked)       | 80%       |
     | Links in academic bridge  | waiting        | waiting              | waiting               | waiting               | 1,926/2,488 (77.4%)   | 1,926/2,488 (77.4%)   | 66.7%                   | 66.7%                | 80%       |
     | Gold pairs linked down    | waiting        | waiting              | waiting               | waiting               | 0/16                  | 0/16                  | 0/16                    | 0/5                  | 80%       |
     | Gold positives as paths   | 23/82 (28%)    | 23/82 (28%)          | skipped               | skipped               | not graded            | 25/82 (30%)           | 14/82 (17%)             | 15/82 (18%)          | 90%       |
     | Gold negatives as paths   | 0/75           | 0/75                 | skipped               | skipped               | not graded            | 0/74                  | 0/75                    | 0/32                 | under 10% |

- TODO: 95% of Learning Commons alignments land on one row, or on a parent and
  its child (71.9% after 8a). 1. 5,769 alignments name a standard that stage
  list drops (long title, scaffolding type) and that aligns to no standard on a
  row. A paid summary of each long title (stage enrich) gives it a row. 2. 1,106
  aligned pairs that name a common grade stay apart on a framework clash that no
  sub-standard parent resolves: a coarse standard aligns to two sibling or
  cousin standards of one framework ("G.GPE.A.3" to HSG-SRT.B.4 on another row),
  or to a row that holds another code of the framework (RI.K.1 and RL.K.1 rows).
  Decide whether such a pair counts as joined through a shared ancestor, or the
  coarse standard takes a row of its own. 3. 239 pairs name no common grade, and
  6 that name one stay apart on `GRADE_SPAN` or the spine. 4. 994 summary titles
  of `1c_summarize.tsv` serve 2,363 source titles. Stage list now keeps two such
  standards apart, but their rows share a title ("Solving word problems with
  addition and subtraction" twice). A paid re-summary of the colliding keys,
  with the code's grade in the prompt, gives each a distinct title. 2. Built
  (8b): stage `downward` links each ESCO skill and knowledge row to the 1 to 3
  school standards that hold its foundational knowledge, by retrieval and a
  Claude judge, not by generation (NOTEs at `DOWNWARD_K`, `graph.ts`). NOTE: The
  25 Nov tree pilot (Architecture) drifted when Claude named prereqs freely.
  Stage status grades the share of ESCO rows with a link (80%), the share of
  linked rows with an academic bridge that pick in its subjects (80%), and the
  hand-gold pairs from a school standard to an ESCO skill that a link and the
  standard's seed chain reach (80%). Prompt version 1 ran paid ($0.90 for 13,939
  prompts, 1,169 input tokens each); a hand check of 117 picks found 34% true
  prerequisites, 63% CTE standards, and 78% at grade 9–12. Version 2 (CTE out,
  academic bridge, element-led tier 1, foundation prompt) ran paid on every row
  (step 3 table). Hand checks of two 40-row samples found 28% and 37% true
  prerequisites, 10–15% restatements of the skill (39% in version 1), and 13–17%
  unrelated standards. - TODO: Each ESCO row's candidates show the foundations
  the skill builds on, not siblings of the skill. On version 2, 81% of rows have
  no academic bridge, so tier 1 never runs for them. About 8 of 15 sampled
  "none" rows have a foundation in the pool that the query never shows:
  measurement for "Measure performance space", buoyancy for tankers, forces for
  cranes, circuits for computer hardware. Tier 1 often shows generic standards
  ("Solve problems that arise in mathematics"). The hand-gold standard sits
  among a row's 10 candidates for 0 of 16 hand-gold rows: 7 of them have no
  O*NET element, 4 only soft-skill ones, the skill's embedding ranks the gold
  standard 196th to 51,595th ("Addition" 344th for "Count money"), and 2 gold
  standards ("Record transactions in a journal") are CTE and left the pool. 1.
  Design a foundation query: for example a foundation tier
  (data/_foundations.json and Learning Commons components, nearest by the
  element), a tier capped below the grade of the skill's nearest standards, or a
  query by the knowledge the skill needs rather than by the skill. 2. Before
  paying, check it on the 16 hand-gold rows and the 8 sampled "none" rows: count
  the rows whose candidates hold the gold or the missed foundation. 3. Bump
  `DOWNWARD_VERSION`: candidates sit outside `downwardHash`, so a cached answer
  stays fresh after a retrieval change unless the version changes. 9. Prereqs
  between rows: reuse stage `prereq` on the new rows, then delete the old stages
  that lost. NOTE: The hand-gold condition of stage `downward` follows a link,
  then the linked standard's seed chain; only 57 of 21,608 standards that
  version 1 linked have a seed chain. The condition becomes meaningful once
  stage `prereq` supplies the chains between standards. 1. Built: stage
  `postproc` reads `readDownwardLinks` (`lib.ts`) and adds each link as an edge
  with source `downward`, under `gradeGap` and the cycle breaker, not the
  keep-always rule of a seed. A row under an ESCO row through `parent` takes its
  links as its own edges (NOTE in `stagePostproc`, `prereq.ts`). NOTE: Links
  enter as edges, not as candidates of stage `prereq`. Alternative:
  candidate-pool entries. Each ESCO row's pool hash then changes, and its paid
  pick asks again (about 14,000 prompts) for a pair that the downward judge
  already judged. Alternative: seed edges. Stage `difficulty` then pushes each
  ESCO row above its standards' band, and stage `postproc` keeps a wrong link
  past every guard. 1. Quote the full run from a pool-hash diff against
  `5_prereq_pools.tsv.gz`, not from the SKIP_LLM drop count: topic changes stale
  most picks. 1. Built: the sample run. Stage status writes the skills that its
  graded pairs name (held-out, hand gold, Junyi) to `build/8_prereq_sample.tsv`.
  A paid run of stage prereq whose sample skills have a changed pool asks only
  the sample, each with its full candidate pool, and keeps every other row; the
  next run asks the rest (NOTE in `stagePrereq`, `prereq.ts`). Stage status then
  grades the held-out, gold, and Junyi conditions as before. NOTE: The sample
  grades order quality for a few dollars before the full run. Alternative: a
  random sample. It touches few graded pairs, so it measures nothing. 1. Pay for
  the full run only when the sample beats the baseline in step 3. 1. The full
  paid run waits until the held-out eval can pass. After the sample, 116 of 749
  held-out pairs were paths (15.5%). A full run fixes only the 91 pairs that run
  through stale rows: its ceiling is 27.6%, a likely result 18–20%, at
  $26–31. 1. Done: pool reach. Each pool takes `COS_K` (20) cosine slots after
  its 15 topic-gated ones (NOTE in `candidateShare`). The table measured the old
  easier-than rule, which depth bands removed (Architecture). Reach of the
  recomputed pools of the 749 held-out, 82 gold, and 75 gold-negative pairs (a
  scratch harness on the repo's `candidateShare`; pool size over the 606 graded
  dependents, except the two full recomputes):

        | Variant                         | Held-out | Gold | Gold neg | Pool size |
        | ------------------------------- | -------- | ---- | -------- | --------- |
        | Before                          | 62       | 3    | 1        | 12.8      |
        | 10 cosine slots                 | 98       | 4    | 3        | 22.1      |
        | 20 cosine slots                 | 119      | 4    | 3        | 32.1      |
        | 30 cosine slots                 | 133      | 4    | 3        | 42.1      |
        | Raw within δ counts as easier   | 84       | 4    | 3        | 12.2      |
        | Postproc rule as easier         | 90       | 4    | 2        | 12.2      |
        | Postproc rule, 10 slots         | 136      | 6    | 3        | 22.1      |
        | Postproc rule, 20 slots (built) | 161      | 6    | 3        | 32.8      |
        | Postproc rule, 30 slots         | 182      | 6    | 4        | 42.1      |
        | Postproc rule with δ 1.0, 20    | 170      | 7    | 3        | 32.1      |

        Held-out misses left: 279 share no topic and rank below the cosine
        slots, 227 are not easier, 76 rank below the topic slots, 6 fail another
        guard. Cost: all 365,403 pools change (358,738 were stale already), and
        a prompt grows from about 1,190 to 2,270 characters (470 → about 900
        input tokens). If output stays at 190 tokens and costs 5× input, the
        full run costs about $35–41, not $26–31; at most $51–60. The candidate
        search takes 20 min on 6 workers, not 7.
  1. The baseline is not like for like: it trained on 80% of the AL-CPL and
     Metacademy pairs, which the held-out eval later held out whole (both are
     now parked). Compare the sample columns with each other, not with the
     baseline.

- TODO: Work the audit items in this order, because each one changes the input
  of the next. Each code item holds its own steps.
  1. Low-band duplicates and long edges: two `TODO:` conditions at the end of
     `stageStatus`, `pipeline.ts`.
  2. Oversized topics: a `TODO:` item in `stageTag`, `graph.ts`.
  3. The readme items below.
- TODO: You see the badge that each skill counts toward, and the skills a badge
  still needs.
  1. NOTE: A badge is a topic that holds 10 to 100 skills. Alternative: cluster
     the embeddings into badges. It adds a noun and a clustering step, and a
     cluster has no name.
  2. Start after the topic `TODO:` in `stageTag`: it changes which skills a
     topic holds.
  3. Add a status condition for the share of skills in at least one badge.
- TODO: You: `skills.tsv` credits each source of its prereq edges and topics,
  and holds no edge that a licence bars.
  1. Asked 2026-11-29. You chose to keep the AL-CPL edges and to mark
     `skills.tsv` non-commercial share-alike (Attributions). AL-CPL is parked,
     so no edge comes from it now.
  2. Decide the share-alike sources. DBpedia is CC BY-SA 3.0 and GFDL
     (`dbpedia.org/about`; topic labels).
  3. Read the licences that a script cannot fetch: LCSH (`id.loc.gov/about`
     answers 403), the Khan Academy data map (a Google Sheet; Khan is parked, so
     it matters only if Khan returns), and the DBpedia 2016-10 folder.
  4. Then add each to the readme's Attributions.
- TODO: You: ASN standards that CSP lacks appear in `skills.tsv` (CSP is
  parked). Blocker: ASN's reply. You sent the bulk-access request through
  `asn.desire2learn.com/content/contact-us` (12 Nov).
  1. Only single documents download
     (`asn.desire2learn.com/resources/{id}_full.json`). CSP first imported its
     states from ASN, so ASN adds mostly duplicates.
  2. Asked 2026-11-28.
- TODO: You give an expert skill, and Sonnet returns its prerequisite tree down
  to kindergarten, with the same skills on each run. Fact (25 Nov):
  `decompose/decompose.ts` ran 3 starts, 3 runs each, into `decompose/runs/`;
  `deno run -A decompose/decompose.ts cmp` prints the comparison (needs Ollama).
  - Every run reaches grade 0 with no dead end; depth 12 to 16.
  - Two runs of one start share 7% of exact titles, no exact edge, and 41% to
    67% of skills by meaning (cosine 0.85). Node counts range 163 to 349 for one
    start.
  - Runs of different starts share 46% of K–2 skills, 19% of grades 3–5, and
    nothing above grade 8. This shared base is the goal, not a fault.
  - 59% to 88% of each tree sits in K–2: one grade 1 layer grew a tree from 89
    to 173 skills.
  - The rule "each prerequisite has a lower grade" drops same-grade steps: the
    blood culture start never names "perform a venipuncture".
  1. Allow a prerequisite of the same grade at grade 13 and above; keep the tree
     acyclic with a check on the path to the root.
  2. Give grades 0 to 5 as a fixed list that the model picks from, and reject a
     title outside it. NOTE: The list comes from the catalogue skills of bands 2
     to 7. Alternative: merge the K–5 skills of many runs by embedding. It needs
     a threshold, and pairs at cosine 0.84 are still one skill.
  3. Rerun the 9 runs. Goal: two runs of one start share 80% of K–5 skills by
     exact title, and K–2 holds under half of each tree.
  4. Compare each tree with the closure of the nearest catalogue skill in
     `skills.tsv`: the share of tree skills with a catalogue match, per grade.
