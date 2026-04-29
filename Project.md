# MemoryWeb / Memory as Wiki Pages

MemoryWeb, or memwiki, is a wiki-style long-term memory surface for LLM agents.
It organizes agent memory as navigable web pages instead of plain Markdown files
or opaque vector-store chunks. The intended interface is both human-readable and
agent-operable: an agent can search, click, inspect entity pages, follow links,
and apply retrieved rules during a task.

The current implementation is no longer the original static HTML MVP. It is a
small dynamic Node.js service backed by SQLite, with server-side rendered wiki
pages, graph-structured storage, and a machine API for memory writes and
Graph/RAG-style queries.

## Core Idea

The project treats memory as a structured wiki:

- `Community`: a coarse namespace or cognitive map, such as Work, Personal, or
  Projects.
- `Entity`: a wiki page for a person, project, concept, convention, or other
  named object.
- `Rule`: the atomic memory item attached to an entity. A rule stores content,
  importance, verification state, access time, and revision history.
- `Edge`: graph links between nodes, such as `has_rule`, `mentions`,
  `entity_link`, `community_member`, and `belong_to`.

The long-term goal is to combine a readable wiki surface with graph-structured
memory management: memory can be navigated visually, queried programmatically,
and reorganized dynamically by agents.

## Current Architecture

```text
.
├── server.js                 # HTTP server, SQLite setup, API routes, page routes
├── render.js                 # Server-side HTML and search.js generation
├── styles.css                # Shared wiki UI styling
├── package.json              # npm start -> node server.js
├── data/
│   ├── memwiki.db            # SQLite database used at runtime
│   ├── entities.json         # Seed data for first DB initialization
│   └── proposals.json        # Legacy/static proposal data, currently unused
├── FEATURES.md               # Implementation checklist and version log
├── Project.md                # This project overview
├── Agent.md                  # Older project overview, kept as reference
└── ref/
    ├── Memory as web pages.md
    ├── design/
    │   ├── 0422.md           # Proposal-based write design
    │   └── 0424.md           # HTML-edit/write-back design variant
    ├── memory-wiki-navigation/
    │   └── SKILL.md          # Agent navigation protocol reference
    └── autowiki_webarena-main/
        └── memory_bank/      # Reference implementation for graph/community logic
```

Runtime stack:

- Data layer: `data/memwiki.db` using SQLite via Node's built-in `node:sqlite`.
- Service layer: `server.js`, default port `3000`.
- Frontend layer: `render.js` and `styles.css`; pages are generated from SQLite
  on every request.
- Search layer: `/search.js` is generated dynamically from live SQLite data for
  low-latency sidebar search.
- Graph/RAG layer: `/api/memory/query` performs edge-first hybrid retrieval
  over rules, edges, and facts, then expands through SQLite graph edges and
  returns structured context.

Start the service with:

```bash
npm start
```

Note: the implementation uses `node:sqlite`, so the practical Node.js
requirement is modern Node 22+ or 24+.

## Implemented Features

### Data Model

Implemented:

- `entities` table.
- `rules` table.
- `proposals` table.
- `communities` table.
- `edges` table for derived graph links.
- `episodes` table reserved for temporal memory traces.
- `query_cache` table for Ask Memory result caching.
- `entity_communities` join table for multi-community entity membership.
- Entity `archived` state.
- Entity `description` and `tags`.
- Rule `title`, `tags`, `status`, and `evidence`.
- Rule `importance`: `high`, `medium`, `low`.
- Rule `verified`, rendered as `[PINNED]`.
- Rule `last_accessed`.
- Rule `revision_logs`, storing action, evidence, previous content, and
  timestamp.

### Machine API

Implemented:

- `POST /api/memory/write`
  - Supports `ADD_RULE`, `UPDATE_RULE`, and `DELETE_RULE`.
  - Writes must pass through the proposal processor.
  - Performs entity existence validation and minimum content length validation.
  - Performs Jaccard conflict detection with threshold `0.4`.
  - Persists proposal history.
- `GET /api/memory/proposals`
  - Supports `?status=` filtering.
- `GET /api/memory/entities`
- `GET /api/memory/entities/:id`
  - Accepts either entity id or entity name.
- `GET /api/memory/communities`
- `GET /api/memory/edges`
  - Supports `relation_type`, `node_id`, `node_type`, and `limit` filters.
- `GET /api/memory/graph`
- `POST /api/memory/query`
  - Uses edge-first hybrid retrieval over rules, edges, and facts.
  - Uses OpenAI-compatible LLM selector as an optional relevance signal when
    configured.
  - Expands through graph neighbors and returns structured facts, edges, nodes,
    and episodes.

Planned:

- LLM confidence scoring during write review.
- `memory.subscribe` style change notifications.
- Agent/community access control.
- HTML edit/write-back flow from the `0424.md` design.

### Web Surface

Implemented:

- Dynamic SSR routes:
  - `/`
  - `/index.html`
  - `/entities/*.html`
  - `/communities/*.html`
  - `/search.js`
- Sidebar grouped by community.
- Cross-listed entities appear in multiple community sections.
- Breadcrumb navigation.
- Entity pages with expandable rule rows.
- Entity descriptions and tags when present.
- Community pages with entity cards and rule previews.
- Archived entity rendering.
- Rule importance and verified visual markers.
- Home page recent activity from accepted proposals.

## Design References

### `ref/design/0422.md`

This design uses a safe machine-write protocol:

1. Agent submits a structured proposal.
2. System validates and checks conflicts.
3. Accepted proposals mutate the database.

The current implementation follows this direction.

### `ref/design/0424.md`

This design explores a stronger wiki-native interaction:

1. Agent edits HTML/page content directly.
2. Backend parses the modified HTML.
3. Parsed deltas become structured memory operations.
4. The same validation/conflict mechanism decides whether changes apply.

This is not implemented yet, but it matches the larger goal of treating the
wiki as the primary agent-operable memory interface.

### AutoWiki Reference

`ref/autowiki_webarena-main` is mainly useful for data relationship
organization, not as code to copy directly. The most relevant ideas are:

- Use `[[name]]` references to create `mentions` relationships.
- Delay graph edge construction through a `finalize_graph_links` phase.
- Build `has_rule` and `base_entity` edges between entities and rules.
- Derive weighted `entity_link` edges from rule/entity references.
- Expand retrieval results through graph neighbors.
- Generate community candidates via graph clustering, then let an agent manage
  add/update/delete decisions.

These mechanisms are now partially adapted to the current SQLite/Node
architecture. The implementation uses deterministic startup graph rebuilding
instead of AutoWiki's full graph maintenance job.

## Current Gaps

The main remaining retrieval gap is semantic vector retrieval. The current
Ask Memory path has BM25, optional LLM selector signals, graph-neighbor
expansion, structured context, and result caching, but it does not yet have an
EmbeddingIndex or reranker.

The second gap is temporal graph construction. `episodes` are stored as a
reserved table, but the pipeline that extracts entities/facts from episodes and
keeps temporal edge history is not implemented.

The third gap is dynamic evolution. Rule compression, forgetting, community
reclustering, graph maintenance jobs, and working memory pages are design goals
but not implemented.

## Recommended Next Steps

1. Add an embedding-backed retrieval boundary.
   - Introduce `EmbeddingIndex` behind the existing Ask Memory retrieval flow.
   - Keep BM25 and graph traversal as first-class signals.

2. Add episode extraction.
   - Store task/conversation traces as `episodes`.
   - Extract entities/facts with an LLM and convert them into temporal graph
     updates.

3. Add community evolution.
   - Start with deterministic community candidate generation from edges.
   - Later add embedding-assisted clustering and agent-managed community updates.

4. Add Ask Memory UI and graph neighborhood visualization.
   - Keep sidebar Search as low-latency page lookup.
   - Treat Ask Memory as the structured natural-language query surface.

5. Implement working memory pages separately.
   - Use the planned `Working/Agent*_memory` structure.
   - Track Observe / Think / Act / Track entries independently from long-term
     wiki memory.

## Security Note

`ref/env.md` currently contains API configuration examples, including what looks
like a real API key. If this project is shared or committed, that file should be
removed from version control or replaced with a sanitized `.env.example`.
