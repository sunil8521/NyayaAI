import { Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { tool, StructuredTool } from '@langchain/core/tools';
import { z } from 'zod';
import { LangGraphRunnableConfig } from '@langchain/langgraph';
import { IndianKanoonService } from '../indian-kanoon/indian-kanoon.service';
import { SearxngService } from '../searxng/searxng.service';
import {
  LEGAL_SOURCES,
  OFFICIAL_LEGAL_DOMAINS,
  SourceAuthority,
} from '../searxng/searxng.types';
import { RagLog, RagLogDocument } from './schemas/rag-log.schema';

export type LegalResponseStatus =
  | 'ANSWERED'
  | 'NO_EVIDENCE'
  | 'INSUFFICIENT_EVIDENCE'
  | 'OUT_OF_SCOPE';

export type RetrievalStage =
  | 'searxng_snippet'
  | 'ik_search_snippet'
  | 'ik_fragment'
  | 'ik_full_doc';

export interface ResearchBudgetLimits {
  webSearches: number;
  indianKanoonSearches: number;
  documentReads: number;
}

export interface TurnBudgetState {
  limits: ResearchBudgetLimits;
  usage: {
    webSearches: number;
    indianKanoonSearches: number;
    documentReads: number;
  };
  executedWebQueries: string[];
  executedIkQueries: string[];
  executedReadKeys: string[];
}

export function createTurnBudgetState(limits: ResearchBudgetLimits): TurnBudgetState {
  return {
    limits,
    usage: {
      webSearches: 0,
      indianKanoonSearches: 0,
      documentReads: 0,
    },
    executedWebQueries: [],
    executedIkQueries: [],
    executedReadKeys: [],
  };
}

export interface LegalSourceRecord {
  docId: string;
  fileName: string;
  caseTitle: string;
  webViewLink: string;
  sourceDomain: string;
  sourceAuthority: SourceAuthority;
  courtOrForum?: string;
  court?: string;
  citation?: string;
  caseNumber?: string;
  publishDate?: string;
  decisionDate?: string;
  documentType?: string;
  numCites?: number;
  numCitedBy?: number;
  excerpt?: string;
  discovered: boolean;
  documentFetched: boolean;
  metadataVerified: boolean;
  retrievedVia: RetrievalStage[];
  extractedPassages: string[];
}

export const FinalMetadataSchema = z.object({
  status: z
    .enum(['ANSWERED', 'NO_EVIDENCE', 'INSUFFICIENT_EVIDENCE', 'OUT_OF_SCOPE'])
    .describe(
      'ANSWERED if claims are supported by retrieved legal authorities; INSUFFICIENT_EVIDENCE if retrieved snippets/docs do not adequately resolve the question; NO_EVIDENCE if Indian legal research yielded nothing relevant; OUT_OF_SCOPE if non-Indian law or non-legal.',
    ),
  citedDocIds: z
    .array(z.string())
    .describe(
      'Exact IDs from the retrieved source catalog (`tid` or `web:...`) whose contents actually support claims in the response. Return [] if not ANSWERED.',
    ),
  keyHoldings: z
    .array(z.string())
    .optional()
    .describe('2-4 concise bullet takeaways summarizing verified ratio decidendi or statutory provisions.'),
});

export type FinalMetadataOutput = z.infer<typeof FinalMetadataSchema>;

export interface StructuredLegalOutput extends FinalMetadataOutput {
  answerMarkdown: string;
}

const DOMAIN_SUGGESTION_SUMMARY = Object.entries({
  Courts: ['sci.gov.in', 'ecourts.gov.in', 'hcservices.ecourts.gov.in'],
  Legislation: ['indiacode.gov.in', 'egazette.gov.in', 'legislative.gov.in'],
  Consumer: ['e-jagriti.gov.in', 'ncdrc.nic.in'],
  Tribunals: ['nclt.gov.in', 'nclat.nic.in'],
  Regulators: ['cci.gov.in', 'rbi.org.in', 'sebi.gov.in'],
  Research: ['indiankanoon.org', 'scconline.com', 'manupatra.com'],
})
  .map(([cat, list]) => `${cat}: ${list.join(', ')}`)
  .join('; ');

@Injectable()
export class ToolsService {
  private readonly logger = new Logger(ToolsService.name);

  constructor(
    private readonly indianKanoonService: IndianKanoonService,
    private readonly searxngService: SearxngService,
    @InjectModel(RagLog.name) private readonly ragLogModel: Model<RagLogDocument>,
  ) {}

  private normalizeQuery(query: string): string {
    return query
      .toLowerCase()
      .replace(/[^\w\s]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  private findOverlappingQuery(
    candidate: string,
    history: string[],
    similarityThreshold = 0.72,
  ): string | null {
    const norm = this.normalizeQuery(candidate);
    if (!norm) return null;
    const tokensA = new Set(norm.split(' ').filter((w) => w.length > 2));

    for (const prev of history) {
      if (prev === norm) return prev;
      const tokensB = new Set(prev.split(' ').filter((w) => w.length > 2));
      if (tokensA.size === 0 || tokensB.size === 0) continue;
      let intersection = 0;
      for (const t of tokensA) {
        if (tokensB.has(t)) intersection++;
      }
      const union = tokensA.size + tokensB.size - intersection;
      if (union > 0 && intersection / union >= similarityThreshold) {
        return prev;
      }
    }
    return null;
  }

  private mergePassage(existing: string[], incoming?: string): string[] {
    const clean = (incoming || '').trim();
    if (!clean) return existing;
    if (existing.some((p) => p === clean || p.includes(clean.slice(0, 120)))) {
      return existing;
    }
    return [...existing, clean].slice(-4);
  }

  private addStage(existing: RetrievalStage[], stage: RetrievalStage): RetrievalStage[] {
    return existing.includes(stage) ? existing : [...existing, stage];
  }

  /**
   * Builds the 4 research tools bound to the thread's shared source map and per-turn budget.
   * Budget guards and query deduplication execute inside the tools BEFORE hitting external APIs,
   * preventing parallel multi-search fan-outs from wasting paid Indian Kanoon quota.
   */
  createToolsForRun(
    sourcesMap: Map<string, LegalSourceRecord>,
    budgetState?: TurnBudgetState,
  ): StructuredTool[] {
    const budget =
      budgetState ||
      createTurnBudgetState({
        webSearches: 2,
        indianKanoonSearches: 1,
        documentReads: 3,
      });

    // 1. Primary Discovery Tool: search_legal_web (local SearXNG)
    const searchLegalWebTool = tool(
      async ({ query, domains, maxResults = 8 }, config: LangGraphRunnableConfig) => {
        if (budget.usage.webSearches >= budget.limits.webSearches) {
          this.logger.warn(`🛑 [search_legal_web] budget reached (${budget.usage.webSearches}/${budget.limits.webSearches})`);
          return JSON.stringify({
            status: 'BUDGET_EXHAUSTED',
            message:
              'Web search budget reached for this turn. Inspect already retrieved results, use Indian Kanoon tools if needed, or synthesize your answer.',
          });
        }

        const domainSig = (domains || []).slice().sort().join(',').toLowerCase();
        const dedupeKey = `${domainSig}::${query}`;
        const duplicate = budget.executedWebQueries.find((prev) => {
          const [prevDom, prevQ = ''] = prev.split('::');
          if (prevDom !== domainSig) return false;
          return Boolean(this.findOverlappingQuery(query, [prevQ], 0.78));
        });
        if (duplicate) {
          this.logger.warn(`♻️ [search_legal_web] skipped overlapping duplicate query="${query}"`);
          return JSON.stringify({
            status: 'DUPLICATE_QUERY_SKIPPED',
            message: 'An equivalent web search was already executed this turn. Use the existing results.',
          });
        }

        const startTime = Date.now();
        this.logger.log(
          `🔧 [search_legal_web] query="${query}", domains=${domains?.length ? domains.join(',') : 'dynamic/open'}`,
        );

        try {
          const response = await this.searxngService.searchLegalWeb({
            query,
            domains,
            maxResults,
          });

          budget.usage.webSearches++;
          budget.executedWebQueries.push(`${domainSig}::${this.normalizeQuery(dedupeKey.split('::')[1] || query)}`);

          if (response.results.length === 0) {
            return JSON.stringify({
              status: 'NO_RESULTS',
              queries: response.queries,
              results: [],
              message: `No web results returned for "${query}". Consider searching Indian Kanoon with concise keywords.`,
            });
          }

          for (const res of response.results) {
            const existing = sourcesMap.get(res.id);
            const fallbackLabel = res.sourceLabel || res.domain;
            sourcesMap.set(res.id, {
              docId: res.id,
              fileName: res.title,
              caseTitle: res.title,
              webViewLink: res.url,
              sourceDomain: res.domain,
              sourceAuthority: res.authority,
              courtOrForum: existing?.courtOrForum || fallbackLabel,
              court: existing?.court || fallbackLabel,
              caseNumber: existing?.caseNumber || res.domain,
              publishDate: existing?.publishDate || res.publishedDate,
              decisionDate: existing?.decisionDate,
              documentType: existing?.documentType || 'web_search_result',
              excerpt: existing?.excerpt || res.content.slice(0, 320).trim(),
              discovered: true,
              documentFetched: existing?.documentFetched ?? false,
              metadataVerified: existing?.metadataVerified ?? res.authority === 'official',
              retrievedVia: this.addStage(existing?.retrievedVia || [], 'searxng_snippet'),
              extractedPassages: this.mergePassage(existing?.extractedPassages || [], res.content),
            });
          }

          const total = response.results.length;
          this.ragLogModel
            .create({
              threadId: (config?.configurable as any)?.thread_id || 'unknown',
              query: response.queries.join(' | '),
              filters: { docType: `searxng:${response.domains.join(',') || 'open'}` },
              retrievedCount: total,
              finalChunks: response.results.map((r, idx) => ({
                documentId: r.id,
                fileName: r.title,
                chunkIndex: idx,
                score: Number(((total - idx) / total).toFixed(3)),
              })),
              rerankerScores: response.results.map((_, idx) => Number(((total - idx) / total).toFixed(3))),
              latencyMs: Date.now() - startTime,
            })
            .catch((err) => this.logger.warn(`RagLog write warning: ${err.message}`));

          return JSON.stringify({
            status: 'RESULTS_FOUND',
            queries: response.queries,
            results: response.results.map((r) => ({
              id: r.id,
              title: r.title,
              url: r.url,
              domain: r.domain,
              authority: r.authority,
              publishedDate: r.publishedDate,
              snippet: r.content,
              ...(r.ikTid ? { indianKanoonTid: r.ikTid } : {}),
            })),
          });
        } catch (err: any) {
          this.logger.warn(`⚠️ [search_legal_web] failed: ${err.message}`);
          return JSON.stringify({
            status: 'WEB_SEARCH_ERROR',
            error: err.message,
          });
        }
      },
      {
        name: 'search_legal_web',
        description:
          'Primary web discovery tool powered by local SearXNG. Run one focused query first and evaluate its results before deciding if Indian Kanoon is needed. ' +
          `Suggested domains (optional—choose relevant domains dynamically or omit \`domains\` for broader discovery; never use indiacode.nic.in): ${DOMAIN_SUGGESTION_SUMMARY}.`,
        schema: z.object({
          query: z.string().min(2).describe('Concise legal search query keywords, Act/section, case name, or circular number.'),
          domains: z
            .array(z.string())
            .optional()
            .describe(
              `Optional list of target domains to scope results (e.g., ["sci.gov.in", "indiacode.gov.in"]). Omit for open legal discovery. Approved registry includes: ${OFFICIAL_LEGAL_DOMAINS.join(', ')}.`,
            ),
          maxResults: z
            .number()
            .int()
            .min(1)
            .max(15)
            .optional()
            .default(8)
            .describe('Maximum results to return (default 8).'),
        }),
      },
    );

    // 2. Indian Kanoon Search Tool: search_indian_kanoon
    const searchIndianKanoonTool = tool(
      async ({ query, pagenum = 0 }, config: LangGraphRunnableConfig) => {
        if (budget.usage.indianKanoonSearches >= budget.limits.indianKanoonSearches) {
          this.logger.warn(
            `🛑 [search_indian_kanoon] budget reached (${budget.usage.indianKanoonSearches}/${budget.limits.indianKanoonSearches}) for query="${query}"`,
          );
          return JSON.stringify({
            status: 'BUDGET_EXHAUSTED',
            message:
              'Indian Kanoon search budget reached for this turn. Inspect the retrieved `tid` results and call get_indian_kanoon_fragment or get_indian_kanoon_doc selectively instead of running more searches.',
          });
        }

        const normQ = `${this.normalizeQuery(query)} p${pagenum}`;
        const overlap = this.findOverlappingQuery(normQ, budget.executedIkQueries, 0.7);
        if (overlap) {
          this.logger.warn(`♻️ [search_indian_kanoon] skipped overlapping query="${query}"`);
          return JSON.stringify({
            status: 'DUPLICATE_QUERY_SKIPPED',
            message:
              'An overlapping Indian Kanoon search was already executed this turn. Review existing results and read matching documents instead.',
          });
        }

        const startTime = Date.now();
        this.logger.log(`🔧 [search_indian_kanoon] query="${query}", pagenum=${pagenum}`);

        const result = await this.indianKanoonService.search({
          query,
          pagenum,
          limit: 8,
        });

        budget.usage.indianKanoonSearches++;
        budget.executedIkQueries.push(normQ);

        if (result.docs.length === 0) {
          return JSON.stringify({
            status: 'NO_RESULTS',
            found: result.found,
            results: [],
            message: `No documents found on Indian Kanoon for "${query}".`,
          });
        }

        for (const doc of result.docs) {
          const docId = String(doc.tid);
          const existing = sourcesMap.get(docId);
          sourcesMap.set(docId, {
            docId,
            fileName: doc.title || existing?.fileName || `Indian Kanoon Doc ${docId}`,
            caseTitle: doc.title || existing?.caseTitle || `Indian Kanoon Doc ${docId}`,
            webViewLink: doc.url,
            sourceDomain: LEGAL_SOURCES.indian_kanoon.domain,
            sourceAuthority: LEGAL_SOURCES.indian_kanoon.authority,
            courtOrForum: doc.docsource || existing?.courtOrForum,
            court: doc.docsource || existing?.court,
            citation: doc.citation || existing?.citation,
            caseNumber: doc.citation || existing?.caseNumber || `IK-${docId}`,
            publishDate: doc.publishdate || existing?.publishDate,
            decisionDate: existing?.decisionDate,
            documentType: existing?.documentType || 'judgment_search_result',
            numCites: doc.numcites ?? existing?.numCites,
            numCitedBy: doc.numcitedby ?? existing?.numCitedBy,
            excerpt: existing?.excerpt || (doc.headline || '').slice(0, 320).trim(),
            discovered: true,
            documentFetched: existing?.documentFetched ?? false,
            metadataVerified: true,
            retrievedVia: this.addStage(existing?.retrievedVia || [], 'ik_search_snippet'),
            extractedPassages: this.mergePassage(existing?.extractedPassages || [], doc.headline),
          });
        }

        const count = result.docs.length;
        this.ragLogModel
          .create({
            threadId: (config?.configurable as any)?.thread_id || 'unknown',
            query,
            filters: { docType: 'indian_kanoon' },
            retrievedCount: result.totalFound || count,
            finalChunks: result.docs.map((d, idx) => ({
              documentId: String(d.tid),
              fileName: d.title,
              chunkIndex: idx,
              score: Number(((count - idx) / count).toFixed(3)),
            })),
            rerankerScores: result.docs.map((_, idx) => Number(((count - idx) / count).toFixed(3))),
            latencyMs: Date.now() - startTime,
          })
          .catch((err) => this.logger.warn(`RagLog write warning: ${err.message}`));

        return JSON.stringify({
          status: 'RESULTS_FOUND',
          found: result.found,
          results: result.docs.map((d) => ({
            tid: String(d.tid),
            title: d.title,
            headline: d.headline,
            docsource: d.docsource,
            publishdate: d.publishdate,
            citation: d.citation,
            docsize: d.docsize,
            url: d.url,
          })),
        });
      },
      {
        name: 'search_indian_kanoon',
        description:
          'Secondary Indian Kanoon judgment search tool. Only call after evaluating `search_legal_web` if judgments are missing or lack sufficient detail. ' +
          'Consolidate closely related terms into ONE well-constructed query instead of issuing multiple overlapping search queries.',
        schema: z.object({
          query: z.string().describe('Single consolidated legal search query for Indian Kanoon.'),
          pagenum: z.number().int().min(0).optional().default(0).describe('Zero-indexed page number (default 0).'),
        }),
      },
    );

    // 3. Fragment Reader Tool: get_indian_kanoon_fragment
    const getIndianKanoonFragmentTool = tool(
      async ({ doc_id, query }) => {
        const cleanId = String(doc_id).trim();
        if (budget.usage.documentReads >= budget.limits.documentReads) {
          this.logger.warn(
            `🛑 [get_indian_kanoon_fragment] read budget reached (${budget.usage.documentReads}/${budget.limits.documentReads})`,
          );
          return JSON.stringify({
            status: 'BUDGET_EXHAUSTED',
            message: 'Document retrieval budget reached for this turn. Synthesize your answer from collected evidence.',
          });
        }

        const readKey = `frag:${cleanId}:${this.normalizeQuery(query)}`;
        if (budget.executedReadKeys.includes(readKey)) {
          return JSON.stringify({
            status: 'DUPLICATE_READ_SKIPPED',
            message: 'This document fragment query was already fetched this turn.',
          });
        }

        this.logger.log(`🔧 [get_indian_kanoon_fragment] doc_id=${cleanId}, query="${query}"`);
        try {
          const frag = await this.indianKanoonService.getDocumentFragments(cleanId, query);
          budget.usage.documentReads++;
          budget.executedReadKeys.push(readKey);

          const id = String(frag.tid);
          const existing = sourcesMap.get(id);

          let webMatch: LegalSourceRecord | undefined;
          if (!existing) {
            for (const rec of sourcesMap.values()) {
              if (rec.webViewLink.includes(`/doc/${id}`)) {
                webMatch = rec;
                break;
              }
            }
          }

          const base = existing || webMatch;
          const passageText = frag.headline || '';
          sourcesMap.set(id, {
            docId: id,
            fileName: frag.title || base?.fileName || `Indian Kanoon Doc ${id}`,
            caseTitle: frag.title || base?.caseTitle || `Indian Kanoon Doc ${id}`,
            webViewLink: frag.url,
            sourceDomain: LEGAL_SOURCES.indian_kanoon.domain,
            sourceAuthority: LEGAL_SOURCES.indian_kanoon.authority,
            courtOrForum: base?.courtOrForum || 'Indian Kanoon',
            court: base?.court || 'Indian Kanoon',
            citation: base?.citation,
            caseNumber: base?.caseNumber || `IK-${id}`,
            publishDate: base?.publishDate,
            decisionDate: base?.decisionDate,
            documentType: 'judgment_fragment',
            numCites: base?.numCites,
            numCitedBy: base?.numCitedBy,
            excerpt: passageText ? passageText.slice(0, 320).trim() : base?.excerpt,
            discovered: true,
            documentFetched: true,
            metadataVerified: base?.metadataVerified ?? false,
            retrievedVia: this.addStage(base?.retrievedVia || [], 'ik_fragment'),
            extractedPassages: this.mergePassage(base?.extractedPassages || [], passageText),
          });

          return JSON.stringify({
            status: 'SUCCESS',
            tid: id,
            title: frag.title,
            url: frag.url,
            fragments: passageText || 'No matching fragments found.',
          });
        } catch (err: any) {
          return JSON.stringify({
            status: 'FRAGMENT_UNAVAILABLE',
            doc_id: cleanId,
            error: err.message,
            hint: 'Use get_indian_kanoon_doc if full judgment text is needed.',
          });
        }
      },
      {
        name: 'get_indian_kanoon_fragment',
        description:
          'Extract targeted matching paragraphs inside an Indian Kanoon judgment (`doc_id` / `tid`) for `query` without loading the entire document into context. ' +
          'Prefer calling this before `get_indian_kanoon_doc` for long judgments, or directly with a `tid` discovered from `search_legal_web`.',
        schema: z.object({
          doc_id: z.string().describe('The Indian Kanoon document ID (`tid`), e.g. "257876".'),
          query: z.string().describe('Concise keywords (2-4 core terms) to locate inside the judgment.'),
        }),
      },
    );

    // 4. Full Document Reader Tool: get_indian_kanoon_doc
    const getIndianKanoonDocTool = tool(
      async ({ doc_id, max_cites = 5 }) => {
        const cleanId = String(doc_id).trim();
        if (budget.usage.documentReads >= budget.limits.documentReads) {
          this.logger.warn(
            `🛑 [get_indian_kanoon_doc] read budget reached (${budget.usage.documentReads}/${budget.limits.documentReads})`,
          );
          return JSON.stringify({
            status: 'BUDGET_EXHAUSTED',
            message: 'Document retrieval budget reached for this turn. Synthesize your answer from collected evidence.',
          });
        }

        const readKey = `doc:${cleanId}`;
        if (budget.executedReadKeys.includes(readKey)) {
          return JSON.stringify({
            status: 'DUPLICATE_READ_SKIPPED',
            message: 'This full judgment document was already fetched this turn.',
          });
        }

        this.logger.log(`🔧 [get_indian_kanoon_doc] doc_id=${cleanId}, max_cites=${max_cites}`);
        try {
          const doc = await this.indianKanoonService.getDocument(cleanId, {
            maxCites: max_cites,
            maxCitedBy: 5,
            maxChars: 24_000,
          });

          budget.usage.documentReads++;
          budget.executedReadKeys.push(readKey);

          const id = String(doc.tid);
          const existing = sourcesMap.get(id);
          const leadingPassage = doc.text.slice(0, 1200).trim();

          sourcesMap.set(id, {
            docId: id,
            fileName: doc.title || existing?.fileName || `Indian Kanoon Doc ${id}`,
            caseTitle: doc.title || existing?.caseTitle || `Indian Kanoon Doc ${id}`,
            webViewLink: doc.url,
            sourceDomain: LEGAL_SOURCES.indian_kanoon.domain,
            sourceAuthority: LEGAL_SOURCES.indian_kanoon.authority,
            courtOrForum: doc.docsource || existing?.courtOrForum,
            court: doc.docsource || existing?.court,
            citation: existing?.citation,
            caseNumber: existing?.caseNumber || `IK-${id}`,
            publishDate: doc.publishdate || existing?.publishDate,
            decisionDate: existing?.decisionDate,
            documentType: 'judgment',
            numCites: doc.numcites ?? existing?.numCites,
            numCitedBy: doc.numcitedby ?? existing?.numCitedBy,
            excerpt: doc.text.slice(0, 320).trim(),
            discovered: true,
            documentFetched: true,
            metadataVerified: true,
            retrievedVia: this.addStage(existing?.retrievedVia || [], 'ik_full_doc'),
            extractedPassages: this.mergePassage(existing?.extractedPassages || [], leadingPassage),
          });

          return JSON.stringify({
            status: 'SUCCESS',
            tid: id,
            title: doc.title,
            docsource: doc.docsource,
            publishdate: doc.publishdate,
            totalChars: doc.totalChars,
            truncated: doc.totalChars > 24_000,
            url: doc.url,
            citeList: doc.citeList.slice(0, max_cites),
            citedbyList: doc.citedbyList.slice(0, 5),
            text: doc.text,
          });
        } catch (err: any) {
          return JSON.stringify({
            status: 'ERROR',
            doc_id: cleanId,
            error: err.message,
          });
        }
      },
      {
        name: 'get_indian_kanoon_doc',
        description:
          'Fetch judgment text (capped cleanly for context limits) and cited precedents for an Indian Kanoon `doc_id` (`tid`). ' +
          'Use selectively when fragments are insufficient and full facts, ratio decidendi, or operative order are needed.',
        schema: z.object({
          doc_id: z.string().describe('The Indian Kanoon document ID (`tid`), e.g. "3903784".'),
          max_cites: z
            .number()
            .int()
            .min(0)
            .max(50)
            .optional()
            .default(5)
            .describe('Max cited precedents to include (default 5).'),
        }),
      },
    );

    return [
      searchLegalWebTool,
      searchIndianKanoonTool,
      getIndianKanoonFragmentTool,
      getIndianKanoonDocTool,
    ];
  }
}
