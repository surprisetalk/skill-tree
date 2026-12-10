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
```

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

AL-CPL (`data/al-cpl/`): CC BY-NC-SA 4.0
(http://creativecommons.org/licenses/by-nc-sa/4.0/). Its pairs are prereq edges
of `skills.tsv`, so `skills.tsv` is non-commercial and share-alike. Cite Liang
et al. 2018, "Investigating Active Learning for Concept Prerequisite Learning",
Proc. EAAI.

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

From github.com/harrylclc/AL-CPL-dataset. Expert-labeled concept prerequisite
pairs across 4 domains: Data Mining, Geometry, Physics, Precalculus. CC BY-NC-SA
4.0 (its README): non-commercial and share-alike.

- **data/*.pairs** — all concept pairs considered: `ConceptA,ConceptB`
  (Wikipedia article titles)
- **data/*.preqs** — confirmed prerequisite pairs: `Target,Prerequisite`. The
  second column is a prerequisite of the first (subset of .pairs where experts
  agreed).
- **features/** — precomputed features for prerequisite prediction models

### data/metacademy/ — ML/AI Concept Prerequisite Graph

**Metacademy-prerequisite-pairs-transformed-to-wikipedia.csv** — prerequisite
pairs mapped to Wikipedia:
`prereq_wiki_canonical_title preq, MA preq, MA concept, concept_wiki_canonical_title_concept`

### data/courses/ — University Course Prerequisites (CSV, gzipped in git)

From data.mendeley.com/datasets/fs2hvkps7z (CC BY 4.0): catalogs of 13
universities. `data/download.ts` checks the SHA-256 of each file, then keeps the
gzip only. Uncompressed .csv files are gitignored.

- **courses.csv.gz** — one row per course per edition. Stage `seed-edges` reads
  `dataset, code, title`.
- **prereq_edges.csv.gz** —
  `institution, dataset, edition, source_prereq, target_course, group_index, is_alternative, timing, min_grade`.
  A code means one course only inside its `dataset`. `timing` is `before`,
  `concurrent`, or `before_or_concurrent`; only `before` is a prereq. Rows of
  one OR group (`is_alternative` 1) each make a pair.
- `readCoursePairs` (`lib.ts`) joins codes to titles, strips course wrapping
  with `courseTopic` ("Calculus III for Engineers" → "Calculus"), and dedupes by
  topic pair. A code with no course, two titles, an empty title, a code-only
  title ("CEN 271"), or a wrapper-only topic ("Practicum II", `no-topic`), and a
  pair of one topic ("Calculus I" → "Calculus II"), go to `1e_unresolved.tsv`
  with that reason. Each topic pair keeps the direction more institutions give
  (`minority-order`); a tie drops both (`contested-order`).

### data/khanacademy/ — Khan Academy Math Prerequisite Graph (TSV)

Community-mapped prerequisite graph of Khan Academy math exercises, from
counting (K) through calculus (AP). Source:
[Google Sheets data map](https://docs.google.com/spreadsheets/d/1YiRwrDAuLx7K2NmPySs1K1GpR7Kxzfk5KjDTxpvP0rM/).

**khandata.tsv** — columns:
`Code, Data Name, Prereq(s), H-Position, V-Position, Display Name, Link to Practice problem`

- `Code` — numeric ID
- `Data Name` — exercise slug (e.g. `counting-out-1-20-objects`)
- `Prereq(s)` — semicolon-separated prerequisite references; mixed numeric Codes
  and Data Name slugs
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

From github.com/Yale-LILY/LectureBank. The repo states no licence, so git does
not track the clone; `data/download.ts` clones it (depth 1). Stage `seed-edges`
does not read it: the pairs are held out for stage `status`. All files sit under
`LB-Paper/`:

- **208topics.csv** + **prerequisite_annotation.csv** (LB1),
  **LectureBank2/data/322topics_final.tsv** + **final_new_annotation.csv**
  (LB2), **LectureBankCD/data/{CV,BIO}.topics.tsv** +
  **{CV,BIO}.annotation.csv**.
- An annotation row `A,B,1` means topic A is a prerequisite of topic B. A file
  lists every ordered pair of its topics, so a `0` is a real negative.
- `readLectureBank` (`lib.ts`) reads the four sets. A row that names a topic id
  with no name in its topic file is counted and dropped (LB1 ids 210 and 211).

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
`list`, `enrich`, `trees`, `embed`, `tag`, `onet`, `lightcast`, `certatlas`,
`dedupe`, `downward`, `seed-edges`, `difficulty`, `prereq`, `snap`, `postproc`,
`finalize`, `status`.

| File          | Holds                                                                  |
| ------------- | ---------------------------------------------------------------------- |
| `pipeline.ts` | Entry point: stage dispatch, stage `status`, and its `report`.         |
| `lib.ts`      | Names that two files share: text cleanup, TSV/CSV, Claude, embeddings. |
| `sources.ts`  | Stages `list`, `enrich`, `trees`, `seed-edges`.                        |
| `graph.ts`    | Stages `embed` to `dedupe`, `downward`, `difficulty`.                  |
| `prereq.ts`   | Stages `prereq`, `snap`, `postproc`, `finalize`.                       |
| `worker.ts`   | One core's share of the prereq candidate or nearest-skill search.      |

Parses datasets into a unified schema, embeds via Ollama `nomic-embed-text`,
assigns occupations/topics, dedupes, infers difficulty (isotonic PAV + kNN
smoothing), ranks prerequisites via Claude Haiku 5.5, breaks cycles, and emits
`skills.tsv`. Stage outputs live in `build/`.

**Parsers**:

- Stage `list` gives each row the `refs` of the source items it holds, and
  writes each item it drops to `build/1n_rejected.tsv` with a reason. Each ESCO
  skill and skill group is one row: two rows that hold an ESCO concept never
  merge, and a group merges with no row (`spineApart`, `lib.ts`). A group row
  has tag `esco:group` and is class area without a prompt. Of a concept that
  `skills_en.csv` lists twice, the row with the later `modifiedDate` counts.
- Stage `list`: each O\*NET element, DWA, task, tool commodity, and technology
  example is its own row, which merges with no other row (`onetItem`, `lib.ts`);
  a supplemental task is rejected. A Lightcast skill merges with a row of the
  same name, an ESCO row included; a Lightcast certification is rejected, and
  stage `certatlas` may tag rows with it.
- Stage `list`: ESCO, O\*NET (Skills/Knowledge/Abilities/Tasks/DWAs/Tools/Tech),
  Lightcast, OpenSALT, Learning Commons, DigComp, BNCC, CSP, Oak, Skills
  England, and the hubs in `data/_foundations.json`. Each Oak unit is one skill
  with source `oak`, tags `oak:<unitSlug>` and `grade:*` (Year N is grade N−1;
  Year 1 is K). Each Skills England knowledge or skill statement is one skill
  with source `skillsengland`, tag `occupation:<slug>`, which stage `tag` reads
  as a direct occupation, and tag `skillsengland:level:<n>`. Each leaf standard
  of a current CSP set is one skill with source `csp`, tags `csp`, `grade:*`
  when the set names at most 4 grades, and `code:<statementNotation>` unless the
  notation lists several codes; a standard that parents another is a heading.
  Each BNCC objective is one skill with source `bncc`, tags `bncc:objective`,
  `bncc:subject:*`, `grade:*`, and `code:<codigo>`. Each DigComp LearningOutcome
  is one skill with tags `digcomp:outcome`, `digcomp:area:*`,
  `digcomp:competence:*`, and `digcomp:level:*`; stage `seed-edges` turns the
  levels into seed order. An OpenSALT item with no `educationLevel` takes its
  nearest `isChildOf` ancestor's. Each item of a framework that grades no item
  (SCED, Praxis) gets `opensalt:ungraded-framework`. OpenSALT statements parse
  as HTML with `deno-dom`; a `script`, `style`, or head element in one stops the
  stage. Learning Commons statements parse the same way and pass the same
  scaffolding filters (`cleanStandard`). A component is one skill with tag
  `learningcommons:component`, plus `grade:*` when it names at most 4 grades. A
  standard is one skill per distinct statement, tags `learningcommons:standard`,
  `grade:*` from each item that names at most 4 grades, and
  `code:<statementCode>`. A `buildsTowards` endpoint also gets
  `learningcommons:coherence` and skips the long-title drop. Other sources keep
  `<…>` as text.
- Stage `seed-edges`: Khan Academy, AL-CPL, Metacademy, course prerequisites,
  Oak (`oak_thread`: within one track — primary, then one exam board, exam
  subject, and tier — a unit precedes the next unit of each of its threads, and
  the pair is a seed edge only when Claude judged it a prereq in stage `enrich`,
  `1f_oak_thread.tsv`), OpenSALT within-framework grade ordering, Learning
  Commons `buildsTowards`, DigComp level order (within one competence, each
  outcome of a level precedes each outcome of the next; a merged outcome sits at
  its lowest level). Learning Commons resolves through `build/1m_lc_ids.tsv` and
  `3b_aliases.tsv`, not by label. A pair with an end that stage `list` dropped
  goes to `build/1e_unresolved.tsv` with reason `no-skill`. Pairs resolve to
  skill IDs by exact match (case, plurals, and -ing/-ed folded, unless two
  skills share the fold), then by embedding (cosine ≥ 0.90 and a shared token).
  An exact scan, split across one worker per core, finds each label's nearest
  skill. Unresolved pairs go to `build/1e_unresolved.tsv` with a reason for each
  end. A source that gives both A → B and B → A loses both, as does a course
  pair inside a seed cycle (`contested-order`): expert sources outrank course
  catalogs. Each Khan exercise resolves through the `khan:<slug>` tag of its
  OpenSALT item.
- Stage `trees`: LCSH (gunzip) and DBpedia (bzcat) SKOS broader chains, cached
  as `slug → ancestors[]`. The same pass picks each dump's 5000 most-used
  broader targets as the topic refs of stage `tag`.

**LLM enrichment** (stage `enrich`): fill missing Lightcast descriptions;
summarize each title over 120 characters or with a slug over 80 into a 3-7 word
name; expand short O\*NET task statements and OpenSALT standards; translate BNCC
objectives (first, since stage `list` needs them). Resumable via the `1b`–`1g`
caches. Stage `list` applies them on its next run.

**Prereq inference** (stage `prereq`): per-skill top-K candidates by cosine
similarity (within-topic + ancestor + cross-topic pools; an IVF index serves the
big pools), then the LLM picks true prerequisites. Then Claude names each
skill's prereqs (`5b_expand.tsv.gz`). Stage `snap` matches each name, and each
Oak `priorKnowledgeRequirements` statement, to a skill: an exact match, else
Claude picks from the name's 10 nearest skills (`5c_snap.tsv.gz`, keyed by name
slug). Stage `postproc` adds these named edges, less one whose prereq has a
higher Skills England level than its dependent (stage `prereq` keeps such a pair
out of the candidate pool too); one whose dependent has no anchor skips the
easier-than check, and the chain lift orders its bands. One across two languages
drops. Resumable via the three caches; a row that names an id outside the build,
or a pick no easier than its skill, drops, and its prompt goes out again.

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

**Lightcast mapping** (stage `lightcast`): each Lightcast skill that no ESCO row
holds by name is one prompt to Claude Haiku 5.5, with 10 ESCO skills by
embedding, the 5 nearest O\*NET rows that stage `onet` put under them, and the 3
nearest ESCO skill groups. The answer is `same` (an ESCO skill or one of the
O\*NET rows), `child` (an ESCO skill or group), or `none`
(`build/3e_lightcast_map.tsv.gz`, a paid cache keyed by ref). The stage writes
`build/3f_lightcast_links.tsv`, a link for each Lightcast ref of a list row: a
ref on an ESCO row is `same` that row. Stage `dedupe` merges each `same` row
into its target row and sets the `parent` of each `child` row; a `none` row
keeps no parent.

**Cert Atlas tags** (stage `certatlas`): each Cert Atlas objective is one prompt
to Claude Haiku 5.5, with its exam, domain, and sub-objectives, and the 10
nearest spine rows by embedding: ESCO skills, and the O\*NET and Lightcast rows
that stages `onet` and `lightcast` put under the spine. Claude picks 1 to 3 rows
that the objective tests, or `none` (`build/3g_certatlas_map.tsv.gz`, a paid
cache keyed by ref). An objective adds no row: stage `dedupe` puts its ref
`certatlas:<exam id>/<index>` on the row of each pick, and stage `finalize` adds
the slug of the exam id as a topic and `certatlas` as a source. An objective
with no pick, a refused prompt, or a title with no Latin letter lands in
`3b_rejected.tsv`. A Lightcast certification whose name matches exactly one exam
tags the rows of that exam, with no prompt (`certLinks`, `graph.ts`); stage
`certatlas` logs how many name no exam, several, or an exam that tagged nothing.

**Downward links** (stage `downward`): each ESCO skill and knowledge row is one
prompt to Claude Haiku 5.5, with 10 school standards (`schoolRow`, `lib.ts`: a
K–12 `grade:*` tag and no ESCO concept), each shown with its grade. The pool
holds each standard with a ref and a decoded subject other than CTE: CSP
`normalizedSubject`, else the CSP set's subject and titles; the Learning Commons
framework or component attribution; the Oak and BNCC subjects; the OpenSALT
framework title. The stage log prints the pool and what it leaves out. First
come the 6 nearest in an academic subject (math, ELA, science, social studies)
that the row's O\*NET Knowledge and Skills elements bridge to, queried with the
sum of the skill's and the element's embeddings; then the nearest of all to the
skill. An element bridges to an academic subject that is over-represented among
its nearest standards; a soft skill such as Persuasion bridges to none, and the
stage log prints the bridge. A row with no element takes those of its nearest
ancestor. Claude picks 1 to 3 standards that hold foundational knowledge of the
skill, never one that restates it, or `none` (`build/3i_downward_map.tsv.gz`, a
paid cache keyed by ESCO ref; NOTEs at `DOWNWARD_K` and `CSP_SUBJECT`,
`graph.ts`, and `downwardHash`, `lib.ts`). The stage writes
`build/3j_downward_links.tsv`. `readDownwardLinks` (`lib.ts`) gives each row its
own links, else those of its nearest ancestor, so an O\*NET or Lightcast row
under an ESCO skill takes the skill's.

**Merge step** (stage `dedupe`): token-sort signature merge + per-topic
Jaccard+cosine merge + code candidates (a Learning Commons or CSP row and an
OpenSALT row that share a `code:*` tag, cosine ≥ 0.90; a `hasStandardAlignment`
pair, cosine ≥ 0.96). Two groups whose `grade:*` tags share no grade never
merge: they are two steps of a progression. Two rows that hold an ESCO concept
never merge, an ESCO group merges with no row, and an O\*NET or Lightcast item
merges only through its `same` link. Canonical ID = shortest title; the
canonical row holds the refs of its group. Dropped IDs become aliases in
`3b_aliases.tsv`; stages `postproc` and `finalize` remap edges through it.

### data/download.ts — Dataset Downloader

Downloads all datasets from their sources; the command sits in `claude.md`.

### Checks

- `.githooks/pre-commit` — gitleaks, shellcheck, `deno task check`, and
  `deno task test`. It makes no network call and reads only committed files.
  `.githooks/pre-push` runs `deno audit`, which needs the network.
- `deno task check` — fmt, lint, typecheck.
- `deno task test` — runs stage `list` for real (no Ollama) in a temp dir, on
  every source but a fixed sample of 200 CSP sets, and asserts on its output
  (stage `status` reruns its title checks, `listDefects`, on every row), plus
  fixture runs of the other stages. Keep it under 10 s: start each fixture run
  at module load so the runs overlap; `run` lets `RUN_SLOTS` go at once, so the
  full list run keeps a core.
- `deno task status` — prints the grades that stage `status` stored in
  `build/status.json` at the end of the last build, plus one condition that
  fails when a file it graded, or the code that grades it, changed since. Exits
  1 when any condition scores below 1.0. snitch runs it hourly. To regrade:
  `sh chain.sh status`.
- Stage `status` — grades the build, stores the grades, and prints them. It ends
  each build (`chain.sh`, or `pipeline.ts` with no stage). Three conditions
  grade the edges against the LectureBank pairs, and three against the Junyi
  pairs: the matched-pair count, precision, and recall. `status` resolves the
  topic names with `resolveConcept`, then `embeddingFallback` (`lib.ts`, shared
  with stage `seed-edges`; it calls Ollama for names with no exact skill, and
  the embedding cache keeps later runs offline). Precision counts the
  `skills.tsv` edges whose pair an expert annotated. Recall counts the positive
  pairs inside the transitive closure.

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
- `difficulty` — integer band 1-20: when a typical learner can first learn the
  skill. Grade anchors (OpenSALT `educationLevel`, Learning Commons and BNCC
  grades) and Khan V-Position set it through kNN smoothing and isotonic PAV
  calibration; job zones and DigComp levels anchor nothing. One pass then puts
  each expert seed prereq at least one band below its dependent. A skill with
  its own label (grade, Khan position) sits in that label's band and never
  moves; kNN sets the others, workplace skills included. Pairs join in file
  order while every skill still fits a band; a pair that cannot fit, or sits in
  a cycle, is dropped and counted in `4_stats.json` (`seed_anchor_ties` when two
  anchors share a band, else `seed_anchor_conflicts`, per source in
  `seed_anchor_conflicts_by_source`). Stage `postproc` keeps every seed edge
  either way, as an edge or as a path after the transitive reduction, except an
  edge from a subject area (a skill whose id is the topic of 50 or more skills,
  `SUBJECT_MIN`) to a skill that carries it as a topic, and a course seed whose
  prereq sits in a higher band than its dependent. Stage `finalize` then lifts
  along the final edges: an unanchored skill sits at least one band above each
  prereq, and below each anchored skill above it, so a long chain carries a
  skill past grade 12. The lift moves a skill at most 4 bands (`LIFT_CAP`). A
  non-seed edge whose prereq ends above that limit drops; one that ends in the
  same band stays as a tie.
- `prereqs` — comma-separated prereq IDs. Strict DAG, no self-loops, all IDs
  resolve within the file.
- `occupations` — comma-separated slugs that the source names: ESCO, O\*NET, or
  Skills England. A dedupe group lists the first 3 of the union of its members'
  occupations.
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
  `lightcast:<id>`, `certatlas:<exam id>/<objective index>`,
  `csp:<set id>/<standard id>`, `learningcommons:<node id>`,
  `opensalt:<CFItem identifier>`, `oak:<unit slug>`, `bncc:<code>`,
  `skillsengland:<stdCode>/<K or S id>`, `digcomp:<@id>`. Foundations have none.
  An item that no row holds sits in `build/1n_rejected.tsv`,
  `build/3b_rejected.tsv`, or `build/7_rejected.tsv` with a reason. A
  `certatlas:` ref tags each row its objective tests, up to 3, and the ref of a
  Lightcast certification that names one exam tags each row of that exam (stage
  `certatlas`).
- `sources` — comma-joined source names, each a key of `SOURCE_LICENCE`
  (`lib.ts`): its licence and credit. See Attributions.

### build/ — Intermediate Stage Outputs

Caches for per-stage resumption. Key files:

- `1_skills.tsv` — post-parse, post-dedupe skill list (id, title, description,
  sources, tags). `1_stats.json` — its per-source counts.
- `1n_rejected.tsv` — each source item that stage list drops (`ref, reason`):
  long-title, scaffolding-type, certification, and so on. `7_rejected.tsv` — the
  same for stage finalize: `class-area`, `class-other`, `orphan-cruft`.
  `3b_rejected.tsv` — the same for stage dedupe: `onet-rare`, `claude-refused`,
  and for Cert Atlas objectives `certatlas-none` and `no-latin-letter`.
- `1m_lc_ids.tsv` — Learning Commons node id to skill id (`node_id, skill_id`),
  written by stage `list`.
- `1b_infill.tsv`, `1c_summarize.tsv`, `1d_onet_desc.tsv`,
  `1e_opensalt_desc.tsv`, `1f_oak_thread.tsv`, `1g_bncc_translate.tsv`,
  `1h_csp_english.tsv`, `1i_csp_translate.tsv` — LLM enrichment caches,
  `key<TAB>value`.
- `1e_seed_edges.tsv` — resolved expert-labeled prereq pairs from
  Khan/AL-CPL/Metacademy/courses/Oak/OpenSALT/Learning Commons/DigComp. A pair
  with `holdout` 1 (`heldOut`, `lib.ts`) is for stage `status` only.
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
- `3e_lightcast_map.tsv.gz` — Claude's Lightcast answers, in the form of
  `3c_onet_map.tsv.gz`; git tracks it with the paid caches.
  `3f_lightcast_links.tsv` — `ref, answer`: the answer of each Lightcast ref.
- `3g_certatlas_map.tsv.gz` — Claude's Cert Atlas answers,
  `ref<TAB><hash> tag <ref> <ref>`, `ref<TAB><hash> none`, or
  `ref<TAB><hash> refused`, where `<hash>` is the objective's `certatlasHash`
  (`lib.ts`); stage `certatlas` drops an answer whose objective changed. Git
  tracks it with the paid caches. `3h_certatlas_links.tsv` —
  `ref, targets, reason`: the targets of each objective, and of each Lightcast
  certification that names one exam, or the reason an objective tags nothing.
- `3i_downward_map.tsv.gz` — Claude's downward answers,
  `esco ref<TAB><hash> tag <ref> <ref>`, `<hash> none`, or `<hash> refused`,
  where `<hash>` is the `downwardHash` (`lib.ts`) of the prompt version and the
  skill text, and each `<ref>` is the first ref of a school standard row; git
  tracks it with the paid caches. `3j_downward_links.tsv` —
  `id, standards, reason, subject`: the standards of each ESCO skill and
  knowledge row, best first, or the reason it has none (`downward-none`,
  `claude-refused`); `subject` is `in` or `out` when the row has an academic
  bridge and a pick.
- `4_difficulty.tsv` (id, band, raw, anchored), `4_stats.json` (anchor agreement
  and seed counts, read by stage `status`). `raw` ignores seeds; only `band`
  holds the seed order, and `skills.tsv` adds the chain lift.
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

## Architecture

Evidence for each note: `research.md`.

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

- TODO: You build skill-tree from an ESCO spine: O\*NET, Lightcast, and Cert
  Atlas map onto it, and the education sources hang below it. Evals come first.
  1. NOTE: Rebuild in place, one stage at a time, and delete each old stage when
     its replacement passes the evals. Alternative: delete the old pipeline now.
     It loses the baseline that the new build must beat.
  2. Evals as status conditions, before any new stage. Gold data and checks:
     - Structure: a DAG, every id resolves, `parent` forms a forest, each source
       ref sits on one row.
     - Coverage per source: the share of ESCO skills and skill groups, O\*NET
       elements, DWAs, tasks, tools, and technologies, Lightcast skills, Cert
       Atlas objectives, DigComp outcomes, and standards that land on a row, or
       on a rejection with a reason; and the refs that stage list read
       (`read_refs`, `1_stats.json`) against the refs on its rows and
       rejections. Each ref of `3b_tagged_deduped.tsv` lands on a `skills.tsv`
       row or a rejection of stage finalize.
     - ESCO hierarchy: each ESCO broader pair stays an ancestor pair, or the
       broader concept is a topic of the row.
     - Occupation crosswalk: the official ESCO–O\*NET crosswalk. For each
       occupation pair, the O\*NET element of each essential ESCO skill rates
       importance 3 or more.
     - Difficulty: it rises with the O\*NET job zone of the occupations that
       need the skill (rank correlation), and `data/_sanity.tsv` holds.
     - Held-out prereq pairs: LectureBank, Junyi, AL-CPL, and Metacademy whole,
       plus 20% of Khan, Learning Commons coherence, Oak, and course pairs by a
       hash of the pair. No stage reads a held-out pair.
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
     after stages postproc, finalize, and status reran.

     | Measure                   | Baseline       | After step 4         | After step 5          | After step 8a         | After step 8b         | After step 9 sample   | Pass      |
     | ------------------------- | -------------- | -------------------- | --------------------- | --------------------- | --------------------- | --------------------- | --------- |
     | `parent` forest defects   | waiting        | 0                    | 0                     | 0                     | not graded            | 0                     | 0         |
     | Refs on two rows          | waiting        | 0                    | 0                     | 0                     | not graded            | 0                     | 0         |
     | Coverage of each source   | waiting        | 100% each            | 100% each             | 100% each             | not graded            | 100% each             | 100%      |
     | ESCO broader pairs kept   | waiting        | 20,819/20,819 (100%) | 20,819/20,819 (100%)  | 20,819/20,819 (100%)  | not graded            | 20,819/20,819 (100%)  | 100%      |
     | Crosswalk importance 3+   | waiting        | 410/477 (86.0%)      | 55,368/58,591 (94.5%) | 55,368/58,591 (94.5%) | not graded            | 55,368/58,591 (94.5%) | 80%       |
     | DWAs on an ESCO concept   | waiting        | waiting              | 2,027/2,087 (97.1%)   | 2,027/2,087 (97.1%)   | not graded            | 2,027/2,087 (97.1%)   | 90%       |
     | Job zone ρ                | −0.08 (11,594) | −0.11 (12,969)       | skipped               | skipped               | not graded            | −0.10 (13,007)        | 0.3       |
     | Sanity skills in band     | 12/23          | 12/23                | skipped               | skipped               | not graded            | 10/23                 | 80%       |
     | Held-out pairs as paths   | 24.7%          | 17.3%                | skipped               | skipped               | not graded            | 128/749 (17.1%)       | 50%       |
     | Held-out pairs backwards  | 0.5%           | 2.0%                 | skipped               | skipped               | not graded            | 19/749 (2.5%)         | under 2%  |
     | Edges from a later grade  | 0.2%           | 0.2%                 | skipped               | skipped               | not graded            | 0.2%                  | 0         |
     | LC alignments joined      | 8,551/25,371   | 8,551/25,371 (33.7%) | skipped               | 18,251/25,371 (71.9%) | not graded            | 18,251/25,371 (71.9%) | 95%       |
     | Merged rows over 2 grades | waiting        | waiting              | 11/21,671             | 0/21,843              | not graded            | 0                     | 0         |
     | Framework clashes         | waiting        | waiting              | 236/3,063             | 0/2,992               | not graded            | 0                     | 0         |
     | Reach a K–12 skill        | 98.8%          | 93.5%                | skipped               | skipped               | not graded            | 96.5%                 | 95%       |
     | ESCO rows linked down     | waiting        | waiting              | waiting               | waiting               | 13,428/13,939 (96.3%) | 13,428/13,939 (96.3%) | 80%       |
     | Links in academic bridge  | waiting        | waiting              | waiting               | waiting               | 1,926/2,488 (77.4%)   | 1,926/2,488 (77.4%)   | 80%       |
     | Gold pairs linked down    | waiting        | waiting              | waiting               | waiting               | 0/16                  | 0/16                  | 80%       |
     | Gold positives as paths   | 23/82 (28%)    | 23/82 (28%)          | skipped               | skipped               | not graded            | 25/82 (30%)           | 90%       |
     | Gold negatives as paths   | 0/75           | 0/75                 | skipped               | skipped               | not graded            | 0/74                  | under 10% |
  4. ESCO spine: one row per ESCO skill and skill group, `parent` from the ESCO
     hierarchy, and a `refs` column are done; ESCO `essential` relations stay
     out (architecture NOTE). NOTE: ESCO gives 4,759 concepts two or more
     broader concepts, and `parent` holds one; each other broader concept that
     is no ancestor through `parent` becomes a topic of the row. Alternative: a
     multi-parent column. It ends the forest that the forest condition and a
     tree UI need.
  5. O\*NET: stage `onet` is built (code and fixture tests); the crosswalk
     condition now grades the element topics that the mapping picks, and a new
     condition grades the share of DWAs on an ESCO concept. Until stage prereq
     pays for the classes of the new rows, a SKIP_LLM build stops at stage
     finalize, and stage status grades the spine evals from
     `3b_tagged_deduped.tsv` (NOTE at `TAGGED_DEDUPED`, `lib.ts`). NOTE: The
     occupation crosswalk scores the mapping. Alternative: an LLM judge of each
     mapping. It grades itself. NOTE: The DWA tier saves no prompt and no
     whole-spine search: a task searches the whole spine only when its O\*NET
     occupations have no crosswalked ESCO occupation, and the DWA tier fills at
     most ONET_DWA_K of the ONET_K slots. It still puts the task's DWA answers
     first.
  6. Lightcast: stage `lightcast` is built (code and fixture tests): the same
     match by name in stage list, then a Claude judge of `same`, `child`, or
     `none` against ESCO skills, the O\*NET rows under them, and ESCO skill
     groups (NOTEs at `LIGHTCAST_K`, `graph.ts`). Stage status grades the share
     of Lightcast skills on the spine, and agreement with
     `data/_gold_lightcast.tsv`. Until stage `lightcast` runs paid, a build has
     no `3f_lightcast_links.tsv`, and each spine eval scores 0.
     - TODO: You: label at least 100 rows of `data/_gold_lightcast.tsv`
       (`lightcast_id, esco_uri_or_none, relation, why`). Take the ids from
       `data/_gold_lightcast_sample.tsv`: 200 Lightcast skills (180 ST1, 20 ST2,
       in order of the SHA-256 of their id), each with its 3 nearest ESCO skills
       by embedding. The gold condition scores 0 until 100 rows exist. When none
       of the 3 fits, search `data/esco/skills_en.csv` before you write `none`:
       the 3 come from the same embedding search that picked the judge's
       candidates, so a label taken only from them cannot catch a right answer
       that the search never offered.
       1. Then the gold condition also reports how many gold targets sat outside
          the judge's candidates: a retrieval miss, not a judge miss.
  7. Cert Atlas: stage `certatlas` is built (code and fixture tests): each
     objective tags the 1 to 3 spine rows it tests (`refs`), and adds no row; a
     Lightcast certification that names one exam tags that exam's rows (NOTEs at
     `CERTATLAS_K` and `certLinks`, `graph.ts`). Stage status grades the share
     of objectives that tag a row (90%), and the share of tagged objectives
     under the home ESCO branch of their exam (80%). Until stage `certatlas`
     runs paid, a build has no `3h_certatlas_links.tsv`, and each spine eval
     scores 0.
     - TODO: You: run stage `list`, then stage `certatlas` without `SKIP_LLM`:
       4,829 prompts (4,867 objectives, 38 with no Latin letter) at about 700
       input tokens each (1,580 characters on average, scaled by the O\*NET and
       Lightcast calibration) and about 30 output tokens. At Haiku 5.5 batch
       rates ($0.05 in, $0.25 out per MTok) that is about $0.21. Then
       `sh chain.sh dedupe`.
  8. Education, downward.
     1. Done (8a): standards that agree merge into one row. Stage list puts a
        dropped Learning Commons standard on the row of a standard that an
        alignment ties it to; stage dedupe merges each aligned pair at any
        cosine, within the grade rule, and a CSP row with a Learning Commons row
        on a Common Core code (NOTEs at `attached`, `sources.ts`, and
        `GRADE_SPAN` and the code candidates, `graph.ts`). No row holds two
        standards of one framework (`lcClashes`, `lib.ts`): stage list's text
        merge of Learning Commons and its key merge refuse a clash, and the key
        merge keeps two rows apart that share no grade and no source statement.
        A Lightcast item merges by name with no graded row (NOTE at the key
        merge, `sources.ts`). A sub-standard row ("7.RP.A.2.c") takes the row of
        its parent code as `parent`, and stage finalize keeps each parent row
        (NOTEs in `stageDedupe`, `graph.ts`, and `stageFinalize`, `prereq.ts`).
        Stage status grades the alignments from `3b_tagged_deduped.tsv`, the
        grade span of each merged row, and the framework clashes. NOTE: Oak and
        BNCC merge by no cosine rule. Of 3,297 Oak and BNCC rows, 14 have a US
        standard of the same start grade at cosine 0.90 or more; of 20 read by
        hand at 0.88 or more, 15 are one skill, and 3 of the 5 misses are an Oak
        unit against one of its standards (a parent and a child). Alternative:
        cosine 0.90, one start grade, one subject. It merges about 14 rows at
        under 90% precision. Step 8b's judge links them instead.
        - TODO: 95% of Learning Commons alignments land on one row, or on a
          parent and its child (71.9% after 8a).
          1. 5,769 alignments name a standard that stage list drops (long title,
             scaffolding type) and that aligns to no standard on a row. A paid
             summary of each long title (stage enrich) gives it a row.
          2. 1,106 aligned pairs that name a common grade stay apart on a
             framework clash that no sub-standard parent resolves: a coarse
             standard aligns to two sibling or cousin standards of one framework
             ("G.GPE.A.3" to HSG-SRT.B.4 on another row), or to a row that holds
             another code of the framework (RI.K.1 and RL.K.1 rows). Decide
             whether such a pair counts as joined through a shared ancestor, or
             the coarse standard takes a row of its own.
          3. 239 pairs name no common grade, and 6 that name one stay apart on
             `GRADE_SPAN` or the spine.
          4. 994 summary titles of `1c_summarize.tsv` serve 2,363 source titles.
             Stage list now keeps two such standards apart, but their rows share
             a title ("Solving word problems with addition and subtraction"
             twice). A paid re-summary of the colliding keys, with the code's
             grade in the prompt, gives each a distinct title.
     2. Built (8b): stage `downward` links each ESCO skill and knowledge row to
        the 1 to 3 school standards that hold its foundational knowledge, by
        retrieval and a Claude judge, not by generation (NOTEs at `DOWNWARD_K`,
        `graph.ts`). NOTE: The 25 Nov tree pilot (Architecture) drifted when
        Claude named prereqs freely. Stage status grades the share of ESCO rows
        with a link (80%), the share of linked rows with an academic bridge that
        pick in its subjects (80%), and the hand-gold pairs from a school
        standard to an ESCO skill that a link and the standard's seed chain
        reach (80%). Prompt version 1 ran paid ($0.90 for 13,939 prompts, 1,169
        input tokens each); a hand check of 117 picks found 34% true
        prerequisites, 63% CTE standards, and 78% at grade 9–12. Version 2 (CTE
        out, academic bridge, element-led tier 1, foundation prompt) ran paid on
        every row (step 3 table). Hand checks of two 40-row samples found 28%
        and 37% true prerequisites, 10–15% restatements of the skill (39% in
        version 1), and 13–17% unrelated standards.
        - TODO: Each ESCO row's candidates show the foundations the skill builds
          on, not siblings of the skill. On version 2, 81% of rows have no
          academic bridge, so tier 1 never runs for them. About 8 of 15 sampled
          "none" rows have a foundation in the pool that the query never shows:
          measurement for "Measure performance space", buoyancy for tankers,
          forces for cranes, circuits for computer hardware. Tier 1 often shows
          generic standards ("Solve problems that arise in mathematics"). The
          hand-gold standard sits among a row's 10 candidates for 0 of 16
          hand-gold rows: 7 of them have no O*NET element, 4 only soft-skill
          ones, the skill's embedding ranks the gold standard 196th to 51,595th
          ("Addition" 344th for "Count money"), and 2 gold standards ("Record
          transactions in a journal") are CTE and left the pool.
          1. Design a foundation query: for example a foundation tier
             (data/_foundations.json and Learning Commons components, nearest by
             the element), a tier capped below the grade of the skill's nearest
             standards, or a query by the knowledge the skill needs rather than
             by the skill.
          2. Before paying, check it on the 16 hand-gold rows and the 8 sampled
             "none" rows: count the rows whose candidates hold the gold or the
             missed foundation.
          3. Bump `DOWNWARD_VERSION`: candidates sit outside `downwardHash`, so
             a cached answer stays fresh after a retrieval change unless the
             version changes.
  9. Prereqs between rows: reuse stage `prereq` on the new rows, then delete the
     old stages that lost. NOTE: The hand-gold condition of stage `downward`
     follows a link, then the linked standard's seed chain; only 57 of 21,608
     standards that version 1 linked have a seed chain. The condition becomes
     meaningful once stage `prereq` supplies the chains between standards.
     1. Built: stage `postproc` reads `readDownwardLinks` (`lib.ts`) and adds
        each link as an edge with source `downward`, under the band, raw, and
        grade-gap guards of a pick edge and the cycle breaker, not the
        keep-always rule of a seed. A row under an ESCO row through `parent`
        takes its links as its own edges (NOTE in `stagePostproc`, `prereq.ts`).
        NOTE: Links enter as edges, not as candidates of stage `prereq`.
        Alternative: candidate-pool entries. Each ESCO row's pool hash then
        changes, and its paid pick asks again (about 14,000 prompts) for a pair
        that the downward judge already judged. Alternative: seed edges. Stage
        `difficulty` then pushes each ESCO row above its standards' band, and
        stage `postproc` keeps a wrong link past every guard.
     1. Quote the full run from a pool-hash diff against
        `5_prereq_pools.tsv.gz`, not from the SKIP_LLM drop count: topic changes
        stale most picks.
     1. Built: the sample run. Stage status writes the skills that its graded
        pairs name (held-out, hand gold, LectureBank, Junyi) to
        `build/8_prereq_sample.tsv`. A paid run of stage prereq whose sample
        skills have a changed pool asks only the sample, each with its full
        candidate pool, and keeps every other row; the next run asks the rest
        (NOTE in `stagePrereq`, `prereq.ts`). Stage status then grades the
        held-out, gold, LectureBank, and Junyi conditions as before. NOTE: The
        sample grades order quality for a few dollars before the full run.
        Alternative: a random sample. It touches few graded pairs, so it
        measures nothing.
     1. Pay for the full run only when the sample beats the baseline in step 3.
     1. Done: filter 0a keeps a same-band prereq up to `RAW_DELTA` (0.5) above
        its dependent in raw score (NOTE at `RAW_DELTA`, `lib.ts`). On the
        sample build, δ 0, 0.25, 0.5, and 1.0 give 121, 124, 128, and 129
        held-out paths of 749, with 18, 18, 19, and 20 backwards. Hypernym off:
        130 and 22. Lift cap 8: 118 and 19.
     1. The full paid run waits until the held-out eval can pass. After the
        sample, 116 of 749 held-out pairs were paths (15.5%). A full run fixes
        only the 91 pairs that run through stale rows: its ceiling is 27.6%, a
        likely result 18–20%, at $26–31.
     1. Done: pool reach. Each pool takes `COS_K` (20) cosine slots after its 15
        topic-gated ones (NOTE in `candidateShare`), and `easier` (`lib.ts`)
        follows postproc: a lower band, or the same band at most `RAW_DELTA`
        above. Reach of the recomputed pools of the 749 held-out, 82 gold, and
        75 gold-negative pairs (a scratch harness on the repo's
        `candidateShare`; pool size over the 606 graded dependents, except the
        two full recomputes):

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
     1. NOTE: Stage `difficulty` keeps its same-band order; Khan rows do not
        order by `H-Position`. Alternative: order by it, which grades the
        held-out Khan pairs on their own input. 120 of the 286 Khan held-out
        pairs sit in one band with the prereq higher in raw, 61 of them more
        than `RAW_DELTA` higher. Stage difficulty anchors Khan rows on
        `V-Position`, a layout row that orders 518 of 1,436 Khan edges and
        reverses 426; `H-Position` orders 1,382. Only 9 rows take a Khan anchor
        (a grade anchor wins), so the switch alone moves little. To order Khan
        rows inside a band by `H-Position` reads the order of the held-out Khan
        pairs: the held-out eval would grade its own input.
     1. Then the paid sample run: `sh chain.sh prereq` asks only the 1,111
        sample skills, now with about 33 candidates each, then
        `sh chain.sh snap` and `sh chain.sh status`. Compare the held-out paths
        with the 128 of the sample build.
     1. Then the full run, at about $35–41, only if the sample beats 128. Until
        it runs, the status condition on cached picks reads 0.90: 32,046 of
        316,764 rows of `5_prereqs.tsv.gz` hold a pick of a higher band, which
        the old rule allowed and postproc dropped.
     1. Sanity misses: unanchored ESCO, O\*NET, and Lightcast rows split from
        their graded CSP twins (`reading-comprehension` in band 13, `grammar` in
        band 16), and the anchor of a grade 9–12 span pins the row at grade 9.
     1. The baseline is not like for like: it trained on 80% of the AL-CPL and
        Metacademy pairs, which the held-out eval now holds out whole. Compare
        the sample columns with each other, not with the baseline.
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
     `skills.tsv` non-commercial share-alike (Attributions).
  2. Decide the share-alike sources, whose licence CC BY-NC-SA 4.0 may not
     satisfy. Lightcast Open Terms §3.3 bars a restriction stricter than its
     own, and share-alike may count as one; its Wikipedia descriptions are CC
     BY-SA 3.0. Metacademy content is CC BY-SA 3.0 (repo README; 73 edges), and
     DBpedia is CC BY-SA 3.0 and GFDL (`dbpedia.org/about`; topic labels).
  3. Read the licences that a script cannot fetch: LCSH (`id.loc.gov/about`
     answers 403), the Khan Academy data map (a Google Sheet), and the DBpedia
     2016-10 folder.
  4. Then add each to the readme's Attributions. Courses is CC BY 4.0.
- TODO: You: ASN standards that CSP lacks appear in `skills.tsv`. Blocker: ASN's
  reply. You sent the bulk-access request through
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
