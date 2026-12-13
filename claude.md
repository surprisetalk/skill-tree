# claude.md

skill-tree aggregates open datasets to build a skill prerequisite graph. See
`TODO:` comments and readme `TODO:` items for the backlog, `research.md` for
prior work, and `readme.md` for the dataset catalog, schemas, stage details, and
build files. Rows come from ESCO, O\*NET, Lightcast, Learning Commons, and Khan
Academy exercises only; the readme's "Parked sources" section lists each parked
source, its reader or the commit to restore it from, and its paid caches.

## Commands

- `deno run -A pipeline.ts [stage]` runs one stage, or every stage in order.
- `deno task check` — fmt, lint, typecheck.
- `deno task test` — runs stage `list` for real (no Ollama) in a temp dir, on
  every source, and asserts on its output, plus fixture runs of the other
  stages. Keep it under 10 s: start each fixture run at module load so the runs
  overlap; `run` lets `RUN_SLOTS` go at once, so the full list run keeps a core.
- `deno task status` — prints the grades that stage `status` stored in
  `build/status.json` at the end of the last build; exits 1 when any condition
  scores below 1.0, or when a graded file or the grading code changed since.
  snitch runs it hourly. Regrade with `sh chain.sh status`.
- `deno task audit` serves `audit.ts` on port 8000. Its verdicts append to
  `data/_gold_edges.tsv`.
- `.githooks/pre-commit` makes no network call and reads only committed files.
  `.githooks/pre-push` runs `deno audit`.
- `data/download.ts` downloads all datasets and skips existing files:
  `deno run --allow-read --allow-write --allow-net --allow-run data/download.ts`

## Rules

- Ollama runs at `localhost:11434` for embeddings. Stages `enrich`, `onet`,
  `lightcast`, `downward`, and `prereq` send prompts through the Claude Batches
  API (`resumableClaude`, `lib.ts`) and need `ANTHROPIC_API_KEY`. Stage
  `lightcast` asks Claude Opus 5.5 (`LIGHTCAST_MODEL`); the others ask Haiku
  5.5. Each in-flight batch id sits in `<cache>.batches`, so a rerun collects it
  instead of paying again. A judge prompt (stages `onet`, `lightcast`,
  `downward`) that Claude refuses on both rounds of one run caches `refused`;
  stage `dedupe` rejects its row (`claude-refused`), and stage `downward` links
  its skill to no standard.
- A paid stage `prereq` run asks only the sample skills (`8_prereq_sample.tsv`,
  written by stage `status`) while their pools changed; the next run asks the
  rest. Quote its cost from a pool-hash diff, not from the SKIP_LLM drop count.
  `poolHash` (`lib.ts`) folds in `PREREQ_VERSION`: raise it when the prompt or
  the candidate rules change.
- Bands come from tree depth (stage `finalize`). No band or raw score vetoes a
  content edge; the only grade veto is `gradeGap` (`prereq.ts`).
- Errors: a missing build file names the stage that writes it. A missing cache
  reads as empty. Any other read error, a ragged TSV or CSV row, or an Ollama or
  Claude call that fails twice stops the stage.
- Build tables: each TSV that one stage writes and a later stage reads has one
  schema in `lib.ts`. `readTable` and `writeTable` check every cell, the header,
  the key, and the final newline. `writeTable` writes `path.tmp`, then renames.
  Stages `postproc` and `finalize` throw on an id outside
  `3b_tagged_deduped.tsv`. A new build table gets a schema; a new id goes
  through `slugify`.
- `SKIP_LLM=1` reuses the caches, less the stale rows, for a regression build
  without the generator. It rewrites the eight caches without the stale rows;
  before a commit, restore the paid rows with
  `jj restore build/3c_onet_map.tsv.gz build/3e_lightcast_map.tsv.gz build/3i_downward_map.tsv.gz build/5_prereqs.tsv.gz build/5b_expand.tsv.gz build/5c_snap.tsv.gz build/5d_testable.tsv.gz build/5_prereq_pools.tsv.gz`.
  Stages `onet` and `lightcast` under `SKIP_LLM=1` throw on a ref with no cached
  answer, with the count per kind; stage `downward` links such a skill to
  nothing (`unasked`), stage `postproc` an unsnapped name, and stage `finalize`
  keeps an unclassified skill as a node; `3j_stats.json`, `6_stats.json`, and
  `7_stats.json` store the counts, and three status conditions go red. It keeps
  a pick row whose candidate pool changed: only a paid run computes the pools
  (`5_prereq_pools.tsv.gz`) and drops such rows.
- The version sits in one constant, `LC_VERSION`, in `data/download.ts`.
- Git tracks the gzips, because jj refuses a new file over 1 MiB. A new gzip
  over 1 MiB needs
  `jj --config snapshot.max-new-file-size=64MiB file track <path>`.
- Uncompressed .csv files are gitignored. (`data/courses/`.)
- Oak: The API at open-api.thenational.academy needs `OAK_API_KEY` and allows
  1000 calls an hour, so `data/download.ts` crawls one file at a time and
  resumes.
- Licences: the Junyi and LectureBank data stay gitignored.
  - The licence bars commercial use, so git does not track it, and no stage
    reads it but stage `status`, which grades the edges against it.
  - A DataShop login downloads it by hand (tab Files).
  - The repo states no licence, so git does not track the clone;
    `data/download.ts` clones it (depth 1).
  - Stage `seed-edges` does not read it: the pairs are held out for stage
    `status`.
- A source that gives both A → B and B → A loses both, as does a course pair
  inside a seed cycle (`contested-order`): expert sources outrank course
  catalogs.
- Each ESCO skill and skill group is one row (`spineApart`, `lib.ts`). A stage
  that drops a source item writes its ref to its rejection table with a reason
  (`1n_rejected.tsv`, `7_rejected.tsv`); a merge moves the refs to the surviving
  row.
- Grades: stage list's key merge keeps two rows apart when their `grade:*` tags
  share no grade and their source statements differ; one statement merges across
  grades. Stage dedupe merges two rows only at one lowest grade, or, for an
  aligned pair, at a shared grade within `GRADE_SPAN`.
- `pipeline.ts` generates `skills.tsv`, `skills.tsv.gz`, and `build/`. Git
  ignores them, except the paid Claude caches that `.gitignore` lists.
- Strict DAG, no self-loops, all IDs resolve within the file. (`prereqs` in
  `skills.tsv`.)
