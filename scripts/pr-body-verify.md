Adds the three pieces the audit identified as missing:

## TRUE END-TO-END TEST

The complete Discover -> Hypothesise -> Test -> Measure -> Learn cycle on planted data. Proves:

- Discovery finds the planted relationship, labelled as **correlation** (never causation)
- Hypothesis proposed from the finding
- Experiment pre-registered with crossover design and analysis method
- Intervention events recorded during the experiment window
- Analysis produces a verdict (supported/refuted/inconclusive/invalid)
- Evidence graph updated
- Recommendations cite their evidence honestly
- Planted null: Pulse correctly **refuses** to discover sleep -> accuracy
- Provenance: every finding traces to evidence with date ranges and sources

## REFERENCE STATISTICS

Engine calculations validated against independently computed values:

- Anscombe quartet I: r = 0.8164 (the canonical demonstration)
- Welch t-test on Student's sleep data (published p ~ 0.007)
- BH correction: monotonicity, FDR bound on 100 nulls, classic table
- Pearson sign symmetry and perfect-correlation bounds
- Spearman captures monotonic that Pearson underestimates

## GENUINE-HISTORY PATH

Sparse/irregular/messy data handling:

- 5+ day gaps don't crash discovery; quality flags them
- Re-imported measurements don't double-count
- Irregular density doesn't inflate confidence beyond "new"
- Pure noise produces no fabricated findings (FDR bound respected)
- Changed metric values detected as rawHash updates
- Protocol path ingests messy real-world exports

Tests: 1534 -> 1561.
