'use strict';
// Server-side HTML generation from SQLite data.
// All public functions receive plain-object data; no DB access here.

function esc(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;')
    .replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function fmtDate(iso) { return iso ? String(iso).slice(0, 10) : ''; }

function trunc(s, n) { s = String(s); return s.length > n ? s.slice(0, n) + '…' : s; }

function groupByCommunity(entities) {
  const map = new Map();
  for (const e of entities) {
    const comms = e.communities && e.communities.length > 0 ? e.communities : [e.community];
    for (const c of comms) {
      if (!map.has(c)) map.set(c, []);
      if (!map.get(c).some(x => x.id === e.id)) map.get(c).push(e);
    }
  }
  return map;
}

function commSlug(name) { return name.toLowerCase().replace(/\s+/g, '-'); }

// --- Shared sidebar ---

function sidebar(entities, activeId, depth) {
  const pre = depth > 0 ? '../' : '';
  const groups = groupByCommunity(entities);
  let nav = '';
  for (const [comm, members] of groups) {
    nav += `
      <div class="community-section">
        <button class="community-toggle open" onclick="toggleSection(this)">${esc(comm)} <span class="chevron">&#9654;</span></button>
        <div class="community-items open">`;
    for (const e of members) {
      const cls = e.id === activeId ? ' active' : '';
      nav += `\n          <a class="sidebar-link${cls}" href="${pre}entities/${e.id}.html">${esc(e.name)}</a>`;
    }
    nav += `\n        </div>\n      </div>`;
  }
  return `  <nav class="sidebar">
    <div class="sidebar-logo">
      <span class="logo-name">MemoryWiki</span>
      <span class="logo-sub">Agent memory system</span>
    </div>
    <div class="sidebar-nav">${nav}
    </div>
    <div class="sidebar-footer">
      <div class="search-wrapper">
        <input class="search-input" type="text" id="search" placeholder="Search rules…" autocomplete="off">
        <div class="search-dropdown" id="search-dropdown"></div>
      </div>
    </div>
  </nav>`;
}

// --- Rule list item ---

function ruleLi(rule, entityArchived) {
  const pinned = Boolean(rule.verified);
  const archived = Boolean(entityArchived);
  const prefix = archived ? '[ARCHIVED] ' : (pinned ? '[PINNED] ' : '');
  const logs = Array.isArray(rule.revision_logs) ? rule.revision_logs : [];
  const provenance = logs.map(l => {
    const prev = l.previous ? ` (prev: "${trunc(l.previous, 50)}")` : '';
    return `[${fmtDate(l.timestamp)}] ${l.action}${prev} — ${l.evidence || '—'}`;
  }).join('\n');

  return `        <li class="rule-row${pinned ? ' pinned' : ''}${archived ? ' archived' : ''}" id="${esc(rule.id)}" onclick="toggleRule(this)">
          <div class="rule-header">
            <span class="rule-expand-icon">&#9654;</span>
            <span class="rule-text">${prefix}${esc(rule.content)}</span>
            <div class="rule-meta">
              <span class="badge badge-${esc(rule.importance)}">${esc(rule.importance)}</span>
              <span class="source-pill">${fmtDate(rule.last_accessed)}</span>
            </div>
          </div>
          <div class="rule-body">
            <div class="rule-full-text">${prefix}${esc(rule.content)}</div>
            <div class="rule-meta-grid">
              <span class="meta-label">Importance</span><span><span class="badge badge-${esc(rule.importance)}">${esc(rule.importance)}</span></span>
              <span class="meta-label">Verified</span><span>${pinned ? 'Yes' : 'No'}</span>
              <span class="meta-label">Last accessed</span><span>${fmtDate(rule.last_accessed)}</span>
            </div>
            <div class="provenance">${esc(provenance)}</div>
            <div class="rule-actions">
              <a class="rule-action-link" href="#">Edit</a>
              <a class="rule-action-link" href="#">Delete</a>
            </div>
          </div>
        </li>`;
}

// --- Page renderers ---

function entityPage(entity, rules, allEntities) {
  const commLink = `../communities/${commSlug(entity.community)}.html`;
  const archivedBanner = entity.archived
    ? `\n    <div class="archived-banner">This entity is archived. Rules are preserved for reference only.</div>` : '';
  const commBadges = (entity.communities || [entity.community])
    .map(c => `<a class="badge badge-count" href="../communities/${commSlug(c)}.html">${esc(c)}</a>`).join(' ');
  const tags = Array.isArray(entity.tags) ? entity.tags : [];
  const tagList = tags.length
    ? `\n    <div class="tag-list">${tags.map(t => `<span class="tag-pill">${esc(t)}</span>`).join('')}</div>` : '';
  const description = entity.description
    ? `\n    <p class="entity-description">${esc(entity.description)}</p>` : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(entity.name)} — MemoryWiki</title>
<link rel="stylesheet" href="../styles.css">
</head>
<body>
<div class="layout">
${sidebar(allEntities, entity.id, 1)}

  <main class="main">
    <div class="breadcrumb"><a href="../index.html">MemoryWiki</a> / <a href="${commLink}">${esc(entity.community)}</a> / ${esc(entity.name)}</div>${archivedBanner}
    <div class="page-header">
      <h1>${esc(entity.name)}</h1>
      <div class="page-meta">
        <span class="page-tag">Entity</span>
        <span class="page-tag">${rules.length} rules</span>
        ${entity.archived ? '<span class="badge badge-archived">archived</span>' : ''}
      </div>
    </div>
${description}
${tagList}

    <div class="entity-communities">${commBadges}</div>

    <div class="rule-section">
      <div class="rule-section-title">Rules <span class="badge badge-count">${rules.length} rules</span></div>
      <ul class="rule-list">
${rules.map(r => ruleLi(r, entity.archived)).join('\n')}
      </ul>
    </div>
  </main>
</div>
<script src="../search.js"></script>
<script>
function toggleSection(btn) { btn.classList.toggle('open'); btn.nextElementSibling.classList.toggle('open'); }
function toggleRule(row) { row.classList.toggle('open'); }
</script>
</body>
</html>`;
}

function communityPage(communityName, entities, allEntities) {
  const cards = entities.map(e => {
    const desc = e.description ? `\n      <p class="entity-desc">${esc(e.description)}</p>` : '';
    const preview = e.rules.slice(0, 3).map(r => {
      const prefix = e.archived ? '[ARCHIVED] ' : (r.verified ? '[PINNED] ' : '');
      return `        <li class="rule-preview-item">${esc(prefix + trunc(r.content, 80))}</li>`;
    }).join('\n');
    const archivedStyle = e.archived ? ' style="opacity:0.65"' : '';
    const archivedBadge = e.archived ? ' <span class="badge badge-archived">archived</span>' : '';
    return `    <div class="entity-card"${archivedStyle}>
      <div class="entity-card-header">
        <h3><a href="../entities/${esc(e.id)}.html">${esc(e.name)}</a>${archivedBadge}</h3>
        <span class="badge badge-count">${e.rules.length} rules</span>
      </div>
${desc}
      <ul class="rule-preview-list">
${preview}
      </ul>
      <a class="view-all" href="../entities/${esc(e.id)}.html">View all rules &rarr;</a>
    </div>`;
  }).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${esc(communityName)} — MemoryWiki</title>
<link rel="stylesheet" href="../styles.css">
</head>
<body>
<div class="layout">
${sidebar(allEntities, null, 1)}

  <main class="main">
    <div class="breadcrumb"><a href="../index.html">MemoryWiki</a> / ${esc(communityName)}</div>
    <div class="page-header">
      <h1>${esc(communityName)}</h1>
      <div class="page-meta">
        <span class="page-tag">Community</span>
        <span class="page-tag">${entities.length} entities</span>
      </div>
    </div>
${cards}
  </main>
</div>
<script src="../search.js"></script>
<script>
function toggleSection(btn) { btn.classList.toggle('open'); btn.nextElementSibling.classList.toggle('open'); }
</script>
</body>
</html>`;
}

function indexPage(allEntities, recentProposals) {
  const groups = groupByCommunity(allEntities);

  const commCards = [...groups.entries()].map(([comm, members]) => {
    const links = members.map(e => `<a href="entities/${esc(e.id)}.html">${esc(e.name)}</a>`).join(', ');
    return `      <div class="card">
        <h3><a href="communities/${commSlug(comm)}.html">${esc(comm)}</a></h3>
        <p class="card-entities">Entities: ${links}</p>
      </div>`;
  }).join('\n');

  const actItems = recentProposals.slice(0, 8).map(p => {
    const label = { ADD_RULE: 'Rule added', UPDATE_RULE: 'Rule updated', DELETE_RULE: 'Rule deleted' }[p.action] || p.action;
    const entityObj = allEntities.find(e => e.name === p.entity);
    const entityUrl = entityObj ? `entities/${entityObj.id}.html` : '#';
    return `      <li class="activity-item">
        <span class="act-type">${esc(label)}</span>
        <span class="act-body"><span class="act-entity"><a href="${entityUrl}">${esc(p.entity)}</a></span> &mdash; <span class="act-rule">${esc(trunc(p.content, 70))}</span></span>
        <span class="act-time">${fmtDate(p.created_at)}</span>
      </li>`;
  }).join('\n') || '      <li class="activity-item"><span class="act-type">—</span><span class="act-body">No recent activity</span></li>';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>MemoryWiki</title>
<link rel="stylesheet" href="styles.css">
</head>
<body>
<div class="layout">
${sidebar(allEntities, null, 0)}

  <main class="main">
    <div class="page-header">
      <h1>MemoryWiki</h1>
      <p class="subtitle">A structured memory system for AI agents</p>
    </div>

    <div class="info-box">
      <strong>For AI agents:</strong> Before responding to any request, navigate to relevant entity pages
      to retrieve applicable rules. Apply rules silently. Rules marked <strong>[PINNED]</strong> always apply.
    </div>

    <section class="ask-memory">
      <div class="ask-memory-header">
        <div>
          <p class="section-title">Ask Memory</p>
          <p class="ask-memory-subtitle">Natural-language query over rules, graph edges, and evidence.</p>
        </div>
      </div>
      <form class="ask-memory-form" id="ask-memory-form">
        <input class="ask-memory-input" id="ask-memory-input" type="text" placeholder="Ask about a person, project, rule, or decision..." autocomplete="off">
        <button class="ask-memory-button" type="submit">Ask</button>
      </form>
      <div class="ask-memory-results" id="ask-memory-results"></div>
    </section>

    <p class="section-title">Communities</p>
    <div class="card-grid">
${commCards}
    </div>

    <p class="section-title">Recent Activity</p>
    <ul class="activity-list">
${actItems}
    </ul>
  </main>
</div>
<script src="search.js"></script>
<script>
function toggleSection(btn) { btn.classList.toggle('open'); btn.nextElementSibling.classList.toggle('open'); }
function initAskMemory() {
  const form = document.getElementById('ask-memory-form');
  const input = document.getElementById('ask-memory-input');
  const out = document.getElementById('ask-memory-results');
  if (!form || !input || !out) return;
  form.addEventListener('submit', async e => {
    e.preventDefault();
    const query = input.value.trim();
    if (query.length < 2) return;
    out.innerHTML = '<div class="ask-memory-empty">Searching memory...</div>';
    try {
      const res = await fetch('/api/memory/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query })
      });
      const data = await res.json();
      const facts = data.direct_rules && data.direct_rules.length ? data.direct_rules : (data.context?.facts || []);
      if (!facts.length) {
        out.innerHTML = '<div class="ask-memory-empty">No matching memory found.</div>';
        return;
      }
      out.innerHTML = facts.slice(0, 6).map(f => {
        const url = f.page_url || ('entities/' + f.entity_id + '.html#' + f.rule_id);
        const meta = [f.entity_name, f.importance, f.verified ? 'verified' : null].filter(Boolean).join(' · ');
        return '<a class="ask-memory-result" href="' + url + '">' +
          '<div class="ask-memory-result-meta">' + meta + '</div>' +
          '<div class="ask-memory-result-text">' + f.content + '</div>' +
        '</a>';
      }).join('');
    } catch (err) {
      out.innerHTML = '<div class="ask-memory-empty">Query failed.</div>';
    }
  });
}
document.addEventListener('DOMContentLoaded', initAskMemory);
</script>
</body>
</html>`;
}

// --- search.js (dynamically generated, embeds live SEARCH_INDEX) ---

function searchJS(allEntities) {
  const index = JSON.stringify(
    allEntities.map(e => ({
      entity: e.name,
      url: `entities/${e.id}.html`,
      rules: e.rules.map(r => (r.verified ? '[PINNED] ' : '') + r.content)
    })),
    null, 2
  );

  return `// MemoryWiki — BM25 search (auto-generated from SQLite, do not edit manually)
const SEARCH_INDEX = ${index};

const K1 = 1.5, B = 0.75;
const DOCS = [];
for (const entry of SEARCH_INDEX) {
  for (const rule of entry.rules) {
    DOCS.push({ entity: entry.entity, url: entry.url, text: entry.entity + ' ' + rule });
  }
}
function tokenize(str) {
  return str.toLowerCase().replace(/[^\\w\\s]/g, ' ').split(/\\s+/).filter(t => t.length > 1);
}
const _tf = [], _df = {}, _dl = [];
for (const doc of DOCS) {
  const terms = tokenize(doc.text); _dl.push(terms.length);
  const tf = {};
  for (const t of terms) tf[t] = (tf[t] || 0) + 1;
  _tf.push(tf);
  for (const t of Object.keys(tf)) _df[t] = (_df[t] || 0) + 1;
}
const _N = DOCS.length, _avgdl = _dl.reduce((a, b) => a + b, 0) / _N;
function bm25Score(query, i) {
  const terms = tokenize(query); let score = 0;
  for (const t of terms) {
    const tf = _tf[i][t] || 0; if (!tf) continue;
    const idf = Math.log((_N - (_df[t] || 0) + 0.5) / ((_df[t] || 0) + 0.5) + 1);
    score += idf * (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * _dl[i] / _avgdl));
  }
  return score;
}
function resolveUrl(url) {
  const p = window.location.pathname;
  return (p.includes('/entities/') || p.includes('/communities/')) ? '../' + url : url;
}
function trunc(s, n) { return s.length > n ? s.slice(0, n) + '\\u2026' : s; }
function initSearch() {
  const input = document.getElementById('search'), dd = document.getElementById('search-dropdown');
  if (!input || !dd) return;
  input.addEventListener('input', function() {
    const q = this.value.trim(); dd.innerHTML = '';
    if (q.length < 2) { dd.classList.remove('visible'); return; }
    const scored = DOCS.map((doc, i) => ({ doc, score: bm25Score(q, i) }))
      .filter(r => r.score > 0).sort((a, b) => b.score - a.score).slice(0, 3);
    if (!scored.length) { dd.classList.remove('visible'); return; }
    for (const { doc } of scored) {
      const a = document.createElement('a'); a.className = 'search-result'; a.href = resolveUrl(doc.url);
      a.innerHTML = '<div class="sr-entity">' + doc.entity + '</div><div class="sr-rule">' +
        trunc(doc.text.slice(doc.entity.length + 1), 80) + '</div>';
      dd.appendChild(a);
    }
    dd.classList.add('visible');
  });
  document.addEventListener('click', e => {
    if (!input.contains(e.target) && !dd.contains(e.target)) dd.classList.remove('visible');
  });
  input.addEventListener('keydown', e => {
    if (e.key === 'Escape') { dd.classList.remove('visible'); input.blur(); }
  });
}
document.addEventListener('DOMContentLoaded', initSearch);
`;
}

module.exports = { entityPage, communityPage, indexPage, searchJS };
