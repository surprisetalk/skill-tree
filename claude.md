# claude.md

The library of testable skills, `decompose/library.json`, is the way forward.
Assume that the pipeline below goes, and that its data sources stay to find
skills and to grade the library (first readme `TODO:` item).

skill-tree aggregates open datasets to build a skill prerequisite graph. See
`TODO:` comments and readme `TODO:` items for the backlog, `research.md` for
prior work, and `readme.md` for the dataset catalog, schemas, stage details, and
build files. Rows come from ESCO, O\*NET, and Learning Commons only, and seeds
from foundations and Learning Commons only; the readme's "Parked sources"
section lists the commit that holds each parked source.

## Commands

- `deno run -A pipeline.ts <stage>` runs one stage. `sh chain.sh` is the full
  build, and holds the stage order; `sh chain.sh <stage>` starts at a stage.
  Stage `trees` runs by hand when a SKOS dump changes.
- `deno task check` — fmt, lint, typecheck.
- `deno task test` — runs stage `list` for real (no Ollama) in a temp dir, on
  every source, and asserts on its output, plus fixture runs of the other
  stages. Keep it under 10 s: start each fixture run at module load so the runs
  overlap; `run` lets `RUN_SLOTS` go at once, so the full list run keeps a core.
- `deno task status` — prints the grades that stage `status` stored in
  `build/status.json` at the end of the last build; exits 1 when any condition
  scores below 1.0, or when a graded file or the grading code changed since.
  snitch runs it hourly. Regrade with `sh chain.sh status`.
- `deno run --allow-read decompose/library.ts` prints the steps, chance, times,
  and practice time of each whole skill in `decompose/library.json`, and exits 1
  when the library is untidy (`LIMITS`, `library.ts`). `deno task test` runs it.
- `deno task view` writes `build/library.html`, one page to explore the library
  (`decompose/viewer.ts`). Run it again after a change to the library.
- `deno task audit` serves `audit.ts` on port 8000. Its verdicts append to
  `data/_gold_edges.tsv`.
- `.githooks/pre-commit` makes no network call and reads only committed files.
  `.githooks/pre-push` runs `deno audit`.
- `data/download.ts` downloads the Learning Commons extract and the ESCO–O\*NET
  crosswalk, and skips existing files; git tracks every other dataset:
  `deno run --allow-read --allow-write --allow-net data/download.ts`

## Rules

- Ollama runs at `localhost:11434` for embeddings. Stages `enrich`, `onet`,
  `prereq`, and `snap` send prompts to Claude Haiku 5.5 through the Batches API
  (`resumableClaude`, `lib.ts`) and need `ANTHROPIC_API_KEY`. Each in-flight
  batch id sits in `<cache>.batches`, so a rerun collects it instead of paying
  again. A stage `onet` prompt that Claude refuses on both rounds of one run
  caches `refused`; stage `dedupe` rejects its row (`claude-refused`).
- A paid stage `prereq` run asks only the sample skills (`8_prereq_sample.tsv`,
  written by stage `status`) while their pools changed; the next run asks the
  rest. Quote its cost from the changed pools that a `SKIP_LLM=1` run of the
  stage prints. `poolHash` (`lib.ts`) folds in `PREREQ_VERSION`: raise it when
  the prompt or the candidate rules change.
- Bands come from tree depth (stage `finalize`). No band or raw score vetoes a
  content edge; the only grade veto is `gradeGap` (`prereq.ts`).
- Errors: a missing build file names the stage that writes it, and a missing
  `data/_*.tsv` the `jj restore` command. A missing cache reads as empty. Any
  other read error, a ragged TSV or CSV row, or an Ollama or Claude call that
  fails twice stops the stage.
- Build tables: each TSV that one stage writes and a later stage reads has one
  schema in `lib.ts`. `readTable` and `writeTable` check every cell, the header,
  the key, and the final newline. `writeTable` writes `path.tmp`, then renames.
  Stages `postproc` and `finalize` throw on an id outside
  `3b_tagged_deduped.tsv`. A new build table gets a schema; a new id goes
  through `slugify`.
- `SKIP_LLM=1` reuses the caches, less the stale rows, for a regression build
  without the generator. It rewrites the seven caches without the stale rows;
  before a commit, restore the paid rows with
  `jj restore build/3c_onet_map.tsv.gz build/5_prereqs.tsv.gz build/5b_expand.tsv.gz build/5c_snap.tsv.gz build/5d_testable.tsv.gz build/5_prereq_pools.tsv.gz build/5e_concepts.tsv.gz`.
  Stage `onet` under `SKIP_LLM=1` throws on a ref with no cached answer, with
  the count per kind; stage `postproc` links an unsnapped name to nothing, and
  stage `finalize` keeps an unclassified skill as a node; `6_stats.json` and
  `7_stats.json` store the counts, and two checks of one status condition go
  red. A third goes red when over 1% of job skills lack a concept answer. It
  keeps a pick row whose candidate pool changed and drops its pool hash
  (`5_prereq_pools.tsv.gz`), and "No model question is left open" goes red.
- The Learning Commons version sits in one constant, `LC_VERSION`, in
  `data/download.ts`. Its extract holds national sets only (`LC_KEEP`): Common
  Core, NGSS, C3, and Florida's grade 9–12 math. A national standard keeps its
  row at any length; stage `enrich` summarizes it.
- Git tracks the gzips, because jj refuses a new file over 1 MiB. A new gzip
  over 1 MiB needs
  `jj --config snapshot.max-new-file-size=64MiB file track <path>`.
- Licences: `data/junyi` and the parked LectureBank clone stay gitignored. Junyi
  bars commercial use, LectureBank states no licence, and no stage reads either.
- A seed source that gives both A → B and B → A loses both (`contested-order`).
- Each ESCO skill and skill group is one row (`spineApart`, `lib.ts`). A stage
  that drops a source item writes its ref to its rejection table with a reason
  (`1n_rejected.tsv`, `7_rejected.tsv`); a merge moves the refs to the surviving
  row.
- Grades: stage list's key merge keeps two rows apart when their `grade:*` tags
  share no grade and their source statements differ; one statement merges across
  grades. Stage dedupe merges two graded rows only at one lowest grade.
- `pipeline.ts` generates `skills.tsv`, `skills.tsv.gz`, and `build/`. Git
  ignores them, except the paid Claude caches that `.gitignore` lists.
- Strict DAG, no self-loops, all IDs resolve within the file. (`prereqs` in
  `skills.tsv`.)
