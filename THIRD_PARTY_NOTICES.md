# Third-party notices

The CodeBoarding v1 analysis reader follows the document format and relation filing rules defined by the MIT-licensed CodeBoarding engine. Copyright (c) 2025 CodeBoarding. [Engine license](https://github.com/CodeBoarding/CodeBoarding/blob/eca6bcb9/LICENSE)

The unified map uses elkjs 0.10.2, distributed under the Eclipse Public License 2.0. [elkjs source](https://github.com/kieler/elkjs/tree/0.10.2) · [License](https://www.eclipse.org/legal/epl-2.0/)

## CodeBoarding (MIT)

Copyright (c) 2025 CodeBoarding. Source: the MIT-licensed CodeBoarding engine, commit 2fbae6b7. Only the MIT engine source was read; the proprietary CodeBoarding extension and viewer were not.

- `src/engine/cluster.cjs` ports the directory-trie, frontier and replay mechanics of `static_analyzer/clustering/`.
- `src/polyglot.cjs` (the call-resolution block marked "Ported from CodeBoarding") ports the call resolution of `static_analyzer/engine/edge_builder.py` and `call_graph_builder.py`.

The CodeBoarding fork runner (`scripts/baseline/`) is kept for thesis baseline runs only. It is not part of the packaged extension.
