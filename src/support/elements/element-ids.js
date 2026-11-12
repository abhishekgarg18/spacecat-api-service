/*
 * Copyright 2026 Adobe. All rights reserved.
 * This file is licensed to you under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License. You may obtain a copy
 * of the License at http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software distributed under
 * the License is distributed on an "AS IS" BASIS, WITHOUT WARRANTIES OR REPRESENTATIONS
 * OF ANY KIND, either express or implied. See the License for the specific language
 * governing permissions and limitations under the License.
 */

/**
 * Semrush Elements API element UUIDs.
 * These are Semrush-assigned constants that never change regardless of workspace or org.
 * Reference: https://wiki.corp.adobe.com/spaces/AEMSites/pages/3928196548/
 */
export const ELEMENT_IDS = Object.freeze({
  // Filter Dimensions
  BRANDS: 'b178ce4e-6471-4430-9a32-8228ce72b2e6',
  MARKETS: '478968a7-8851-4daf-83f7-2e8fb6185ddc',
  TOPICS: 'ba3b19c1-22d4-460a-8dc3-1ff05c360852',
  CONTENT_TYPES: 'd1f9e6ec-9128-4b1b-b767-d86f93f54237',
  // Superseded by a new element with the same semantics but a shape aligned to
  // Mentions/Visibility/Citations (CBF_ws_brand + CBF_model + optional
  // CBF_project OR-list, all wrapped in their own `or` blocks) — see
  // brand-presence-stats-plan.md §2. Old value (row 4, filter-dimensions
  // "Total Executions", top-level `project_id` param): a4defa1a-02f7-4443-b6ed-f2ca22b23402.
  TOTAL_EXECUTIONS: '601590e0-a4a1-462a-96a7-5ddae8993140',
  WEEKS: 'afa7458b-d34f-43d9-8cc5-e8794753551c',

  // Aggregated Stats
  // URL Inspector — Cited Domains ("Stats per Domain"). `table` envelope. Honors: date +
  // `CBF_model` + `CBF_tags` (category) filters, and a top-level `project_id` (region/market).
  // Brand scoping is via the request's sub-workspace, not a filter (`CBF_ws_brand` is a no-op).
  CITED_DOMAINS: '98b91d00-9531-4120-b3b5-17cc27489fce',

  // Subreddits — per-subreddit Reddit stats (`table`), one row per (subreddit, project):
  // { subreddit, subreddit_key, link, mentions, prompts, responses_with_citations,
  //   threads, visibility, project_id }. Honors date (`CBF_date__start`/`__end`) + `CBF_model`.
  // Optional top-level `project_id` — omit → workspace-wide across ALL projects (verified
  // live: omitted returns every project's rows; supplied scopes to that one). Brand scoping
  // is via the request's sub-workspace, not a filter.
  SUBREDDITS: 'faf56e29-ddda-4480-b639-586d526c9080',

  // Reddit Threads — top Reddit threads by response count (`table`), one row per thread:
  // { link, mentions, prompts, responses, subreddit, thread, url_cbf }. Honors date
  // (`CBF_date__start`/`__end`) + `CBF_model`, plus a comparison window
  // (`CBF_date__start_comparison`/`__end_comparison`) and `comparison_data_formatting: 'join'`
  // — unlike Subreddits, this element's discovery payload carries comparison columns, and
  // (not yet verified live) they are assumed load-bearing rather than dropped. Optional
  // top-level `project_id` — mirrors Subreddits' optional scoping (unverified for this
  // element; assumed workspace-wide when omitted). Brand scoping is via the request's
  // sub-workspace, not a filter.
  REDDIT_THREADS: '5af96fd9-4f62-44d3-96c6-5c0604330f6a',

  // YouTube Videos — top YouTube videos by citation count (`table`), one row per video:
  // { channel, citations, link, prompts, video, views, url_cbf }. Honors date
  // (`CBF_date__start`/`__end`) + `CBF_model`, plus a comparison window
  // (`CBF_date__start_comparison`/`__end_comparison`) and `comparison_data_formatting: 'join'`,
  // same shape as Reddit Threads. Optional top-level `project_id` (also set in
  // `filters.simple`) scopes to a single project; omitted → workspace-wide. Brand scoping
  // is via the request's sub-workspace, not a filter. `views` may be `null` upstream (not
  // every video has a tracked view count).
  YOUTUBE_VIDEOS: '05e624db-0314-4f93-9337-1fae5148f057',

  // URL Inspector — Owned URLs ("Your cited URLs" table). Two elements, both
  // scoped by a top-level `project_id` (region/market) + date + `CBF_model`;
  // neither honors a server-side content-type filter, so `domain_type='Owned'`
  // is applied client-side (verified). Brand scoping is via the sub-workspace.
  //  - STATS_PER_URL (`table`): one row per cited URL —
  //    { source(=url), citations, prompts_with_citation, domain_type, avg_position,
  //      project_id, url_cbf }. Shared with domain-urls.
  //  - URL_TRENDS (`line`): weekly per-URL trend — one row per (url, week):
  //    { legend(=url), project_id, x(=ISO week), y__mentions, y__positions }.
  //    Verified: returns ALL URLs in ONE call when scoped by project only (no
  //    per-URL filter needed — the wiki's "one call per URL" claim is wrong).
  STATS_PER_URL: '9af5ed83-049b-493a-85d7-99c7d4deddba',
  URL_TRENDS: 'afb2e5d3-3955-4e0d-aeb1-7e28cdecd9f9',

  // URL Inspector — URL Prompts (details drill-down: the prompts that cited a
  // specific URL). `table` envelope, one row per distinct prompt:
  //   { prompt, source(=url), source_title, brand_mentioned, brands_string,
  //     closest_date, url_cbf }.
  // Scoped by `CBF_source` = the full URL string (placed in BOTH simple and
  // advanced — unique to this element) + date (`CBF_date__start`/`__end`) +
  // `CBF_model`. Brand scoping is via the sub-workspace (no CBF_brand filter) —
  // premise DISPROVEN for PROMPTS_BY_TOPIC (see topic-prompts.js), unverified here.
  // Does NOT return category/topic/region. Verified live 2026-07-29.
  URL_PROMPTS: 'b4f1ead7-4aea-41ea-b1ce-311004715d63',

  MENTIONS: 'e1a6811b-d0c9-4d6f-8a29-290a32db863f',
  VISIBILITY: '2724878e-e0e9-4217-ad21-d6bcb7887a09',
  CITATIONS_KPI: '588054fe-b987-40f6-9360-b5673738bdfa',
  // Shared UUID: powers rows 9 (Aggregated Trends) and 11 (Market Tracking Trends).
  // Service methods differentiate by payload.
  TRENDS_MV: 'b5281393-ee98-4c38-9ed5-3437b0c450c3',
  // Shared UUID: powers both rows 10 and 12 (Citation Trends).
  TRENDS_CITATIONS: 'b81af644-a8db-462b-a001-ecc1eedc0552',
  // Market Tracking Trends — Citations, the element behind the Brand Presence MFE's
  // "Citations" tab. Distinct
  // from TRENDS_CITATIONS (b81af644, the wiki's domain-level citation trend): this one
  // is a `line` element returning one series per market participant, keyed by
  // `legend` = brand/competitor NAME. Its primary numeric field is `y__mentions`, but
  // in this element that value is the CITATION count (not mentions) — Semrush reuses
  // the generic key. Scoped by `CBF_project` (singular, same as TRENDS_MV).
  // Backs the competitor-comparison chart's Citations view (see market-tracking-trends).
  MARKET_CITATIONS_TREND: '2e5a6f4e-f287-4951-a7e2-7e29981c86d8',
  // Shared UUID: powers rows 13 (daily) and 14 (weekly) Sentiment.
  SENTIMENT: 'f4153af8-6ce9-4058-8872-8a3cf11b9907',

  // Sentiment Movers
  SENTIMENT_MOVERS: 'ba62a018-03bc-40d8-8602-be24975dd4f0',

  // Competitor Summary
  COMPETITOR_SUMMARY: '6b0dc2ca-7c06-4c8d-b169-c49a2894eac8',

  // Share of Voice
  SOV_PER_TOPIC: 'e4d7dc35-856b-4a69-8a32-2cfc7d2ef2b0',
  SOV_BRAND_TOPIC: '03e0dedd-ea2f-4e19-a0fa-d35cd9e3ee9f',

  // Topics
  TOPIC_SENTIMENTS: '324c9c6a-2f30-426c-9bce-d692b5a5e52b',
  TOPIC_MV_PROMPTS: '0564b061-0985-4d1e-a3d9-0fc6f37b7ed9',
  // Shared UUID: powers rows 21 (Citations+Source Count), 23 (AI Answers), 30 (Executions).
  CITATIONS_SOURCES: '141adc88-830c-4801-a67d-f8a86d0a21f7',

  // Prompts (filtered list + count). Returns a `table` of prompts — one row per
  // prompt with `{ prompt, prompt_topic, primary_intent, volume }` — filtered by
  // topic tag, AI model, and Semrush project(s). Backs the Prompts (count)
  // endpoint that feeds the prompt healthcheck metrics (intent %, and — via a
  // filtered count ratio — branded %).
  PROMPTS: '406ba6e0-0de2-475e-80d9-42fab8616032',

  // Topic Prompts
  PROMPTS_BY_TOPIC: '78864493-90a7-449a-89ab-1ba3d09a712e',
  SOURCES: '553cd819-d507-460d-a8ff-e34486bad3e1',
  SOURCES_DATES: '404fb017-7e44-41ec-896f-7138f731da60',

  // Combined Brand Claims execution feed: one row includes prompt, response, date, model,
  // per-execution sources, response count, and tags.
  BRAND_CLAIMS_RESPONSES: 'ba1264b1-7386-4f84-bed7-ab76f0f8f2b8',

  // Prompt Details
  PROMPT_EXECUTIONS: '0977f004-479d-4c0d-acea-23394e2ff5c3',
  PROMPT_OWNED_CITATIONS: 'd9bf0ac6-24f9-4d98-a809-c0156d6636c0',
  PROMPT_THIRD_PARTY_CITATIONS: 'd20ff7a8-a83a-483f-9adb-c86d26126987',
  PROMPT_AI_ANSWERS: '45d6251f-15cd-4b33-a7f6-de97925e900e',
  PROMPT_SOURCES: '7db0df5c-6679-4495-8ea8-ef2dfd7e5251',
  PROMPT_VISIBILITY: 'f5230e00-b14f-4a52-bf89-2952ef7fe39b',

  // KPI Headlines (Overview-SR exact-parity cards, LLMO-6515 follow-up). Verified
  // live against the Brand Presence MFE — each is a per-brand `kpiLineChart`
  // element carrying a Semrush-computed `mainValue`/`secondaryValue` period
  // comparison, distinct from the multi-brand weekly series `TRENDS_MV`/
  // `MARKET_CITATIONS_TREND` already provide (see kpi-headlines.js).
  KPI_SHARE_OF_VOICE: '69a4befb-268e-42ff-b949-fdb9609c8f52',
  KPI_BRAND_VISIBILITY: '6db33cf0-f4bc-4ab9-8bd0-f10ac4623562',
  // Scoped by CBF_brand_urls (the brand's own URL list from BRAND_URLS below),
  // NOT CBF_ws_brand — source visibility is domain-cited, not brand-name-mentioned.
  KPI_SOURCE_VISIBILITY: 'a6e7e811-4274-4f69-a2b3-35c5d639124d',
  // Filter element: the brand's own URL list (main domain + tracked social
  // profiles), scoped by CBF_brand. Feeds KPI_SOURCE_VISIBILITY's CBF_brand_urls.
  BRAND_URLS: 'c8bea9ec-dca4-4121-9353-4189c0edd4b5',

  // Source Analysis (LLMO-7736) — Semrush's own "Source Analysis" dashboard element
  // inventory. Curated wrappers only (four fixed GET routes under
  // /serenity/source-analysis/*) — no arbitrary element id or raw filter AST is ever
  // exposed to a caller. Four of these UUIDs are the SAME Semrush element already used
  // by the brand-presence/url-inspector surface under a different name (CITED_DOMAINS,
  // SOURCES, SOURCES_DATES, CONTENT_TYPES above) — Semrush element ids are global and
  // stable, so the duplication is the id, not the element; the two surfaces send that
  // element a different request shape (see definitions/source-analysis.js) and normalize
  // its response into a different contract, so they are kept as distinct named constants
  // here rather than aliased, to keep each call site's payload/response contract
  // self-documenting.
  SOURCE_ANALYSIS_HISTORICAL_TREND: 'f85e63c5-bf5c-4b0c-bd6b-49abbcd9e0a1',
  SOURCE_ANALYSIS_AI_SOURCE_CHANGES: '50b80f77-b600-4cd3-b82e-adaefd834494',
  // Same UUID as SOURCES_DATES above ("All Citations" in the Source Analysis dashboard).
  SOURCE_ANALYSIS_ALL_CITATIONS: '404fb017-7e44-41ec-896f-7138f731da60',
  SOURCE_ANALYSIS_AI_SOURCES_BY_TYPE: '1aa2a0b7-ae76-409d-8e4b-6a7ed5c43d38',
  // Same UUID as CITED_DOMAINS above ("Performance by Domain" in the Source Analysis
  // dashboard, requested with the Source Analysis payload shape — see source-analysis.js).
  SOURCE_ANALYSIS_DOMAIN_PERFORMANCE: '98b91d00-9531-4120-b3b5-17cc27489fce',
  // Same UUID as SOURCES above ("Performance by URL").
  SOURCE_ANALYSIS_URL_PERFORMANCE: '553cd819-d507-460d-a8ff-e34486bad3e1',
  SOURCE_ANALYSIS_PROMPT_PERFORMANCE: 'b74a8bfa-c08d-4f91-961f-a89da63a4b8a',
  SOURCE_ANALYSIS_TOPIC_PERFORMANCE: '5100d103-32d4-40dd-9736-af203b8b77e0',
  // Filter elements, scoped to a single Semrush project (see
  // buildSourceAnalysisFilterPayload). Markets are NOT one of these — the Source
  // Analysis dashboard's market list comes from the brand's own authoritative
  // BrandSemrushProject rows (the same source `checkProjectIdsOwnership` already
  // trusts), not from a Semrush element call.
  SOURCE_ANALYSIS_TAGS_FILTER: '9ac64203-5e9b-4dea-9895-587a0dcd800e',
  SOURCE_ANALYSIS_MODELS_FILTER: '8c46bcae-f24b-4640-a465-d5dee7b30003',
  SOURCE_ANALYSIS_DATES_FILTER: '296429ad-6866-4c28-bbad-3922cb7dba08',
  // Same UUID as CONTENT_TYPES above ("Source types" in the Source Analysis dashboard).
  SOURCE_ANALYSIS_SOURCE_TYPES_FILTER: 'd1f9e6ec-9128-4b1b-b767-d86f93f54237',

  // Sentiment Analysis (LLMO-7837) — Semrush's own Enterprise "Sentiment Analysis"
  // dashboard element inventory. Curated wrappers only (six fixed GET routes under
  // /serenity/sentiment-analysis/*) — no arbitrary element id or raw filter AST is ever
  // exposed to a caller. Two of these UUIDs are the SAME Semrush element already declared
  // above under a different name (SENTIMENT_MOVERS, TOPIC_SENTIMENTS) — Semrush element ids
  // are global and stable, so the duplication is the id, not the element; this dashboard
  // sends that element the Sentiment Analysis request shape (see
  // definitions/sentiment-analysis.js) and normalizes its response into a different
  // contract, so a distinct named constant is kept here rather than an alias, to keep this
  // call site's payload/response contract self-documenting.
  // Same UUID as SENTIMENT_MOVERS above.
  SENTIMENT_ANALYSIS_SENTIMENT_CHANGE: 'ba62a018-03bc-40d8-8602-be24975dd4f0',
  SENTIMENT_ANALYSIS_PRODUCT_SENTIMENT: '82446528-71e4-4785-a8f9-1c03fb2fbf17',
  SENTIMENT_ANALYSIS_NEUTRAL: 'c9f50fe4-9624-49db-ae93-0a60851d47a9',
  // Same UUID as TOPIC_SENTIMENTS above.
  SENTIMENT_ANALYSIS_TAG_SENTIMENT: '324c9c6a-2f30-426c-9bce-d692b5a5e52b',
  SENTIMENT_ANALYSIS_NEGATIVE: 'cd15f410-6a36-44cc-a999-bc518b9d0be8',
  SENTIMENT_ANALYSIS_POSITIVE: 'f1654bdb-389b-4a49-8b67-76d973db43b9',
  SENTIMENT_ANALYSIS_LEADERBOARD: '07c6bde9-61b0-49f7-abec-e459af5fd994',
  SENTIMENT_ANALYSIS_OVER_TIME: '2f287d40-6c50-47cb-b5a7-da155b95c48f',
  SENTIMENT_ANALYSIS_MENTIONS: 'a20e0ebb-8aac-4fd0-ad0f-a52ba66f7ed5',
  SENTIMENT_ANALYSIS_CONCEPTS: 'd201cf6e-3f6b-40b2-9dfd-2e177b5917fe',
  // Filter elements, scoped to a single Semrush project (see
  // buildSentimentAnalysisFilterPayload). Markets are NOT one of these — mirrors Source
  // Analysis: the dashboard's market list comes from the brand's own authoritative
  // BrandSemrushProject rows, not from a Semrush element call.
  SENTIMENT_ANALYSIS_BRAND_FILTER: 'b7db694c-be9a-4f6e-a6a8-e32ef5f38b2e',
  // Same UUID as SOURCE_ANALYSIS_TAGS_FILTER above — the same hierarchical tag catalog.
  SENTIMENT_ANALYSIS_TAGS_FILTER: '9ac64203-5e9b-4dea-9895-587a0dcd800e',
  SENTIMENT_ANALYSIS_PRODUCT_FILTER: '28554224-0a8d-4a18-81f2-530ca446ec39',
  SENTIMENT_ANALYSIS_MODEL_FILTER: '810aed33-3521-4a76-a1de-b64f800ab894',
  SENTIMENT_ANALYSIS_DATES_FILTER: '31bf2ad6-8af8-4558-ae62-aea34c252109',

  // Competitor Performance (LLMO-9023) — Semrush's Enterprise "Competitor Performance"
  // dashboard. Curated wrappers only (eight fixed GET routes under
  // /serenity/competitor-performance/*). Its filter elements are the Sentiment Analysis
  // brand/tags/model/dates filters above (same UUIDs on the Semrush dashboard).
  COMPETITOR_PERFORMANCE_HISTORICAL_RANKINGS: '1f992fe3-b947-4419-adc6-33187c1bb2b5',
  COMPETITOR_PERFORMANCE_HISTORICAL_SOURCES: '04dbf22f-4ab0-46c1-b7d7-72e50d806758',
  COMPETITOR_PERFORMANCE_HISTORICAL_SENTIMENT: 'afa17d68-7b57-4792-83a2-902012f775e1',
  COMPETITOR_PERFORMANCE_BRAND_RANKINGS_DATE_RANGE: '32f3102a-afbe-49c9-a666-998c0289fb44',
  COMPETITOR_PERFORMANCE_BRAND_RANKINGS_START_END: 'e4abf09b-c2df-4553-aec3-9158613c5a67',
  COMPETITOR_PERFORMANCE_CONCEPT_MENTIONS: '200bf3dc-fb69-4d19-8a28-77189914c706',
  COMPETITOR_PERFORMANCE_SOV_CHANGES: 'd91e4169-959e-4fbb-9090-a3295da2ec0d',
  COMPETITOR_PERFORMANCE_SHARE_OF_VOICE: '7783a759-c28f-44da-9d6c-0f1250c8d5c6',
  COMPETITOR_PERFORMANCE_TAG_PERFORMANCE: '007dbce1-2a04-4b81-b306-713e97655eec',
  COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_VISIBILITY: 'b9bdcf16-ac09-4c86-8fa3-79437532e688',
  COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_SOV: '33a5fcaf-db55-42e3-932d-e9ed343da593',
  COMPETITOR_PERFORMANCE_TOP_BY_PROMPT_MENTIONS: 'a8c1da8c-6f8e-45b2-b6e1-01d9e8db555b',
  COMPETITOR_PERFORMANCE_TOP_BY_TAG_VISIBILITY: '9c174db9-b7ea-4cad-9bbc-2dd414a416b9',
  COMPETITOR_PERFORMANCE_TOP_BY_TAG_SOV: 'e61523cf-edb3-4f3a-883d-56448efe2708',
  COMPETITOR_PERFORMANCE_TOP_BY_TAG_MENTIONS: '38646ad2-6718-4924-8e8b-502247271f5f',

  // Product Analysis main dashboard (S01/S02); wrappers are not data elements.
  PRODUCT_ANALYSIS_CONCEPT_MENTIONS: '9d6a022d-e8dd-45f3-9690-4c7926f9dfbe',
  PRODUCT_ANALYSIS_PERFORMANCE_DATE_RANGE: '270f25d4-795c-4ba5-b58a-10ce577d6ca6',
  PRODUCT_ANALYSIS_PERFORMANCE_START_END: '8bd9f1b2-74a7-42bd-b91f-4c2060a405c8',
  PRODUCT_ANALYSIS_CHANGES: 'e40822e4-5934-4edc-9a5a-240e99fbe1e8',
  PRODUCT_ANALYSIS_HISTORICAL_TREND: 'dca82de1-8cc9-43cf-a0c6-8d665468070b',
  PRODUCT_ANALYSIS_LEADERBOARD: 'a1dc0007-5b83-4ffc-bd45-f9f9021cb997',
  PRODUCT_ANALYSIS_BRANDS_FILTER: 'c945a48b-da1f-44ed-ad94-007c87b62fa1',
  PRODUCT_ANALYSIS_PRODUCTS_FILTER: '8994a0a5-1e64-48ea-a9d7-6e22980910e1',
  // Product detail (S03); F6 keeps its product/brand fallback distinct from F2.
  PRODUCT_ANALYSIS_SHARE_OF_VOICE: '897a776f-9bd1-46c8-afce-6a7816b858d2',
  PRODUCT_ANALYSIS_MENTIONS: '4ae434f4-090c-4776-99fe-adb90b7654ea',
  PRODUCT_ANALYSIS_VISIBILITY: 'c0ba2445-cb8b-470d-ab1e-ad8957ffdc26',
  PRODUCT_ANALYSIS_AVERAGE_POSITION: '7cfab24a-0372-468a-a720-7e3884844461',
  PRODUCT_ANALYSIS_RANKINGS: '9645b59a-3d2d-4f99-a96a-17d9f0aed784',
  PRODUCT_ANALYSIS_DETAIL_TREND: 'def3e865-f1f2-4d63-95d7-db47ff35d984',
  PRODUCT_ANALYSIS_DETAIL_PRODUCTS_FILTER: '229e0f30-bcf4-45aa-81d0-d2ebf88c1bf0',
  PRODUCT_ANALYSIS_LEGACY_TAGS_FILTER: '86faf5a4-75b2-413a-978e-af777292fe0a',
  // Prompt detail tables (S04); date-range sources reuse PROMPT_SOURCES.
  PRODUCT_ANALYSIS_PROMPT_SOURCES_LATEST: '5def0ec1-3723-4858-982e-60f6ba8b7a14',
  PRODUCT_ANALYSIS_QUERY_FANOUT: '810c5ebb-9e85-4ef8-873b-afbe29f3ff0c',
  PRODUCT_ANALYSIS_PROMPT_RANKINGS: '2ae2f9ee-8159-4ec4-a293-63fbc766e7fc',
  PRODUCT_ANALYSIS_PROMPT_VISIBILITY_MONTH: 'e90c2cfe-ec37-436d-b19e-564c59b17d7a',
  PRODUCT_ANALYSIS_FULL_RESPONSE: '6f6f3ff0-1e39-4840-a052-b804df1f6083',
  // Total Responses `line` element (`blocks.lines[{ x, y }]`): AI responses collected per
  // bucket, scoped by CBF_model + CBF_project only (no brand filter). Verified live
  // against the Brand Presence MFE, 2026-10-02 (see total-responses.js).
  TOTAL_RESPONSES: '15788215-fe6e-4017-b863-df4ae2b960b2',
  // AI Rankings dashboard (page bcb1ba1a-e4a3-4dbe-bd51-619997625d1b); the filter elements
  // are the SENTIMENT_ANALYSIS_*_FILTER ones. See docs/specs/ai-rankings-dashboard.md.
  AI_RANKINGS_SHARE_OF_VOICE: 'f4c68432-22f1-4ecf-af36-ae37b2f813fc',
  AI_RANKINGS_BRAND_VISIBILITY: '18645671-8872-4c87-a76d-4ba9835024d9',
  AI_RANKINGS_MENTIONS: 'a7b4412f-1880-4471-b619-757cebcb6bf7',
  AI_RANKINGS_AVG_POSITION: '4dd313f8-c927-42cd-9191-7547684b080e',
  AI_RANKINGS_HISTORICAL_TREND: '82793840-f082-416e-98c6-0c502640d66e',
  AI_RANKINGS_PROMPT_RANKINGS: 'e8e64ee7-31a5-4256-8bab-2848af74d706',
  AI_RANKINGS_TAGS_OVERVIEW: '52a3e217-9ea4-4415-b411-2bb3fc66ffec',
  AI_RANKINGS_PRODUCT_RANKINGS: 'a65f50f4-c30f-44ae-9a52-6c67f87f1c65',
  AI_RANKINGS_QUERY_FAN_OUTS: '5c46b2c6-cedd-48de-94ee-e779f1324e4d',
});
