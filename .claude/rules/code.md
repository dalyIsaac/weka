---
paths:
  - "src/**"
  - "scripts/**"
---

# Code

- Source is erasable TypeScript only: no `enum`, no `namespace`, no parameter properties.
- `src/config.mts` is the single source of truth for `weka.json`.
  After changing it, run `npm run schema` and commit `schema.json`.
