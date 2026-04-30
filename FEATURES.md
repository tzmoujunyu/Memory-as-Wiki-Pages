# MemoryWeb 功能实现状态 / Roadmap

设计来源：`ref/Memory as web pages.md`、`ref/design/0424.md`
数据层：`data/memwiki.db`（SQLite，首次启动从 `data/entities.json` seed，启动时自动 schema migration）
服务层：`server.js`（Node.js built-in `node:sqlite`，port 3000，`npm start`）
前端层：`render.js`（SSR 模板，所有页面实时从 SQLite 生成）· `styles.css`

---

## 下一阶段方向

MemoryWeb v0.9 已从 `SQLite + SSR + BM25/LLM selector` 推进到本地 Graph/RAG prototype，并新增 agent-readable HTML surface：

- SQLite 继续作为 v0.7/v0.8 的持久化 source-of-truth。
- Graph/RAG 和 Agent-readable HTML Surface 是当前主线；Benchmark Demo 后置。
- 不把 SQLite 当成最终唯一 graph/vector engine，而是在应用层实现 AutoWiki-style hybrid retrieval、graph expansion、result cache 和 structured context。
- 自然语言查询 API 保留为未来 Graph-RAG query pipeline 的入口，不再是单纯 LLM selector。
- 检索策略采用 **edge-first hybrid retrieval**：优先检索 Rule / Edge / Fact，再扩展到 Entity / Community / Episode。

## 当前状态澄清

- 当前系统已经有 Graph/RAG prototype，并支持可选 embedding semantic recall；未配置 embedding 时自动退化为 BM25 + graph expansion。
- 当前 `/api/memory/query` 是 `Ask Memory`：
  - 本地 BM25 over Rule / Edge / Fact 作为基础召回。
  - 可选 LLM selector 作为补充信号，返回相关 entity/rule id。
  - SQLite 图边 BFS expansion 扩展到 Entity / Community / Episode。
  - 返回 `direct_rules` / `related_rules` / `direct_entities` / `related_entities` / `source_episodes` / `pages_to_visit` / `method_trace`。
  - 保留旧版 `results` + `context.facts` / `context.edges` / `context.nodes` / `context.episodes`。
  - 查询结果写入 `query_cache`，写入 memory 后自动清空缓存。
- 当前 sidebar Search 仍是客户端 BM25 页面跳转，不调用 `/api/memory/query`。
- `Search`：快速找页面/规则，低延迟，BM25 preview。
- `Ask Memory`：自然语言问 memory，调用 `/api/memory/query`，返回 structured context。
- `Agent Surface`：无 JS 依赖 HTML 投影，供 agent 通过 `/agent` 或 `?view=agent` 直接读取核心规则、证据和导航建议。

## Storage Decision

v0.7/v0.8 保留 SQLite 作为主数据库：

- 适合当前本地单进程、文件式、可迁移的 memory wiki。
- 适合保存 Entity / Rule / Community / Edge / Episode / Proposal / Query Cache 等结构化数据。
- 适合 benchmark demo，便于打包、重放和检查。
- 当前规模下，SQLite + 应用层 graph/retrieval 足够证明 idea。

暂不迁移外部数据库：

- Kuzu / Neo4j / FalkorDB 更适合大规模图查询，但会提高部署和集成复杂度。
- Qdrant 更适合向量检索，但不能单独表达 temporal graph memory。
- Postgres + pgvector 更适合服务化生产，但对当前 prototype 过重。

后续仍保留可替换接口方向：

- [ ] `StorageAdapter`
- [ ] `SearchIndex`
- [ ] `GraphIndex`
- [ ] `EmbeddingIndex`

## Graphiti / Zep Alignment

对 Graphiti/Zep 的理解：

- Graphiti 不是传统 chunk RAG。
- Graphiti 使用 embedding，但不是 embedding-first。
- 更准确的范式是：

```text
episodes -> LLM extract entities/facts -> temporal graph
query -> semantic embedding + BM25 + graph traversal/BFS + rerank
-> structured facts/edges/nodes/episodes
```

MemoryWeb v0.8 对齐其中的本地图结构、BM25、graph traversal、structured context 部分；semantic embedding 和 temporal extraction 仍是后续工作。

---

## 数据模型层

- [x] Community / Entity / Rule 三层结构
- [x] SQLite 表：`entities`、`rules`、`proposals`
- [x] `entity_communities` 联表（实体多社区归属，多对多）
- [x] `communities` 表（`id` / `name` / `description` / `category` / `children`）
- [x] `edges` 表（`from_id` / `from_type` / `to_id` / `to_type` / `relation_type` / `weight` / `source_id` / `metadata`）
- [x] `episodes` 表（为 temporal memory / benchmark trace 预留）
- [x] `query_cache` 表（Graph/RAG 查询结果缓存）
- [x] Entity `archived`
- [x] Entity `description` / `tags`
- [x] Rule `id` 独立字段
- [x] Rule `title` / `tags` / `status` / `evidence`
- [x] Rule `importance`（high / medium / low）
- [x] Rule `verified`（boolean）
- [x] Rule `last_accessed`
- [x] Rule `revision_logs`（结构化版本历史，含 action / evidence / timestamp）

## 图结构层

- [x] 启动时自动构建派生图边
- [x] `has_rule`：Entity -> Rule
- [x] `base_entity`：Rule -> Entity
- [x] `community_member`：Community -> Entity
- [x] `belong_to`：Entity -> Community
- [x] `mentions`：从 `[[Entity Name]]` 引用解析
- [x] `entity_link`：由 Rule 中的实体引用推导
- [x] 写入 Proposal accepted 后自动重建派生图
- [ ] 独立 graph maintenance job
- [ ] Agent-managed community clustering
- [ ] 多版本 temporal edge history

## Machine API

- [x] `POST /api/memory/write` Proposal 机制（`ADD_RULE` / `UPDATE_RULE` / `DELETE_RULE`）
- [x] 冲突检测（Jaccard 相似度，阈值 0.4）
- [x] 实体存在性 + 内容长度校验
- [x] Proposal 历史持久化（`proposals` 表）
- [x] `GET /api/memory/proposals`（支持 `?status=` 过滤）
- [x] `GET /api/memory/entities`
- [x] `GET /api/memory/entities/:id`（按 id 或 name 读取单实体）
- [x] `GET /api/memory/communities`
- [x] `GET /api/memory/edges`（支持 `relation_type` / `node_id` / `node_type` / `limit`）
- [x] `GET /api/memory/graph`
- [x] `POST /api/memory/query`（Ask Memory：edge-first Graph/RAG structured context）
- [ ] LLM-based 写入置信度评分
- [ ] `memory.subscribe`（Entity 变化订阅回调）
- [ ] 权限隔离（Agent 社区标记 + community 访问控制）

## 检索层

- [x] Sidebar Search：客户端 BM25，`/search.js` 动态生成，随 SQLite 实时更新
- [x] Search Top-3 preview + 页面跳转
- [x] Ask Memory：Rule / Edge / Fact BM25 召回
- [x] Ask Memory：可选 LLM selector 信号
- [x] Ask Memory：SQLite graph expansion / BFS
- [x] Ask Memory：structured context（facts / edges / nodes / episodes）
- [x] Ask Memory：result cache
- [x] Ask Memory：可选 embedding semantic recall（SQLite JSON + Node 线性 cosine scan）
- [ ] 外部 EmbeddingIndex / production vector retrieval
- [ ] Reranker
- [ ] Query decomposition

## 动态演化

- [ ] Rule 压缩（Entity > 50 条时 LLM 合并）
- [ ] 遗忘机制
- [ ] Community 动态更新（图聚类 + Agent 增量管理）
- [ ] Episode -> LLM extract entities/facts -> temporal graph pipeline

## Working Memory Pages

- [ ] per-agent 工作记忆页面（`Working/Agent*_memory`）
- [ ] Observe / Think / Act / Track 四步结构

## 前端展示

- [x] SSR 动态页面（`/`、`/entities/*.html`、`/communities/*.html`、`/search.js` 全部从 SQLite 实时生成）
- [x] 侧栏多社区分组（同一实体可出现在多个社区）
- [x] 面包屑导航 + 实体跳转链接
- [x] Entity description / tags 渲染
- [x] 归档实体渲染（archived-banner、badge-archived、`.rule-row.archived` 样式、卡片 opacity 降级）
- [x] Rule importance / verified 视觉标记（badge-high/medium/low、[PINNED] 前缀）
- [x] 首页 Recent Activity 来自真实 proposal 历史
- [x] 首页 Ask Memory UI
- [x] Agent-readable HTML Surface（`/agent`、`/agent/query`、`/agent/entities/:id`、`/agent/communities/:slug`、`?view=agent`）
- [ ] Graph neighborhood 可视化

---

## 与设计的主要差距

| 模块 | 当前差距 | 前置条件 |
|---|---|---|
| 检索 | 已有 Graph/RAG prototype 和可选 embedding，但还没有 production vector index / reranker / query decomposition | Embedding 服务或本地模型；检索评测 |
| 图结构 | 已有派生边和 BFS expansion，但缺少 temporal edge history 与 graph maintenance job | Episode pipeline |
| 写入协议 | 无 LLM 置信度评分；无订阅回调；无权限隔离 | LLM API；权限模型 |
| 动态演化 | 压缩、遗忘、社区聚类均未实现 | LLM API；graph maintenance |
| 前端 | 已有 Ask Memory UI 和 agent HTML surface；还没有 graph neighborhood 可视化 | 图展示设计 |
| Working Memory | 完全未实现，与现有 wiki surface 仍是独立模块 | 独立模块 |

---

## 变更记录

| 版本 | 新增内容 |
|---|---|
| v0.1 | 静态 HTML MVP：Community / Entity / Rule 三层展示，关键词检索，Rule 元数据 |
| v0.2 | BM25 检索；`memory.write` Proposal API；冲突检测；revision_logs；JSON 数据层 |
| v0.3 | 存储层迁移至 SQLite（`node:sqlite` 内置，无外部依赖）；prepared statements |
| v0.4 | `render.js` SSR 模板；所有页面从 SQLite 实时生成；首页 Recent Activity 真实化 |
| v0.5 | 删除死代码静态文件；修活动流链接 bug；归档实体渲染恢复；`entity_communities` 联表支持多社区归属；移除重复 `initDB()` |
| v0.6 | `GET /api/memory/entities/:id` 单实体读取；`POST /api/memory/query` 自然语言查询（LLM selector → BM25 fallback）；服务端 BM25；OpenAI 兼容 API 接入 |
| v0.7 | SQLite schema migration；`communities` / `edges` / `episodes` / `query_cache`；Entity/Rule 扩展字段；派生图边构建；`/api/memory/communities` / `/api/memory/edges` / `/api/memory/graph` |
| v0.8 | `/api/memory/query` 升级为 edge-first Graph/RAG：Rule/Edge/Fact BM25 + 可选 LLM selector + graph expansion + result cache + structured context |
| v0.9 | 新增 agent-readable HTML surface：`/agent`、`/agent/query`、agent entity/community pages、`?view=agent` aliases；rule/edge/episode 稳定 anchor |
