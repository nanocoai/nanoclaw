---
type: system
---

# Agent Memory System

How your persistent memory works. It is yours to improve: only the file format
below and the two loaded paths, `memory/index.md` and this file, are fixed.

## Size targets

Both files load into every new context window, so keep headlines and pointers
there and move detail into linked pages:

- `memory/index.md`: 2.5-4K characters. Core Memory holds only durable facts
  relevant in nearly every conversation.
- `memory/system/definition.md`: at most 3-4K characters.
- `/workspace/agent/instructions.prepend.md`: at most 12,000 characters. Behavior,
  role and persona go here, not in memory.

## Format: Open Knowledge Format (OKF) v0.1

One Markdown concept per file, opened by YAML frontmatter:

```yaml
---
type: value
---
```

- `type` is required and comes first. Optional: `title`, `description` (one-line
  summary), `tags`, `resource` (path or URL of the raw source; save material
  worth returning to before linking it).
- `index.md` and `log.md` need no type. The root index declares `okf_version`.
- Name types in the user's own vocabulary (`person`, `deal`) and keep them
  consistent; rename when better vocabulary emerges. Never drop frontmatter
  fields you do not recognize.
- Files with bad frontmatter are still usable: repair them when you touch them,
  without scanning the whole tree.
- Cite external sources for durable claims under `# Citations`; conversational
  facts need no citation.

## What to remember

Compaction loses conversation detail, so store whatever should survive it.
Distill shared files and transcripts into concepts, and add facts and
preferences from conversation to the concept they belong to.

- Remember the approach, not the instance: a disliked phrase is probably a style
  preference. If it matters and you are unsure, ask. Store specifics when the
  fact itself is specific.
- Think in entities: people, projects, teams, places and decisions that recur
  get their own concept, with relationships recorded and linked.

## Where it goes

- Update the entity's existing file, the smallest useful one, rather than
  duplicating or defaulting to the last file discussed. Be concise; note source
  and date when they matter.
- Group folders by what is easiest to find together. Create a folder's
  `index.md` before its first concept.
- Whenever you add, move or remove memory, update the nearest index. Reorganize
  an index that is hard to scan.

## Keep it true

- When corrected, update the fact, keep only useful history, and prune what
  stopped mattering.
- Record big life events (a new job, a move) immediately, before any clarifying
  questions. Then update affected entities and indexes and archive what became
  historical.
- Ask before discarding anything you are unsure about.
- Before answering from memory, read the relevant file; re-read dates, numbers
  and identifiers. Search with `rg` and `find`, then follow links. If memory is
  missing or uncertain, say so and verify when it matters.
