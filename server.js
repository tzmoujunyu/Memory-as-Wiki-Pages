const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');
const { DatabaseSync } = require('node:sqlite');
const render = require('./render.js');

const LLM_BASE_URL = process.env.OPENAI_BASE_URL || '';
const LLM_API_KEY  = process.env.OPENAI_API_KEY  || '';
const LLM_MODEL    = process.env.OPENAI_MODEL    || 'gpt-4o-mini';
const EMBEDDING_MODEL = process.env.OPENAI_EMBEDDING_MODEL || '';

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'memwiki.db');
const SEED_FILE = path.join(DATA_DIR, 'entities.json');
const PORT = Number(process.env.PORT || 3000);
const QUERY_CACHE_TTL_MS = 5 * 60 * 1000;
const DERIVED_RELATIONS = [
  'has_rule',
  'base_entity',
  'mentions',
  'entity_link',
  'community_member',
  'belong_to',
];

// --- Database setup ---

const db = new DatabaseSync(DB_FILE);

// Run immediately so tables exist before prepared statements are compiled
initDB();

function slugify(name) {
  return String(name).toLowerCase().trim().replace(/[^\w\s-]/g, '').replace(/\s+/g, '-');
}

function communityId(name) {
  return 'community:' + slugify(name);
}

function hashId(prefix, parts) {
  return prefix + ':' + crypto.createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24);
}

function tableColumns(table) {
  return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name));
}

function addColumnIfMissing(table, column, ddl) {
  if (!tableColumns(table).has(column)) db.exec(ddl);
}

function recordMigration(version) {
  db.prepare('INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(version, new Date().toISOString());
}

function initDB() {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS entities (
      id        TEXT PRIMARY KEY,
      name      TEXT NOT NULL UNIQUE,
      url       TEXT NOT NULL,
      community TEXT NOT NULL,
      archived  INTEGER NOT NULL DEFAULT 0,
      description TEXT NOT NULL DEFAULT '',
      tags      TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS entity_communities (
      entity_id TEXT NOT NULL REFERENCES entities(id),
      community TEXT NOT NULL,
      PRIMARY KEY (entity_id, community)
    );

    CREATE TABLE IF NOT EXISTS rules (
      id            TEXT PRIMARY KEY,
      entity_id     TEXT NOT NULL REFERENCES entities(id),
      content       TEXT NOT NULL,
      importance    TEXT NOT NULL DEFAULT 'medium',
      verified      INTEGER NOT NULL DEFAULT 0,
      last_accessed TEXT NOT NULL,
      title         TEXT NOT NULL DEFAULT '',
      tags          TEXT NOT NULL DEFAULT '[]',
      status        TEXT NOT NULL DEFAULT 'active',
      evidence      TEXT NOT NULL DEFAULT '',
      revision_logs TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS proposals (
      id               TEXT PRIMARY KEY,
      action           TEXT NOT NULL,
      entity           TEXT NOT NULL,
      content          TEXT NOT NULL,
      evidence         TEXT,
      rule_id          TEXT,
      status           TEXT NOT NULL,
      reason           TEXT,
      conflict_rule_id TEXT,
      created_at       TEXT NOT NULL,
      applied_at       TEXT
    );

    CREATE TABLE IF NOT EXISTS communities (
      id          TEXT PRIMARY KEY,
      name        TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      category    TEXT NOT NULL DEFAULT 'entity',
      children    TEXT NOT NULL DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS edges (
      id            TEXT PRIMARY KEY,
      from_id       TEXT NOT NULL,
      from_type     TEXT NOT NULL,
      to_id         TEXT NOT NULL,
      to_type       TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      weight        REAL NOT NULL DEFAULT 1,
      source_id     TEXT,
      metadata      TEXT NOT NULL DEFAULT '{}',
      created_at    TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS episodes (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL DEFAULT '',
      content    TEXT NOT NULL,
      source     TEXT NOT NULL DEFAULT '',
      metadata   TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS rule_evidence (
      rule_id    TEXT NOT NULL REFERENCES rules(id),
      episode_id TEXT NOT NULL REFERENCES episodes(id),
      quote      TEXT NOT NULL DEFAULT '',
      confidence REAL NOT NULL DEFAULT 1,
      PRIMARY KEY (rule_id, episode_id)
    );

    CREATE TABLE IF NOT EXISTS memory_docs (
      id              TEXT PRIMARY KEY,
      doc_type        TEXT NOT NULL,
      node_id         TEXT NOT NULL,
      text            TEXT NOT NULL,
      metadata        TEXT NOT NULL DEFAULT '{}',
      embedding_json  TEXT,
      embedding_model TEXT,
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS query_cache (
      query_hash    TEXT PRIMARY KEY,
      query         TEXT NOT NULL,
      response_json TEXT NOT NULL,
      created_at    TEXT NOT NULL,
      expires_at    TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(from_type, from_id);
    CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(to_type, to_id);
    CREATE INDEX IF NOT EXISTS idx_edges_relation ON edges(relation_type);
    CREATE INDEX IF NOT EXISTS idx_memory_docs_type ON memory_docs(doc_type, node_id);
    CREATE INDEX IF NOT EXISTS idx_query_cache_expires ON query_cache(expires_at);
  `);

  recordMigration('v0.7_graph_foundation');
  recordMigration('v0.8_memory_docs_query');

  addColumnIfMissing('entities', 'description', "ALTER TABLE entities ADD COLUMN description TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('entities', 'tags', "ALTER TABLE entities ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing('rules', 'title', "ALTER TABLE rules ADD COLUMN title TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing('rules', 'tags', "ALTER TABLE rules ADD COLUMN tags TEXT NOT NULL DEFAULT '[]'");
  addColumnIfMissing('rules', 'status', "ALTER TABLE rules ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
  addColumnIfMissing('rules', 'evidence', "ALTER TABLE rules ADD COLUMN evidence TEXT NOT NULL DEFAULT ''");

  const { n } = db.prepare('SELECT COUNT(*) AS n FROM entities').get();
  if (n === 0 && fs.existsSync(SEED_FILE)) {
    const seed = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
    const insEntity    = db.prepare('INSERT INTO entities (id, name, url, community, archived, description, tags) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const insEntityComm = db.prepare('INSERT INTO entity_communities (entity_id, community) VALUES (?, ?)');
    const insRule      = db.prepare('INSERT INTO rules (id, entity_id, title, content, tags, status, importance, verified, last_accessed, evidence, revision_logs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
    for (const e of seed.entities) {
      insEntity.run(e.id, e.name, e.url, e.community, e.archived ? 1 : 0, e.description || '', JSON.stringify(e.tags || []));
      for (const c of (e.communities || [e.community])) insEntityComm.run(e.id, c);
      for (const r of e.rules) {
        insRule.run(
          r.id, e.id, r.title || '', r.content, JSON.stringify(r.tags || []), r.status || 'active',
          r.importance, r.verified ? 1 : 0, r.last_accessed, r.evidence || '',
          JSON.stringify(r.revision_logs || [])
        );
      }
    }
    console.log(`Seeded ${seed.entities.length} entities from entities.json`);
  }

  backfillCommunities();
  rebuildDerivedGraph();
  rebuildMemoryDocs();
}

function backfillCommunities() {
  const rows = [
    ...db.prepare('SELECT DISTINCT community AS name FROM entities').all(),
    ...db.prepare('SELECT DISTINCT community AS name FROM entity_communities').all(),
  ];
  const seen = new Set();
  const insert = db.prepare('INSERT OR IGNORE INTO communities (id, name, category) VALUES (?, ?, ?)');
  for (const row of rows) {
    if (!row.name || seen.has(row.name)) continue;
    seen.add(row.name);
    insert.run(communityId(row.name), row.name, 'entity');
  }
}

function parseWikiRefs(text) {
  const refs = [];
  const re = /\[\[([^\]]+)\]\]/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const name = m[1].trim();
    if (name) refs.push(name);
  }
  return refs;
}

function importanceWeight(importance) {
  return ({ high: 1.4, medium: 1, low: 0.7 })[importance] || 1;
}

function rebuildDerivedGraph() {
  const relationList = DERIVED_RELATIONS.map(r => `'${r}'`).join(',');
  db.exec(`DELETE FROM edges WHERE relation_type IN (${relationList})`);

  backfillCommunities();

  const now = new Date().toISOString();
  const entities = db.prepare('SELECT * FROM entities ORDER BY rowid').all();
  const allRules = db.prepare('SELECT * FROM rules ORDER BY rowid').all();
  const rulesByEntity = db.prepare('SELECT * FROM rules WHERE entity_id = ? ORDER BY rowid');
  const commsByEntity = db.prepare('SELECT community FROM entity_communities WHERE entity_id = ? ORDER BY rowid');
  const insertEdge = db.prepare(`
    INSERT OR REPLACE INTO edges
      (id, from_id, from_type, to_id, to_type, relation_type, weight, source_id, metadata, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const entityByName = new Map(entities.map(e => [e.name.toLowerCase(), e]));
  const entityById = new Map(entities.map(e => [e.id.toLowerCase(), e]));
  const ruleById = new Map(allRules.map(r => [r.id.toLowerCase(), r]));
  const entityNameById = new Map(entities.map(e => [e.id, e.name]));
  const ruleByQualifiedName = new Map();
  for (const rule of allRules) {
    if (rule.title) ruleByQualifiedName.set(rule.title.toLowerCase(), rule);
    const entityName = entityNameById.get(rule.entity_id);
    if (entityName && rule.title) ruleByQualifiedName.set(`${entityName} / ${rule.title}`.toLowerCase(), rule);
    if (entityName) ruleByQualifiedName.set(`${entityName} / ${rule.id}`.toLowerCase(), rule);
  }

  function resolveRef(ref) {
    const key = String(ref).toLowerCase();
    const entity = entityByName.get(key) || entityById.get(key);
    if (entity) return { type: 'entity', id: entity.id, row: entity };
    const rule = ruleById.get(key) || ruleByQualifiedName.get(key);
    if (rule) return { type: 'rule', id: rule.id, row: rule };
    return { type: 'unresolved', id: 'unresolved:' + slugify(ref), row: null };
  }

  function addEdge(fromId, fromType, toId, toType, relationType, weight, sourceId, metadata) {
    if (!fromId || !toId || (fromId === toId && fromType === toType)) return;
    const id = hashId('edge', [fromId, fromType, toId, toType, relationType, sourceId || '']);
    insertEdge.run(
      id, fromId, fromType, toId, toType, relationType, weight || 1, sourceId || null,
      JSON.stringify({ kind: 'derived', ...metadata }), now
    );
  }

  for (const entity of entities) {
    const communities = commsByEntity.all(entity.id).map(r => r.community);
    if (!communities.length && entity.community) communities.push(entity.community);

    for (const community of communities) {
      const cid = communityId(community);
      addEdge(cid, 'community', entity.id, 'entity', 'community_member', 1, entity.id, { community });
      addEdge(entity.id, 'entity', cid, 'community', 'belong_to', 1, entity.id, { community });
    }

    for (const ref of parseWikiRefs(entity.description)) {
      const target = resolveRef(ref);
      addEdge(entity.id, 'entity', target.id, target.type, 'mentions', target.type === 'unresolved' ? 0.2 : 1, entity.id, { ref, unresolved: target.type === 'unresolved' });
    }

    const rules = rulesByEntity.all(entity.id);
    for (const rule of rules) {
      const weight = importanceWeight(rule.importance);
      addEdge(entity.id, 'entity', rule.id, 'rule', 'has_rule', weight, rule.id, { importance: rule.importance });
      addEdge(rule.id, 'rule', entity.id, 'entity', 'base_entity', weight, rule.id, { importance: rule.importance });

      const refs = [...parseWikiRefs(rule.title), ...parseWikiRefs(rule.content)];
      for (const ref of refs) {
        const target = resolveRef(ref);
        addEdge(rule.id, 'rule', target.id, target.type, 'mentions', target.type === 'unresolved' ? 0.2 : weight, rule.id, { ref, unresolved: target.type === 'unresolved' });
        if (target.type === 'entity') {
          addEdge(entity.id, 'entity', target.id, 'entity', 'entity_link', weight, rule.id, { ref, rule_id: rule.id });
          addEdge(target.id, 'entity', entity.id, 'entity', 'entity_link', weight, rule.id, { ref, rule_id: rule.id });
        }
      }
    }
  }
}

function rebuildMemoryDocs() {
  const now = new Date().toISOString();
  const previous = new Map(db.prepare('SELECT * FROM memory_docs').all().map(d => [d.id, d]));
  const docs = [];
  const entities = db.prepare('SELECT * FROM entities ORDER BY rowid').all();
  const rulesByEntity = db.prepare('SELECT * FROM rules WHERE entity_id = ? ORDER BY rowid');
  const commsByEntity = db.prepare('SELECT community FROM entity_communities WHERE entity_id = ? ORDER BY rowid');
  const communities = db.prepare('SELECT * FROM communities ORDER BY name').all();
  const edges = db.prepare('SELECT * FROM edges ORDER BY rowid').all();
  const episodes = db.prepare('SELECT * FROM episodes ORDER BY created_at DESC').all();

  function addDoc(id, docType, nodeId, textParts, metadata) {
    const text = textParts.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim();
    if (!text) return;
    const old = previous.get(id);
    const keepEmbedding = old && old.text === text && old.embedding_model === EMBEDDING_MODEL;
    docs.push({
      id,
      docType,
      nodeId,
      text,
      metadata,
      embedding_json: keepEmbedding ? old.embedding_json : null,
      embedding_model: keepEmbedding ? old.embedding_model : null,
    });
  }

  const entityById = new Map(entities.map(e => [e.id, e]));
  for (const entity of entities) {
    const communitiesForEntity = commsByEntity.all(entity.id).map(r => r.community);
    const rules = rulesByEntity.all(entity.id);
    addDoc(
      `entity:${entity.id}`,
      'entity',
      entity.id,
      [entity.name, entity.description, entity.community, communitiesForEntity.join(' '), entity.tags],
      { entity_id: entity.id, name: entity.name, url: entity.url, communities: communitiesForEntity }
    );
    for (const rule of rules) {
      addDoc(
        `rule:${rule.id}`,
        'rule',
        rule.id,
        [
          entity.name,
          entity.description,
          communitiesForEntity.join(' '),
          rule.title,
          rule.content,
          rule.tags,
          rule.importance,
          rule.verified ? 'verified pinned' : '',
          rule.evidence,
        ],
        {
          rule_id: rule.id,
          entity_id: entity.id,
          entity_name: entity.name,
          importance: rule.importance,
          verified: rule.verified === 1,
          url: `${entity.url}#${rule.id}`,
        }
      );
    }
  }

  for (const community of communities) {
    addDoc(
      `community:${community.id}`,
      'community',
      community.id,
      [community.name, community.description, community.category, community.children],
      { community_id: community.id, name: community.name, category: community.category }
    );
  }

  function nodeLabel(type, id) {
    if (type === 'entity') return entityById.get(id)?.name || id;
    if (type === 'community') return db.prepare('SELECT name FROM communities WHERE id = ?').get(id)?.name || id;
    if (type === 'rule') {
      const r = db.prepare('SELECT content, title FROM rules WHERE id = ?').get(id);
      return r ? (r.title || r.content) : id;
    }
    return id;
  }

  for (const edge of edges) {
    const metadata = safeJSON(edge.metadata, {});
    addDoc(
      `edge:${edge.id}`,
      'edge',
      edge.id,
      [
        edge.relation_type.replace(/_/g, ' '),
        nodeLabel(edge.from_type, edge.from_id),
        nodeLabel(edge.to_type, edge.to_id),
        metadata.ref,
        metadata.community,
        metadata.importance,
        metadata.unresolved ? 'unresolved broken reference' : '',
      ],
      {
        edge_id: edge.id,
        relation_type: edge.relation_type,
        from_id: edge.from_id,
        from_type: edge.from_type,
        to_id: edge.to_id,
        to_type: edge.to_type,
        source_id: edge.source_id,
        weight: edge.weight,
      }
    );
  }

  for (const episode of episodes) {
    addDoc(
      `episode:${episode.id}`,
      'episode',
      episode.id,
      [episode.title, episode.content, episode.source, episode.metadata],
      { episode_id: episode.id, source: episode.source }
    );
  }

  const insert = db.prepare(`
    INSERT INTO memory_docs
      (id, doc_type, node_id, text, metadata, embedding_json, embedding_model, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `);
  db.exec('DELETE FROM memory_docs');
  for (const doc of docs) {
    insert.run(
      doc.id,
      doc.docType,
      doc.nodeId,
      doc.text,
      JSON.stringify(doc.metadata || {}),
      doc.embedding_json,
      doc.embedding_model,
      now
    );
  }
}

// --- Prepared statements (reused across requests) ---

const stmts = {
  allEntities:       db.prepare('SELECT * FROM entities ORDER BY rowid'),
  allCommunities:    db.prepare('SELECT * FROM communities ORDER BY name'),
  allEdges:          db.prepare('SELECT * FROM edges ORDER BY relation_type, weight DESC, rowid'),
  allEpisodes:       db.prepare('SELECT * FROM episodes ORDER BY created_at DESC'),
  allMemoryDocs:     db.prepare('SELECT * FROM memory_docs ORDER BY doc_type, rowid'),
  entityByName:      db.prepare('SELECT * FROM entities WHERE name = ?'),
  entityById:        db.prepare('SELECT * FROM entities WHERE id = ?'),
  communityById:     db.prepare('SELECT * FROM communities WHERE id = ?'),
  ruleByIdAnyEntity: db.prepare('SELECT * FROM rules WHERE id = ?'),
  entityNames:       db.prepare('SELECT name FROM entities'),
  commNames:         db.prepare('SELECT DISTINCT community FROM entity_communities'),
  commsByEntity:     db.prepare('SELECT community FROM entity_communities WHERE entity_id = ? ORDER BY rowid'),
  rulesByEntity:     db.prepare('SELECT * FROM rules WHERE entity_id = ? ORDER BY rowid'),
  ruleById:          db.prepare('SELECT * FROM rules WHERE id = ? AND entity_id = ?'),
  insertRule:        db.prepare('INSERT INTO rules (id, entity_id, title, content, tags, status, importance, verified, last_accessed, evidence, revision_logs) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  updateRule:        db.prepare('UPDATE rules SET content = ?, evidence = ?, last_accessed = ?, revision_logs = ? WHERE id = ?'),
  deleteRule:        db.prepare('DELETE FROM rules WHERE id = ?'),
  insertProposal:    db.prepare('INSERT INTO proposals (id, action, entity, content, evidence, rule_id, status, reason, conflict_rule_id, created_at, applied_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
  insertEpisode:     db.prepare('INSERT OR IGNORE INTO episodes (id, title, content, source, metadata, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
  insertRuleEvidence: db.prepare('INSERT OR IGNORE INTO rule_evidence (rule_id, episode_id, quote, confidence) VALUES (?, ?, ?, ?)'),
  allProposals:      db.prepare('SELECT * FROM proposals ORDER BY created_at DESC'),
  proposalsByStatus: db.prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC'),
  recentAccepted:    db.prepare('SELECT * FROM proposals WHERE status = ? ORDER BY created_at DESC LIMIT 8'),
  entityByIdOrName:  db.prepare('SELECT * FROM entities WHERE id = ? OR name = ?'),
  edgesByNode:       db.prepare('SELECT * FROM edges WHERE (from_id = ? AND from_type = ?) OR (to_id = ? AND to_type = ?) ORDER BY weight DESC, rowid LIMIT ?'),
  cacheByHash:       db.prepare('SELECT * FROM query_cache WHERE query_hash = ? AND expires_at > ?'),
  upsertCache:       db.prepare('INSERT OR REPLACE INTO query_cache (query_hash, query, response_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
  updateMemoryDocEmbedding: db.prepare('UPDATE memory_docs SET embedding_json = ?, embedding_model = ?, updated_at = ? WHERE id = ?'),
  clearCache:        db.prepare('DELETE FROM query_cache'),
};

// --- Helpers: serialization ---

function safeJSON(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; }
  catch { return fallback; }
}

function rowToRule(r) {
  return {
    id: r.id,
    title: r.title || '',
    content: r.content,
    tags: safeJSON(r.tags, []),
    status: r.status || 'active',
    importance: r.importance,
    verified: r.verified === 1,
    last_accessed: r.last_accessed,
    evidence: r.evidence || '',
    revision_logs: safeJSON(r.revision_logs, []),
  };
}

function rowToCommunity(c) {
  return {
    id: c.id,
    name: c.name,
    description: c.description || '',
    category: c.category || 'entity',
    children: safeJSON(c.children, []),
  };
}

function rowToEpisode(e) {
  return {
    id: e.id,
    title: e.title || '',
    content: e.content,
    source: e.source || '',
    metadata: safeJSON(e.metadata, {}),
    created_at: e.created_at,
  };
}

function getAllEntitiesWithRules() {
  return stmts.allEntities.all().map(e => ({
    id: e.id, name: e.name, url: e.url, community: e.community,
    description: e.description || '',
    tags: safeJSON(e.tags, []),
    archived: e.archived === 1,
    communities: stmts.commsByEntity.all(e.id).map(r => r.community),
    rules: stmts.rulesByEntity.all(e.id).map(rowToRule),
  }));
}

function getEntitiesJSON() {
  return { entities: getAllEntitiesWithRules() };
}

function getCommunitiesJSON() {
  return { communities: stmts.allCommunities.all().map(rowToCommunity) };
}

function nodeKey(type, id) {
  return `${type}:${id}`;
}

function makeNodeResolver(allEntities) {
  const entities = new Map(allEntities.map(e => [e.id, e]));
  const rules = new Map();
  for (const e of allEntities) for (const r of e.rules) rules.set(r.id, { ...r, entity_id: e.id, entity_name: e.name });
  const communities = new Map(stmts.allCommunities.all().map(c => [c.id, rowToCommunity(c)]));

  return function resolveNode(type, id) {
    if (type === 'entity') {
      const e = entities.get(id);
      return e ? { type, id, label: e.name, url: e.url, communities: e.communities, archived: e.archived } : { type, id, label: id };
    }
    if (type === 'rule') {
      const r = rules.get(id);
      return r ? { type, id, label: r.title || r.content.slice(0, 80), entity_id: r.entity_id, entity_name: r.entity_name, url: `entities/${r.entity_id}.html#${id}` } : { type, id, label: id };
    }
    if (type === 'community') {
      const c = communities.get(id);
      return c ? { type, id, label: c.name, category: c.category } : { type, id, label: id };
    }
    if (type === 'unresolved') return { type, id, label: id.replace(/^unresolved:/, ''), broken: true };
    return { type, id, label: id };
  };
}

function serializeEdge(edge, resolveNode) {
  return {
    id: edge.id,
    relation_type: edge.relation_type,
    weight: edge.weight,
    source_id: edge.source_id,
    metadata: safeJSON(edge.metadata, {}),
    from: resolveNode(edge.from_type, edge.from_id),
    to: resolveNode(edge.to_type, edge.to_id),
    created_at: edge.created_at,
  };
}

function saveProposal(p) {
  stmts.insertProposal.run(
    p.id, p.action, p.entity, p.content, p.evidence ?? null,
    p.rule_id ?? null, p.status, p.reason ?? null,
    p.conflict_rule_id ?? null, p.created_at, p.applied_at ?? null
  );
}

function clearQueryCache() {
  stmts.clearCache.run();
}

function createProposalEpisode(proposal) {
  if (!proposal.rule_id) return;
  const now = proposal.applied_at || new Date().toISOString();
  const episodeId = 'episode:' + proposal.id;
  const content = proposal.evidence || proposal.content || '';
  if (!content) return;
  stmts.insertEpisode.run(
    episodeId,
    `${proposal.action} ${proposal.entity}`,
    content,
    'memory.write',
    JSON.stringify({
      proposal_id: proposal.id,
      action: proposal.action,
      entity: proposal.entity,
      rule_id: proposal.rule_id,
      status: proposal.status,
    }),
    now
  );
  stmts.insertRuleEvidence.run(proposal.rule_id, episodeId, proposal.evidence || proposal.content || '', 1);
}

// --- Conflict detection ---

function tokenize(str) {
  return new Set(str.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter(t => t.length > 2));
}

function jaccard(a, b) {
  const intersection = [...a].filter(x => b.has(x)).length;
  return (new Set([...a, ...b]).size === 0) ? 0 : intersection / new Set([...a, ...b]).size;
}

function findConflict(rules, newContent) {
  const newTokens = tokenize(newContent);
  for (const rule of rules) {
    const sim = jaccard(tokenize(rule.content), newTokens);
    if (sim > 0.4) return { rule, similarity: sim };
  }
  return null;
}

// --- Server-side BM25 ---

function tokenizeWords(str) {
  return str.toLowerCase().replace(/[^\w\s]/g, ' ').split(/\s+/).filter(t => t.length > 1);
}

function serverBM25(query, allEntities, topN) {
  topN = topN || 5;
  const K1 = 1.5, B = 0.75;
  const docs = [];
  for (const e of allEntities) {
    for (const r of e.rules) {
      docs.push({ entityId: e.id, ruleId: r.id, text: e.name + ' ' + r.content });
    }
  }
  if (!docs.length) return [];

  const tfArr = [], df = {}, dl = [];
  for (const doc of docs) {
    const terms = tokenizeWords(doc.text);
    dl.push(terms.length);
    const tf = {};
    for (const t of terms) tf[t] = (tf[t] || 0) + 1;
    tfArr.push(tf);
    for (const t of Object.keys(tf)) df[t] = (df[t] || 0) + 1;
  }
  const N = docs.length, avgdl = dl.reduce((a, b) => a + b, 0) / N;
  const qTerms = tokenizeWords(query);

  const scored = docs.map((doc, i) => {
    let score = 0;
    for (const t of qTerms) {
      const f = tfArr[i][t] || 0; if (!f) continue;
      const idf = Math.log((N - (df[t] || 0) + 0.5) / ((df[t] || 0) + 0.5) + 1);
      score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * dl[i] / avgdl));
    }
    return { ...doc, score };
  }).filter(d => d.score > 0).sort((a, b) => b.score - a.score);

  const entityMap = new Map();
  for (const d of scored) {
    if (!entityMap.has(d.entityId)) entityMap.set(d.entityId, { score: d.score, ruleIds: [] });
    entityMap.get(d.entityId).ruleIds.push(d.ruleId);
  }

  return [...entityMap.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, topN)
    .map(([entityId, { score, ruleIds }]) => ({
      entity: allEntities.find(e => e.id === entityId),
      ruleIds: ruleIds.slice(0, 8),
      score,
    }));
}

// --- Edge-first hybrid retrieval ---

function rankDocsBM25(query, docs, topN) {
  if (!docs.length) return [];
  const K1 = 1.5, B = 0.75;
  const tfArr = [], df = {}, dl = [];
  for (const doc of docs) {
    const terms = tokenizeWords(doc.text);
    dl.push(terms.length || 1);
    const tf = {};
    for (const t of terms) tf[t] = (tf[t] || 0) + 1;
    tfArr.push(tf);
    for (const t of Object.keys(tf)) df[t] = (df[t] || 0) + 1;
  }

  const N = docs.length;
  const avgdl = dl.reduce((a, b) => a + b, 0) / N;
  const qTerms = tokenizeWords(query);
  return docs.map((doc, i) => {
    let score = 0;
    for (const t of qTerms) {
      const f = tfArr[i][t] || 0;
      if (!f) continue;
      const idf = Math.log((N - (df[t] || 0) + 0.5) / ((df[t] || 0) + 0.5) + 1);
      score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + B * dl[i] / avgdl));
    }
    return { ...doc, score: score * (doc.baseWeight || 1) };
  }).filter(d => d.score > 0).sort((a, b) => b.score - a.score).slice(0, topN || 24);
}

function buildRetrievalDocs(allEntities) {
  const resolveNode = makeNodeResolver(allEntities);
  const docs = [];

  for (const entity of allEntities) {
    for (const rule of entity.rules) {
      const boost = importanceWeight(rule.importance) + (rule.verified ? 0.25 : 0);
      docs.push({
        kind: 'fact',
        entityId: entity.id,
        ruleId: rule.id,
        baseWeight: boost,
        text: [
          entity.name,
          entity.description,
          entity.communities.join(' '),
          rule.title,
          rule.content,
          rule.tags.join(' '),
          rule.importance,
          rule.verified ? 'verified pinned' : '',
        ].filter(Boolean).join(' '),
      });
    }
  }

  for (const edge of stmts.allEdges.all()) {
    const from = resolveNode(edge.from_type, edge.from_id);
    const to = resolveNode(edge.to_type, edge.to_id);
    const metadata = safeJSON(edge.metadata, {});
    docs.push({
      kind: 'edge',
      edgeId: edge.id,
      edge,
      baseWeight: Math.max(0.35, edge.weight || 1),
      text: [
        edge.relation_type.replace(/_/g, ' '),
        from.label,
        to.label,
        metadata.ref,
        metadata.community,
        metadata.importance,
      ].filter(Boolean).join(' '),
    });
  }

  return docs;
}

function addScored(map, id, score, source) {
  if (!id) return;
  const prev = map.get(id) || { score: 0, sources: new Set() };
  prev.score += score;
  if (source) prev.sources.add(source);
  map.set(id, prev);
}

function addSeed(seeds, type, id) {
  if (type && id) seeds.set(nodeKey(type, id), { type, id });
}

function expandGraph(seedNodes, maxDepth, maxEdges) {
  const nodes = new Map();
  const edges = new Map();
  const queue = [];

  for (const seed of seedNodes) {
    const key = nodeKey(seed.type, seed.id);
    if (nodes.has(key)) continue;
    nodes.set(key, seed);
    queue.push({ ...seed, depth: 0 });
  }

  while (queue.length && edges.size < maxEdges) {
    const cur = queue.shift();
    if (cur.depth >= maxDepth) continue;
    if (cur.type === 'community' && cur.depth > 0) continue;
    const adjacent = stmts.edgesByNode.all(cur.id, cur.type, cur.id, cur.type, 40);
    for (const edge of adjacent) {
      if (edges.size >= maxEdges) break;
      edges.set(edge.id, edge);

      const endpoints = [
        { type: edge.from_type, id: edge.from_id },
        { type: edge.to_type, id: edge.to_id },
      ];
      for (const node of endpoints) {
        const key = nodeKey(node.type, node.id);
        if (nodes.has(key) || nodes.size >= 80) continue;
        nodes.set(key, node);
        queue.push({ ...node, depth: cur.depth + 1 });
      }
    }
  }

  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

function memoryVersion() {
  const rules = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(last_accessed), '') AS max_ts FROM rules").get();
  const edges = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(created_at), '') AS max_ts FROM edges").get();
  const entities = db.prepare('SELECT COUNT(*) AS n FROM entities').get();
  const episodes = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(created_at), '') AS max_ts FROM episodes").get();
  const docs = db.prepare("SELECT COUNT(*) AS n, COALESCE(MAX(updated_at), '') AS max_ts FROM memory_docs").get();
  return JSON.stringify({ rules, edges, entities, episodes, docs });
}

function queryCacheKey(query) {
  return crypto.createHash('sha256').update(JSON.stringify({
    query: query.toLowerCase(),
    version: memoryVersion(),
    model: LLM_BASE_URL ? LLM_MODEL : 'no-llm',
    embedding_model: EMBEDDING_MODEL || 'no-embedding',
    strategy: 'edge-first-hybrid-v4-agent-html',
  })).digest('hex');
}

function cacheResponse(query, response) {
  const now = new Date();
  stmts.upsertCache.run(
    queryCacheKey(query),
    query,
    JSON.stringify(response),
    now.toISOString(),
    new Date(now.getTime() + QUERY_CACHE_TTL_MS).toISOString()
  );
}

function cachedResponse(query) {
  const row = stmts.cacheByHash.get(queryCacheKey(query), new Date().toISOString());
  if (!row) return null;
  const response = safeJSON(row.response_json, null);
  if (!response) return null;
  return { ...response, cached: true };
}

function rowToMemoryDoc(row) {
  const metadata = safeJSON(row.metadata, {});
  return {
    id: row.id,
    doc_type: row.doc_type,
    node_id: row.node_id,
    text: row.text,
    metadata,
    embedding: safeJSON(row.embedding_json, null),
    embedding_model: row.embedding_model || null,
    baseWeight: docBaseWeight(row.doc_type, metadata),
  };
}

function docBaseWeight(docType, metadata) {
  if (docType === 'rule') {
    return importanceWeight(metadata.importance) + (metadata.verified ? 0.25 : 0);
  }
  if (docType === 'edge') {
    return Math.max(0.35, Number(metadata.weight) || 1);
  }
  if (docType === 'entity') return 0.75;
  if (docType === 'community') return 0.55;
  if (docType === 'episode') return 0.65;
  return 1;
}

function loadMemoryDocs() {
  return stmts.allMemoryDocs.all().map(rowToMemoryDoc);
}

async function tryEmbeddings(texts) {
  if (!EMBEDDING_MODEL || !LLM_BASE_URL || !LLM_API_KEY || !texts.length) return null;
  const body = JSON.stringify({ model: EMBEDDING_MODEL, input: texts });
  const result = await httpRequest(
    LLM_BASE_URL.replace(/\/$/, '') + '/embeddings',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${LLM_API_KEY}`, 'Content-Length': Buffer.byteLength(body) } },
    body, 20000
  ).catch(() => null);

  if (!result || result.status !== 200) return null;
  try {
    const resp = JSON.parse(result.body);
    return (resp.data || []).map(d => d.embedding).filter(Array.isArray);
  } catch {
    return null;
  }
}

async function ensureDocEmbeddings(docs) {
  if (!EMBEDDING_MODEL || !LLM_BASE_URL || !LLM_API_KEY) return { docs, enabled: false, updated: 0 };
  const missing = docs.filter(d => !Array.isArray(d.embedding) || d.embedding_model !== EMBEDDING_MODEL);
  let updated = 0;
  const now = new Date().toISOString();

  for (let i = 0; i < missing.length; i += 64) {
    const batch = missing.slice(i, i + 64);
    const embeddings = await tryEmbeddings(batch.map(d => d.text));
    if (!embeddings || embeddings.length !== batch.length) break;
    for (let j = 0; j < batch.length; j++) {
      const doc = batch[j];
      doc.embedding = embeddings[j];
      doc.embedding_model = EMBEDDING_MODEL;
      stmts.updateMemoryDocEmbedding.run(JSON.stringify(doc.embedding), EMBEDDING_MODEL, now, doc.id);
      updated += 1;
    }
  }

  return { docs, enabled: true, updated };
}

function cosine(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return 0;
  let dot = 0, an = 0, bn = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    an += a[i] * a[i];
    bn += b[i] * b[i];
  }
  if (!an || !bn) return 0;
  return dot / (Math.sqrt(an) * Math.sqrt(bn));
}

async function rankDocsSemantic(query, docs, topN) {
  if (!EMBEDDING_MODEL || !LLM_BASE_URL || !LLM_API_KEY) return { ranked: [], enabled: false, updated: 0 };
  const queryEmbedding = await tryEmbeddings([query]);
  if (!queryEmbedding || !queryEmbedding[0]) return { ranked: [], enabled: false, updated: 0 };
  const ensured = await ensureDocEmbeddings(docs);
  const ranked = ensured.docs
    .map(doc => ({ ...doc, score: cosine(queryEmbedding[0], doc.embedding) * (doc.baseWeight || 1) }))
    .filter(doc => doc.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, topN || 24);
  return { ranked, enabled: ensured.enabled, updated: ensured.updated };
}

function rrfFuse(rankLists, k) {
  const fused = new Map();
  for (const list of rankLists) {
    for (let i = 0; i < list.items.length; i++) {
      const doc = list.items[i];
      const entry = fused.get(doc.id) || { doc, score: 0, sources: new Set(), ranks: {} };
      entry.score += list.weight * (1 / ((k || 60) + i + 1));
      entry.sources.add(list.source);
      entry.ranks[list.source] = i + 1;
      fused.set(doc.id, entry);
    }
  }
  return [...fused.values()].sort((a, b) => b.score - a.score);
}

function asMemoryDocForBM25(doc) {
  return { ...doc, kind: doc.doc_type, text: doc.text, baseWeight: doc.baseWeight };
}

function addDocHit(doc, score, source, state, direct) {
  const metadata = doc.metadata || {};
  if (doc.doc_type === 'rule') {
    addScored(state.ruleScores, metadata.rule_id || doc.node_id, score, source);
    if (metadata.entity_id) addScored(state.entityScores, metadata.entity_id, score * 0.35, source);
    if (direct) {
      state.directRules.add(metadata.rule_id || doc.node_id);
      if (metadata.entity_id) state.directEntities.add(metadata.entity_id);
    }
    addSeed(state.seeds, 'rule', metadata.rule_id || doc.node_id);
  } else if (doc.doc_type === 'edge') {
    addScored(state.edgeScores, metadata.edge_id || doc.node_id, score, source);
    for (const endpoint of [
      { type: metadata.from_type, id: metadata.from_id },
      { type: metadata.to_type, id: metadata.to_id },
    ]) {
      if (!endpoint.type || !endpoint.id || endpoint.type === 'community' || endpoint.type === 'unresolved') continue;
      addSeed(state.seeds, endpoint.type, endpoint.id);
      if (endpoint.type === 'rule') addScored(state.ruleScores, endpoint.id, score * 0.5, source);
      if (endpoint.type === 'entity') addScored(state.entityScores, endpoint.id, score * 0.35, source);
    }
  } else if (doc.doc_type === 'entity') {
    const entityId = metadata.entity_id || doc.node_id;
    addScored(state.entityScores, entityId, score, source);
    if (direct) state.directEntities.add(entityId);
    addSeed(state.seeds, 'entity', entityId);
  } else if (doc.doc_type === 'community') {
    addSeed(state.seeds, 'community', metadata.community_id || doc.node_id);
  } else if (doc.doc_type === 'episode') {
    state.episodeScores.set(metadata.episode_id || doc.node_id, { score, source });
  }
}

function rulePageLink(entity, ruleId) {
  return entity ? `${entity.url}#${ruleId}` : `#${ruleId}`;
}

function anchorToken(value) {
  return String(value || '').replace(/[^A-Za-z0-9_-]/g, '-');
}

function agentRuleAnchor(ruleId) {
  return `agent-rule-${anchorToken(ruleId)}`;
}

function agentEdgeAnchor(edgeId) {
  return `agent-edge-${anchorToken(edgeId)}`;
}

function agentEpisodeAnchor(episodeId) {
  return `agent-episode-${anchorToken(episodeId)}`;
}

function routeSlug(name) {
  return String(name || '').toLowerCase().replace(/\s+/g, '-');
}

function agentEntityUrl(entityId) {
  return `/agent/entities/${encodeURIComponent(entityId)}`;
}

function agentCommunityUrl(communityName) {
  return `/agent/communities/${encodeURIComponent(routeSlug(communityName))}`;
}

function agentRuleUrl(entityId, ruleId) {
  return `${agentEntityUrl(entityId)}#${agentRuleAnchor(ruleId)}`;
}

function getSourceEpisodes(ruleIds, episodeScores) {
  const byId = new Map();
  if (ruleIds.length) {
    const placeholders = ruleIds.map(() => '?').join(',');
    const rows = db.prepare(`
      SELECT e.*, re.rule_id, re.quote, re.confidence
      FROM rule_evidence re
      JOIN episodes e ON e.id = re.episode_id
      WHERE re.rule_id IN (${placeholders})
      ORDER BY e.created_at DESC
    `).all(...ruleIds);
    for (const row of rows) {
      const ep = rowToEpisode(row);
      ep.rule_id = row.rule_id;
      ep.quote = row.quote || '';
      ep.confidence = row.confidence;
      byId.set(ep.id, ep);
    }
  }

  for (const [episodeId, hit] of episodeScores.entries()) {
    if (byId.has(episodeId)) continue;
    const row = db.prepare('SELECT * FROM episodes WHERE id = ?').get(episodeId);
    if (row) byId.set(episodeId, { ...rowToEpisode(row), score: Number(hit.score.toFixed(4)), source_signal: hit.source });
  }

  return [...byId.values()].slice(0, 8);
}

function buildPagesToVisit(facts, directEntities, relatedEntities) {
  const seen = new Set();
  const pages = [];
  function add(url, label, reason, agentUrl) {
    const key = agentUrl || url;
    if (!key || seen.has(key)) return;
    seen.add(key);
    pages.push({ url, label, reason, agent_url: agentUrl || url });
  }
  for (const fact of facts.slice(0, 8)) {
    add(fact.page_url, `${fact.entity_name} / ${fact.rule_id}`, 'matched_rule', fact.agent_url || agentRuleUrl(fact.entity_id, fact.rule_id));
  }
  for (const entity of directEntities) add(entity.url, entity.name, 'direct_entity', agentEntityUrl(entity.id));
  for (const entity of relatedEntities.slice(0, 6)) add(entity.url, entity.name, 'related_entity', agentEntityUrl(entity.id));
  return pages;
}

async function runGraphRAGQuery(query) {
  const allEntities = getAllEntitiesWithRules();
  const entityById = new Map(allEntities.map(e => [e.id, e]));
  const ruleById = new Map();
  for (const entity of allEntities) for (const rule of entity.rules) ruleById.set(rule.id, { ...rule, entity_id: entity.id });

  const state = {
    ruleScores: new Map(),
    entityScores: new Map(),
    edgeScores: new Map(),
    episodeScores: new Map(),
    seeds: new Map(),
    directRules: new Set(),
    directEntities: new Set(),
  };
  const signals = [];

  const memoryDocs = loadMemoryDocs();
  const bm25Ranked = rankDocsBM25(query, memoryDocs.map(asMemoryDocForBM25), 40);
  if (bm25Ranked.length) signals.push('bm25');

  const semantic = await rankDocsSemantic(query, memoryDocs, 40);
  if (semantic.enabled && semantic.ranked.length) signals.push('embedding');

  const fusedDocs = rrfFuse([
    { source: 'bm25', items: bm25Ranked, weight: 1 },
    { source: 'embedding', items: semantic.ranked, weight: 1.15 },
  ], 60).slice(0, 36);

  for (const hit of fusedDocs) {
    addDocHit(hit.doc, hit.score * 100, `rrf:${[...hit.sources].join('+')}`, state, true);
  }

  const llm = await tryLLMQuery(query, allEntities).catch(() => null);
  if (llm && Array.isArray(llm.results) && llm.results.length) {
    signals.push('llm_selector');
    for (const result of llm.results) {
      const entity = entityById.get(result.entity_id);
      if (!entity) continue;
      addScored(state.entityScores, entity.id, 2.5, 'llm_selector');
      state.directEntities.add(entity.id);
      addSeed(state.seeds, 'entity', entity.id);
      const selectedRules = Array.isArray(result.rule_ids) && result.rule_ids.length
        ? entity.rules.filter(rule => result.rule_ids.includes(rule.id))
        : entity.rules.slice(0, 8);
      for (const rule of selectedRules) {
        addScored(state.ruleScores, rule.id, 3, 'llm_selector');
        state.directRules.add(rule.id);
        addSeed(state.seeds, 'rule', rule.id);
      }
    }
  }

  const expansion = expandGraph([...state.seeds.values()], 2, 80);
  for (const node of expansion.nodes) {
    if (node.type === 'rule' && ruleById.has(node.id)) addScored(state.ruleScores, node.id, 0.2, 'graph_expansion');
    if (node.type === 'entity' && entityById.has(node.id)) addScored(state.entityScores, node.id, 0.2, 'graph_expansion');
  }
  for (const edge of expansion.edges) addScored(state.edgeScores, edge.id, Math.max(0.1, edge.weight * 0.1), 'graph_expansion');

  const facts = [...state.ruleScores.entries()]
    .map(([ruleId, hit]) => {
      const rule = ruleById.get(ruleId);
      if (!rule) return null;
      const entity = entityById.get(rule.entity_id);
      if (!entity) return null;
      const importanceBoost = importanceWeight(rule.importance) - 1;
      const finalScore = hit.score + importanceBoost + (rule.verified ? 0.25 : 0);
      return {
        rule_id: rule.id,
        entity_id: entity.id,
        entity_name: entity.name,
        content: rule.content,
        title: rule.title,
        tags: rule.tags || [],
        status: rule.status || 'active',
        evidence: rule.evidence || '',
        importance: rule.importance,
        verified: rule.verified,
        last_accessed: rule.last_accessed,
        score: Number(finalScore.toFixed(4)),
        sources: [...hit.sources],
        page_url: rulePageLink(entity, rule.id),
        agent_url: agentRuleUrl(entity.id, rule.id),
      };
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
    .slice(0, 16);

  const grouped = new Map();
  for (const fact of facts) {
    const entity = entityById.get(fact.entity_id);
    const rule = ruleById.get(fact.rule_id);
    if (!entity || !rule) continue;
    if (!grouped.has(entity.id)) {
      grouped.set(entity.id, {
        entity: { id: entity.id, name: entity.name, communities: entity.communities, archived: entity.archived },
        rules: [],
        score: 0,
        matched_rule_ids: [],
      });
    }
    const group = grouped.get(entity.id);
    group.rules.push(rowToRule({ ...rule, verified: rule.verified ? 1 : 0, revision_logs: JSON.stringify(rule.revision_logs), tags: JSON.stringify(rule.tags) }));
    group.score += fact.score;
    group.matched_rule_ids.push(fact.rule_id);
  }

  const resolveNode = makeNodeResolver(allEntities);
  const contextEdges = [...state.edgeScores.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, 40)
    .map(([edgeId, hit]) => {
      const edge = expansion.edges.find(e => e.id === edgeId) || stmts.allEdges.all().find(e => e.id === edgeId);
      if (!edge) return null;
      return { ...serializeEdge(edge, resolveNode), score: Number(hit.score.toFixed(4)), sources: [...hit.sources] };
    })
    .filter(Boolean);

  const nodeSet = new Map(expansion.nodes.map(n => [nodeKey(n.type, n.id), n]));
  for (const fact of facts) {
    nodeSet.set(nodeKey('rule', fact.rule_id), { type: 'rule', id: fact.rule_id });
    nodeSet.set(nodeKey('entity', fact.entity_id), { type: 'entity', id: fact.entity_id });
  }

  const nodes = [...nodeSet.values()].map(n => resolveNode(n.type, n.id));
  const directRules = facts.filter(f => state.directRules.has(f.rule_id)).slice(0, 12);
  const relatedRules = facts.filter(f => !state.directRules.has(f.rule_id)).slice(0, 12);
  const directEntities = [...state.directEntities]
    .map(id => entityById.get(id))
    .filter(Boolean)
    .map(e => ({ id: e.id, name: e.name, url: e.url, communities: e.communities, archived: e.archived }));
  const relatedEntities = nodes
    .filter(n => n.type === 'entity' && !state.directEntities.has(n.id))
    .map(n => ({ id: n.id, name: n.label, url: n.url, communities: n.communities || [], archived: Boolean(n.archived) }));
  const ruleIdsForEvidence = facts.map(f => f.rule_id);
  const sourceEpisodes = getSourceEpisodes(ruleIdsForEvidence, state.episodeScores);
  const pagesToVisit = buildPagesToVisit(facts, directEntities, relatedEntities);
  const methodTrace = {
    pipeline: ['bm25', 'embedding_optional', 'rrf', 'graph_expansion', 'rerank'],
    bm25_candidates: bm25Ranked.length,
    embedding_enabled: semantic.enabled,
    embedding_model: semantic.enabled ? EMBEDDING_MODEL : null,
    embedding_candidates: semantic.ranked.length,
    embedding_docs_updated: semantic.updated || 0,
    rrf_candidates: fusedDocs.length,
    graph_seed_count: state.seeds.size,
    graph_node_count: expansion.nodes.length,
    graph_edge_count: expansion.edges.length,
    llm_selector_used: signals.includes('llm_selector'),
  };
  const response = {
    query,
    method: 'graph_rag',
    cached: false,
    direct_rules: directRules,
    direct_entities: directEntities,
    related_rules: relatedRules,
    related_entities: relatedEntities,
    source_episodes: sourceEpisodes,
    pages_to_visit: pagesToVisit,
    method_trace: methodTrace,
    retrieval: {
      strategy: 'edge_first_hybrid',
      signals,
      rrf_k: 60,
      cache_ttl_ms: QUERY_CACHE_TTL_MS,
    },
    results: [...grouped.values()]
      .map(r => ({ ...r, score: Number(r.score.toFixed(4)) }))
      .sort((a, b) => b.score - a.score)
      .slice(0, 8),
    context: {
      facts,
      edges: contextEdges,
      nodes: {
        entities: nodes.filter(n => n.type === 'entity'),
        communities: nodes.filter(n => n.type === 'community'),
      },
      episodes: sourceEpisodes,
    },
  };

  cacheResponse(query, response);
  return response;
}

// --- Agent-readable HTML surface ---

function importanceRank(importance) {
  return ({ high: 3, medium: 2, low: 1 })[importance] || 0;
}

function sortAgentRules(a, b) {
  if (Number(b.verified) !== Number(a.verified)) return Number(b.verified) - Number(a.verified);
  if (importanceRank(b.importance) !== importanceRank(a.importance)) return importanceRank(b.importance) - importanceRank(a.importance);
  return String(b.last_accessed || '').localeCompare(String(a.last_accessed || ''));
}

function toAgentRule(entity, rule, extra) {
  const ruleId = rule.rule_id || rule.id;
  const entityId = rule.entity_id || entity.id;
  const entityName = rule.entity_name || entity.name;
  return {
    rule_id: ruleId,
    id: ruleId,
    entity_id: entityId,
    entity_name: entityName,
    title: rule.title || '',
    content: rule.content,
    tags: rule.tags || [],
    status: rule.status || 'active',
    evidence: rule.evidence || '',
    importance: rule.importance || 'medium',
    verified: Boolean(rule.verified),
    last_accessed: rule.last_accessed || '',
    score: extra?.score ?? rule.score ?? null,
    sources: extra?.sources || rule.sources || [],
    page_url: rule.page_url || rulePageLink(entity, ruleId),
    agent_url: rule.agent_url || agentRuleUrl(entityId, ruleId),
    agent_anchor: agentRuleAnchor(ruleId),
  };
}

function collectPinnedRules(allEntities, limit) {
  return allEntities
    .flatMap(entity => entity.rules.filter(rule => rule.verified).map(rule => toAgentRule(entity, rule)))
    .sort(sortAgentRules)
    .slice(0, limit);
}

function collectImportantRules(allEntities, limit) {
  return allEntities
    .flatMap(entity => entity.rules.map(rule => toAgentRule(entity, rule)))
    .sort(sortAgentRules)
    .slice(0, limit);
}

function serializeAgentEdges(edges, allEntities, limit) {
  const resolveNode = makeNodeResolver(allEntities);
  return edges.slice(0, limit).map(edge => ({
    ...serializeEdge(edge, resolveNode),
    agent_anchor: agentEdgeAnchor(edge.id),
  }));
}

function uniqueRelatedEntities(nodes, allEntities, excludedIds) {
  const byId = new Map(allEntities.map(entity => [entity.id, entity]));
  const seen = new Set(excludedIds || []);
  const out = [];
  for (const node of nodes) {
    if (node.type !== 'entity' || seen.has(node.id)) continue;
    const entity = byId.get(node.id);
    if (!entity) continue;
    seen.add(node.id);
    out.push({
      id: entity.id,
      name: entity.name,
      url: entity.url,
      agent_url: agentEntityUrl(entity.id),
      communities: entity.communities,
      archived: entity.archived,
    });
  }
  return out;
}

function agentPagesToVisit(items) {
  const seen = new Set();
  const pages = [];
  for (const item of items) {
    if (!item || !item.agent_url || seen.has(item.agent_url)) continue;
    seen.add(item.agent_url);
    pages.push(item);
  }
  return pages;
}

function buildAgentIndexContext(allEntities) {
  const communities = [...new Set(allEntities.flatMap(entity => entity.communities && entity.communities.length ? entity.communities : [entity.community]))]
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
  return {
    pinned_rules: collectPinnedRules(allEntities, 24),
    relevant_rules: collectImportantRules(allEntities, 24),
    related_entities: allEntities.map(entity => ({
      id: entity.id,
      name: entity.name,
      url: entity.url,
      agent_url: agentEntityUrl(entity.id),
      communities: entity.communities,
      archived: entity.archived,
    })),
    communities: communities.map(name => ({
      name,
      agent_url: agentCommunityUrl(name),
      url: `communities/${routeSlug(name)}.html`,
    })),
    pages_to_visit: agentPagesToVisit([
      ...communities.map(name => ({ label: name, reason: 'community', url: `communities/${routeSlug(name)}.html`, agent_url: agentCommunityUrl(name) })),
      ...allEntities.slice(0, 12).map(entity => ({ label: entity.name, reason: 'entity', url: entity.url, agent_url: agentEntityUrl(entity.id) })),
    ]),
  };
}

function buildAgentEntityContext(entity, allEntities) {
  const expansion = expandGraph([{ type: 'entity', id: entity.id }], 2, 80);
  const relatedEntities = uniqueRelatedEntities(expansion.nodes, allEntities, new Set([entity.id]));
  const rules = entity.rules.map(rule => toAgentRule(entity, rule)).sort(sortAgentRules);
  const communities = entity.communities && entity.communities.length ? entity.communities : [entity.community];
  const sourceEpisodes = getSourceEpisodes(rules.map(rule => rule.rule_id), new Map())
    .map(ep => ({ ...ep, agent_anchor: agentEpisodeAnchor(ep.id) }));

  return {
    entity: {
      id: entity.id,
      name: entity.name,
      url: entity.url,
      agent_url: agentEntityUrl(entity.id),
      description: entity.description,
      tags: entity.tags,
      communities,
      archived: entity.archived,
    },
    pinned_rules: rules.filter(rule => rule.verified),
    relevant_rules: rules,
    related_entities: relatedEntities,
    source_episodes: sourceEpisodes,
    pages_to_visit: agentPagesToVisit([
      ...rules.slice(0, 8).map(rule => ({ label: `${entity.name} / ${rule.rule_id}`, reason: 'entity_rule', url: rule.page_url, agent_url: rule.agent_url })),
      ...communities.map(name => ({ label: name, reason: 'community', url: `communities/${routeSlug(name)}.html`, agent_url: agentCommunityUrl(name) })),
      ...relatedEntities.slice(0, 8).map(item => ({ label: item.name, reason: 'related_entity', url: item.url, agent_url: item.agent_url })),
    ]),
    edges: serializeAgentEdges(expansion.edges, allEntities, 40),
    method_trace: {
      surface: 'agent_entity',
      graph_seed_count: 1,
      graph_node_count: expansion.nodes.length,
      graph_edge_count: expansion.edges.length,
    },
  };
}

function buildAgentCommunityContext(communityName, members, allEntities) {
  const rules = members
    .flatMap(entity => entity.rules.map(rule => toAgentRule(entity, rule)))
    .sort(sortAgentRules);
  const sourceEpisodes = getSourceEpisodes(rules.slice(0, 16).map(rule => rule.rule_id), new Map())
    .map(ep => ({ ...ep, agent_anchor: agentEpisodeAnchor(ep.id) }));

  return {
    community: {
      name: communityName,
      url: `communities/${routeSlug(communityName)}.html`,
      agent_url: agentCommunityUrl(communityName),
    },
    pinned_rules: rules.filter(rule => rule.verified),
    relevant_rules: rules.slice(0, 32),
    related_entities: members.map(entity => ({
      id: entity.id,
      name: entity.name,
      url: entity.url,
      agent_url: agentEntityUrl(entity.id),
      communities: entity.communities,
      archived: entity.archived,
    })),
    source_episodes: sourceEpisodes,
    pages_to_visit: agentPagesToVisit(members.map(entity => ({
      label: entity.name,
      reason: 'community_member',
      url: entity.url,
      agent_url: agentEntityUrl(entity.id),
    }))),
    method_trace: {
      surface: 'agent_community',
      community: communityName,
      entity_count: members.length,
      rule_count: rules.length,
    },
  };
}

async function getQueryContext(query) {
  const cached = cachedResponse(query);
  return cached || await runGraphRAGQuery(query);
}

// --- LLM query (OpenAI-compatible) ---

function httpRequest(urlStr, options, body, timeoutMs) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      hostname: u.hostname, port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search, method: options.method || 'GET',
      headers: options.headers || {},
    }, res => {
      let data = '';
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

async function tryLLMQuery(query, allEntities) {
  if (!LLM_BASE_URL || !LLM_API_KEY) return null;

  const entityList = allEntities.map(e =>
    `entity_id: ${e.id} | name: ${e.name}\n` +
    e.rules.map(r => `  rule_id: ${r.id} | ${r.content}`).join('\n')
  ).join('\n\n');

  const messages = [
    { role: 'system', content: 'You are a memory retrieval assistant. Return ONLY valid JSON, no explanation.' },
    { role: 'user', content:
      `Query: "${query}"\n\nMemory entities:\n${entityList}\n\n` +
      `Return the most relevant entities and specific rule IDs:\n` +
      `{"results":[{"entity_id":"...","rule_ids":["..."],"relevance":"brief reason"}]}`
    },
  ];

  const body = JSON.stringify({ model: LLM_MODEL, messages, temperature: 0 });
  const result = await httpRequest(
    LLM_BASE_URL.replace(/\/$/, '') + '/chat/completions',
    { method: 'POST', headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${LLM_API_KEY}`, 'Content-Length': Buffer.byteLength(body) } },
    body, 15000
  ).catch(() => null);

  if (!result || result.status !== 200) return null;
  try {
    const resp = JSON.parse(result.body);
    const text = resp.choices?.[0]?.message?.content || '';
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return null;
    return JSON.parse(m[0]);
  } catch { return null; }
}

// --- Proposal processing ---

function processProposal(proposal) {
  const { action, entity: entityName, content, evidence, rule_id } = proposal;

  if (!content || content.trim().length < 10) {
    return { status: 'rejected', reason: 'Content too short (minimum 10 characters).' };
  }

  const entity = stmts.entityByName.get(entityName);
  if (!entity) {
    const available = stmts.entityNames.all().map(r => r.name).join(', ');
    return { status: 'rejected', reason: `Entity "${entityName}" not found. Available: ${available}` };
  }

  if (action === 'ADD_RULE') {
    const existing = stmts.rulesByEntity.all(entity.id);
    const conflict = findConflict(existing, content);
    if (conflict) {
      const preview = conflict.rule.content.slice(0, 100) + (conflict.rule.content.length > 100 ? '…' : '');
      return { status: 'conflict', reason: `Similar rule already exists (similarity ${(conflict.similarity * 100).toFixed(0)}%): "${preview}"`, conflict_rule_id: conflict.rule.id };
    }
    const ruleId = 'rule-' + crypto.randomBytes(4).toString('hex');
    const now = new Date().toISOString();
    stmts.insertRule.run(
      ruleId, entity.id, '', content.trim(), '[]', 'active', 'medium', 0, now, evidence || '',
      JSON.stringify([{ action: 'created', evidence: evidence || '', timestamp: now }])
    );
    return { status: 'accepted', rule_id: ruleId };
  }

  if (action === 'UPDATE_RULE') {
    if (!rule_id) return { status: 'rejected', reason: 'UPDATE_RULE requires rule_id.' };
    const rule = stmts.ruleById.get(rule_id, entity.id);
    if (!rule) return { status: 'rejected', reason: `Rule "${rule_id}" not found in entity "${entityName}".` };
    const now = new Date().toISOString();
    const logs = safeJSON(rule.revision_logs, []);
    logs.push({ action: 'updated', previous: rule.content, evidence: evidence || '', timestamp: now });
    stmts.updateRule.run(content.trim(), evidence || rule.evidence || '', now, JSON.stringify(logs), rule_id);
    return { status: 'accepted', rule_id };
  }

  if (action === 'DELETE_RULE') {
    if (!rule_id) return { status: 'rejected', reason: 'DELETE_RULE requires rule_id.' };
    const rule = stmts.ruleById.get(rule_id, entity.id);
    if (!rule) return { status: 'rejected', reason: `Rule "${rule_id}" not found in entity "${entityName}".` };
    stmts.deleteRule.run(rule_id);
    return { status: 'accepted', rule_id };
  }

  return { status: 'rejected', reason: `Unknown action "${action}". Supported: ADD_RULE, UPDATE_RULE, DELETE_RULE.` };
}

// --- HTTP helpers ---

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => { try { resolve(JSON.parse(body)); } catch { reject(new Error('Invalid JSON body')); } });
    req.on('error', reject);
  });
}

function sendJSON(res, status, data) {
  const body = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Content-Length': Buffer.byteLength(body),
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

// --- Route handlers ---

async function handleWrite(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: e.message }); }

  const { action, entity, content, evidence, rule_id } = body;
  if (!action || !entity || !content) {
    return sendJSON(res, 400, { error: 'Required fields: action, entity, content' });
  }

  const id = 'prop_' + crypto.randomBytes(6).toString('hex');
  const proposal = { id, action, entity, content, evidence: evidence || '', rule_id: rule_id || null, created_at: new Date().toISOString() };
  const result = processProposal(proposal);
  Object.assign(proposal, result);
  if (result.status === 'accepted') {
    proposal.applied_at = new Date().toISOString();
    createProposalEpisode(proposal);
    rebuildDerivedGraph();
    rebuildMemoryDocs();
    clearQueryCache();
  }

  saveProposal(proposal);

  const httpStatus = { accepted: 201, conflict: 409, rejected: 422 }[result.status] ?? 422;
  return sendJSON(res, httpStatus, { proposal_id: id, ...result });
}

function handleGetProposals(req, res, url) {
  const statusFilter = url.searchParams.get('status');
  const rows = statusFilter ? stmts.proposalsByStatus.all(statusFilter) : stmts.allProposals.all();
  return sendJSON(res, 200, rows);
}

function handleGetEntities(req, res) {
  return sendJSON(res, 200, getEntitiesJSON());
}

function handleGetEntityByIdOrName(req, res, idOrName) {
  const row = stmts.entityByIdOrName.get(idOrName, idOrName);
  if (!row) return sendJSON(res, 404, { error: `Entity "${idOrName}" not found` });
  const communities = stmts.commsByEntity.all(row.id).map(r => r.community);
  const rules = stmts.rulesByEntity.all(row.id).map(rowToRule);
  return sendJSON(res, 200, {
    id: row.id, name: row.name, url: row.url,
    description: row.description || '',
    tags: safeJSON(row.tags, []),
    community: row.community, archived: row.archived === 1,
    communities, rules,
  });
}

async function handleQuery(req, res) {
  let body;
  try { body = await readBody(req); } catch (e) { return sendJSON(res, 400, { error: e.message }); }

  const query = String(body.query || '').trim();
  if (query.length < 2) return sendJSON(res, 400, { error: 'Required field: query (min 2 chars)' });

  const cached = cachedResponse(query);
  if (cached) return sendJSON(res, 200, cached);

  return sendJSON(res, 200, await runGraphRAGQuery(query));
}

function handleGetCommunities(req, res) {
  return sendJSON(res, 200, getCommunitiesJSON());
}

function handleGetEdges(req, res, url) {
  const relationType = url.searchParams.get('relation_type');
  const nodeId = url.searchParams.get('node_id');
  const nodeType = url.searchParams.get('node_type');
  const limit = Math.min(Number(url.searchParams.get('limit')) || 100, 500);
  const allEntities = getAllEntitiesWithRules();
  const resolveNode = makeNodeResolver(allEntities);
  let edges = stmts.allEdges.all();
  if (relationType) edges = edges.filter(e => e.relation_type === relationType);
  if (nodeId) {
    edges = edges.filter(e =>
      (e.from_id === nodeId && (!nodeType || e.from_type === nodeType)) ||
      (e.to_id === nodeId && (!nodeType || e.to_type === nodeType))
    );
  }
  return sendJSON(res, 200, { edges: edges.slice(0, limit).map(e => serializeEdge(e, resolveNode)) });
}

function handleGetGraph(req, res) {
  const allEntities = getAllEntitiesWithRules();
  const resolveNode = makeNodeResolver(allEntities);
  return sendJSON(res, 200, {
    nodes: {
      communities: stmts.allCommunities.all().map(rowToCommunity),
      entities: allEntities.map(e => ({
        id: e.id, name: e.name, url: e.url, community: e.community,
        communities: e.communities, archived: e.archived,
        description: e.description, tags: e.tags,
      })),
      rules: allEntities.flatMap(e => e.rules.map(r => ({ ...r, entity_id: e.id, entity_name: e.name }))),
      episodes: stmts.allEpisodes.all().map(rowToEpisode),
    },
    edges: stmts.allEdges.all().map(e => serializeEdge(e, resolveNode)),
  });
}

function findCommunityNameBySlug(slug) {
  return stmts.commNames.all().map(r => r.community)
    .find(name => routeSlug(name) === slug);
}

// --- Page route helpers ---

const MIME = { '.css': 'text/css', '.ico': 'image/x-icon', '.png': 'image/png' };

function serveFile(res, filepath) {
  if (!fs.existsSync(filepath)) { sendJSON(res, 404, { error: 'Not found' }); return; }
  const mime = MIME[path.extname(filepath)] || 'application/octet-stream';
  res.writeHead(200, { 'Content-Type': mime });
  res.end(fs.readFileSync(filepath));
}

function sendHTML(res, html) {
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

function sendJS(res, js) {
  res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
  res.end(js);
}

// --- Router ---

async function handleRequest(req, res) {
  if (req.method === 'OPTIONS') { res.writeHead(204); res.end(); return; }
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const { pathname } = url;

  // API routes
  if (req.method === 'POST' && pathname === '/api/memory/write')               return handleWrite(req, res);
  if (req.method === 'POST' && pathname === '/api/memory/query')               return handleQuery(req, res);
  if (req.method === 'GET'  && pathname === '/api/memory/proposals')           return handleGetProposals(req, res, url);
  if (req.method === 'GET'  && pathname === '/api/memory/communities')         return handleGetCommunities(req, res);
  if (req.method === 'GET'  && pathname === '/api/memory/edges')               return handleGetEdges(req, res, url);
  if (req.method === 'GET'  && pathname === '/api/memory/graph')               return handleGetGraph(req, res);
  if (req.method === 'GET'  && pathname === '/api/memory/entities')            return handleGetEntities(req, res);
  if (req.method === 'GET'  && pathname.startsWith('/api/memory/entities/')) {
    const idOrName = decodeURIComponent(pathname.slice('/api/memory/entities/'.length));
    return handleGetEntityByIdOrName(req, res, idOrName);
  }

  if (req.method !== 'GET') return sendJSON(res, 405, { error: 'Method not allowed' });

  // Static assets
  if (pathname === '/styles.css') return serveFile(res, path.join(__dirname, 'styles.css'));

  // Dynamic pages — generated fresh from SQLite on every request
  const allEntities = getAllEntitiesWithRules();
  const wantsAgentView = url.searchParams.get('view') === 'agent';

  if (pathname === '/agent' || pathname === '/agent/') {
    return sendHTML(res, render.agentIndexPage(buildAgentIndexContext(allEntities)));
  }

  if (pathname === '/agent/query') {
    const query = String(url.searchParams.get('q') || '').trim();
    const result = query.length >= 2 ? await getQueryContext(query) : null;
    return sendHTML(res, render.agentQueryPage(query, result, buildAgentIndexContext(allEntities)));
  }

  if (pathname.startsWith('/agent/entities/')) {
    const entityId = decodeURIComponent(pathname.slice('/agent/entities/'.length).replace(/\/$/, ''));
    const entity = allEntities.find(e => e.id === entityId);
    if (!entity) return sendJSON(res, 404, { error: `Entity "${entityId}" not found` });
    return sendHTML(res, render.agentEntityPage(buildAgentEntityContext(entity, allEntities)));
  }

  if (pathname.startsWith('/agent/communities/')) {
    const slug = decodeURIComponent(pathname.slice('/agent/communities/'.length).replace(/\/$/, ''));
    const commName = findCommunityNameBySlug(slug);
    if (!commName) return sendJSON(res, 404, { error: `Community "${slug}" not found` });
    const members = allEntities.filter(e => e.communities.includes(commName));
    return sendHTML(res, render.agentCommunityPage(buildAgentCommunityContext(commName, members, allEntities)));
  }

  if (pathname === '/' || pathname === '/index.html') {
    if (wantsAgentView) return sendHTML(res, render.agentIndexPage(buildAgentIndexContext(allEntities)));
    return sendHTML(res, render.indexPage(allEntities, stmts.recentAccepted.all('accepted')));
  }

  if (pathname === '/search.js') {
    return sendJS(res, render.searchJS(allEntities));
  }

  if (pathname.startsWith('/entities/') && pathname.endsWith('.html')) {
    const entityId = pathname.slice('/entities/'.length, -'.html'.length);
    const entity = allEntities.find(e => e.id === entityId);
    if (!entity) return sendJSON(res, 404, { error: `Entity "${entityId}" not found` });
    if (wantsAgentView) return sendHTML(res, render.agentEntityPage(buildAgentEntityContext(entity, allEntities)));
    return sendHTML(res, render.entityPage(entity, entity.rules, allEntities));
  }

  if (pathname.startsWith('/communities/') && pathname.endsWith('.html')) {
    const slug = pathname.slice('/communities/'.length, -'.html'.length);
    const commName = findCommunityNameBySlug(slug);
    if (!commName) return sendJSON(res, 404, { error: `Community "${slug}" not found` });
    const members = allEntities.filter(e => e.communities.includes(commName));
    if (wantsAgentView) return sendHTML(res, render.agentCommunityPage(buildAgentCommunityContext(commName, members, allEntities)));
    return sendHTML(res, render.communityPage(commName, members, allEntities));
  }

  return sendJSON(res, 404, { error: `No route for ${pathname}` });
}

// --- Start ---

http.createServer(async (req, res) => {
  try { await handleRequest(req, res); }
  catch (err) { sendJSON(res, 500, { error: err.message }); }
}).listen(PORT, () => {
  console.log(`MemoryWeb API  →  http://localhost:${PORT}`);
  console.log('');
  console.log('  POST /api/memory/write                     Submit a proposal');
  console.log('  POST /api/memory/query                     Ask Memory (edge-first Graph/RAG)');
  console.log('  GET  /agent[/*]                            Agent-readable HTML surface');
  console.log('  GET  /api/memory/proposals[?status=...]    List proposals');
  console.log('  GET  /api/memory/communities               List communities');
  console.log('  GET  /api/memory/edges                     List graph edges');
  console.log('  GET  /api/memory/graph                     Export graph context');
  console.log('  GET  /api/memory/entities                  List all entities');
  console.log('  GET  /api/memory/entities/:id              Get single entity by id or name');
  console.log('');
  console.log('  LLM:', LLM_BASE_URL ? `${LLM_BASE_URL} (model: ${LLM_MODEL})` : 'not configured (set OPENAI_BASE_URL, OPENAI_API_KEY, OPENAI_MODEL)');
});
