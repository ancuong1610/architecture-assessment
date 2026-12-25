# Test fixtures

`sample-source/` is a small Python library written for these tests. It talks to no real product.
`samplelib/` and `samplelib-real/` are the engine's output for it. To rebuild them, copy `sample-source/`
into an empty Git repository, commit, run `node bin/assessment.cjs structure <folder> --full`, and copy
`.codeboarding/analysis.json` and `.architecture-assessment/` back (`samplelib-real/` holds only
`analysis.json` and `flows.json`). Tests pin line numbers and symbol ids from this output.

Data of evaluated projects is not published in this repository.
