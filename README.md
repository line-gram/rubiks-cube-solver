# Rubik's Cube solver — v2

Entry for the make.fun competition `rubiks-cube-solver-01-run-20261129`.
A self-written Kociemba two-phase solver in a single `main.ts` (Node 22,
standard library only). It reads `/input/<id>/cube.txt` (54-letter Kociemba
facelet string) and writes `/output/<id>/solution.txt` (HTM moves,
whitespace-separated) for all 10 cubes in one run.

## What changed vs v1

v1 (practice score **658,015**, ~13 s) was a plain two-phase solver on the
given U/D axis: cubie model, twist/flip/slice + cp/ep/mp pruning tables,
phase-1 DFS to depth 12, best phase-2 per G1 state, node-counted budget.

v2 (practice score **708,329**, ~41 s) adds three things, all measured on
the kit practice set with the kit scorer:

1. **Phase-2 pair pruning tables.** Two new tables, `cp+mp` and `ep+mp`
   (each 40,320 x 24 entries, built at startup by BFS over the ten
   phase-2 moves), strengthen the phase-2 lower bound to
   `max(cp, ep, mp, cpMp, epMp)`. Same solutions, ~25% faster search.
2. **Three-axis solving.** Each cube is solved on three axes — the given
   U/D axis, the R/L axis and the F/B axis — and the shortest solution is
   kept. A whole-cube rotation is a face map `pi` plus a facelet
   permutation `sigma`, both derived (only the three `pi` arrays are
   hand-set). The rotation also relabels the colours by `pi`, because a
   bare rotation moves the centres and then the string parses as no cube
   at all (corner/edge parity mismatches). Found moves are mapped back
   through the inverse face map. This is the big win: +42,435 over v1.
3. **A node-budgeted depth-13 retry pass.** After the three-axis pass,
   the longest cubes (best >= 20 moves, longest first) get one retry at
   phase-1 depth 13 on their best axis, under a strict node budget
   (12M nodes per attempt, 18M total for the pass). This shaved i004
   21 -> 20 and i006 20 -> 19 on the practice set: +7,879.

## What was tried and dropped

- **Full-cube IDA\* refinement** (bounded optimal search from the
  two-phase bound, admissible heuristic from the small pruning tables):
  failed decisively — out of memory after 77 s on a 19-move bound. The
  phase-1 lower bound (7-8) is far too weak for IDA\* to depth 15-16,
  and the pattern databases that would fix it (e.g. an 88M-entry corner
  database) cannot be shipped under the 1 MiB repo cap nor built at
  runtime in 60 s. Not retried.
- **Deeper phase-1 for every cube** (depth 13 on all axes): +18,593 on
  the practice set but 88 s for one axis alone — over the 60 s budget.
  The selective retry pass above keeps the gain where it matters.

## How to run

```sh
node main.ts            # reads /input, writes /output
```

Locally the kit's env vars stand in for those paths:

```sh
MAKEFUN_INPUT_DIR=<kit>/practice/input MAKEFUN_OUTPUT_DIR=/tmp/out node main.ts
```

Score with the kit scorer:

```sh
MAKEFUN_OUTPUT_DIR=/tmp/out \
MAKEFUN_REFERENCE_DIR=<kit>/practice/reference \
MAKEFUN_SCORES_DIR=/tmp/scores \
node <kit>/program/scorer/score.ts
```

## Determinism and limits

- No clock is read anywhere; no tuning comes from the environment. The
  search is budgeted by node counts only, so two runs write
  byte-identical outputs (verified — see `v2-test-report.md`).
- The only environment reads are the input/output directory paths
  (`MAKEFUN_INPUT_DIR` / `MAKEFUN_OUTPUT_DIR`, defaulting to `/input`
  and `/output`) — the same pattern v1 used.
- Whole repo is a single `main.ts` plus this README, an MIT LICENSE and
  `.makefun/owner.json` — far under the 1 MiB cap. No files outside
  `/input`, `/output` and `/tmp` are read.
- Worst-case work is bounded by node caps (48M nodes for the whole run,
  ~48 s of search at the measured ~1M nodes/s plus ~2.5 s of table
  building on this VM). Realistic usage on the practice set is ~39M
  nodes / 41.5 s, and 29-36 s on two fresh generated sets, so there is
  margin to the 60 s wall budget on comparable hardware; a much slower
  grader CPU would eat into that margin.

## Honest assessment

708,329 on the practice set (two fresh generated sets: 753,006 and
715,573) beats v1 and is far above the house baseline (~567,000), so it
should place above the baseline. But the top-50 bar is ~836,000, which
needs ~16.8 moves average — essentially optimal solving. The best
two-phase decompositions cap around 18.5-19 moves average (~700-730k),
so top-50 is almost certainly out of reach for any two-phase solver
under the 1 MiB / 60 s limits. This entry is a solid improvement on v1,
not a top-50 contender.
