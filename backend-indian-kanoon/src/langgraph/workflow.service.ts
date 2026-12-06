import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { InjectConnection } from '@nestjs/mongoose';
import { Connection } from 'mongoose';
import { ChatService } from '../chat/chat.service';
import {
  ToolsService,
  LegalResponseStatus,
  LegalSourceRecord,
  FinalMetadataSchema,
  StructuredLegalOutput,
  ResearchBudgetLimits,
  createTurnBudgetState,
} from './tools.service';
import { SystemMessage, AIMessage, HumanMessage } from '@langchain/core/messages';
import { ToolNode } from '@langchain/langgraph/prebuilt';
import {
  StateSchema,
  MessagesValue,
  ReducedValue,
  StateGraph,
  START,
  END,
  type GraphNode,
} from '@langchain/langgraph';
import { MongoDBSaver } from '@langchain/langgraph-checkpoint-mongodb';
import { z } from 'zod';
import { DISALLOWED_DOMAINS } from '../searxng/searxng.types';

function mergeSourcesRegistry(
  current: Record<string, LegalSourceRecord>,
  next: Record<string, LegalSourceRecord>,
): Record<string, LegalSourceRecord> {
  const merged: Record<string, LegalSourceRecord> = { ...(current || {}) };
  for (const [id, rec] of Object.entries(next || {})) {
    const prev = merged[id];
    if (!prev) {
      merged[id] = rec;
      continue;
    }
    const combinedStages = Array.from(
      new Set([...(prev.retrievedVia || []), ...(rec.retrievedVia || [])]),
    );
    const combinedPassages = [...(prev.extractedPassages || [])];
    for (const p of rec.extractedPassages || []) {
      if (p && !combinedPassages.some((existing) => existing === p || existing.includes(p.slice(0, 120)))) {
        combinedPassages.push(p);
      }
    }
    merged[id] = {
      ...prev,
      ...rec,
      courtOrForum: rec.courtOrForum || prev.courtOrForum,
      court: rec.court || prev.court,
      citation: rec.citation || prev.citation,
      publishDate: rec.publishDate || prev.publishDate,
      decisionDate: rec.decisionDate || prev.decisionDate,
      documentFetched: Boolean(prev.documentFetched || rec.documentFetched),
      metadataVerified: Boolean(prev.metadataVerified || rec.metadataVerified),
      discovered: Boolean(prev.discovered || rec.discovered),
      retrievedVia: combinedStages,
      extractedPassages: combinedPassages.slice(-6),
    };
  }
  return merged;
}

const AgentState = new StateSchema({
  messages: MessagesValue,
  sourcesRegistry: new ReducedValue(z.record(z.string(), z.any()).default(() => ({})), {
    reducer: (current, next) =>
      mergeSourcesRegistry(
        (current || {}) as Record<string, LegalSourceRecord>,
        (next || {}) as Record<string, LegalSourceRecord>,
      ),
  }),
});

type BudgetTier = 'simple' | 'standard' | 'complex';

const RESEARCH_BUDGETS: Record<BudgetTier, ResearchBudgetLimits> = {
  simple: { webSearches: 2, indianKanoonSearches: 1, documentReads: 2 },
  standard: { webSearches: 2, indianKanoonSearches: 1, documentReads: 3 },
  complex: { webSearches: 3, indianKanoonSearches: 2, documentReads: 5 },
};

const ROCKY_LEGAL_SYSTEM_PROMPT = `You are Rocky Legal, an authoritative AI legal research assistant specializing strictly in Indian law.

RESEARCH PRINCIPLES:
1. Understand the user's question first before deciding whether external legal research is necessary.
   - If the question concerns foreign law (e.g., US/UK cases) or non-legal topics, decline clearly without calling search tools.
2. Dynamically choose tools and sources based on the legal subject, forum, and document type:
   - Use \`search_legal_web\` (local SearXNG) as your primary web discovery tool; specify relevant \`domains\` dynamically or omit \`domains\` for open legal discovery.
   - Evaluate \`search_legal_web\` results before calling \`search_indian_kanoon\`. If \`search_legal_web\` already discovered relevant Indian Kanoon \`indianKanoonTid\` (\`tid\`) links, call \`get_indian_kanoon_fragment\` directly on that \`tid\` rather than searching again.

SEARCH EFFICIENCY AND COST CONTROL:
1. Prefer ONE well-constructed, consolidated search query over multiple overlapping search queries.
2. Do not call \`search_indian_kanoon\` automatically after every web search, and NEVER issue multiple parallel/similar \`search_indian_kanoon\` queries in the same turn.
3. Use \`search_indian_kanoon\` only when relevant judgments are missing from web results, search snippets lack sufficient document context, or additional precedent discovery is necessary.
4. Retrieve documents selectively (\`get_indian_kanoon_fragment\` before \`get_indian_kanoon_doc\`, keeping fragment queries short with 2-4 core terms). Do not fetch every document returned by search.
5. Stop researching once sufficient reliable evidence supports the answer.

LEGAL ANALYSIS & ACCURACY:
- Ground every claim in retrieved authorities; clearly cite Case Name, Court/Tribunal, Date (when known), or Act & Section Number.
- Distinguish facts, party arguments, and judicial holdings / operative directions.
- Never invent citations, dates, section numbers, or holdings. If evidence is insufficient or conflicting, state that clearly.
- Write your final answer directly in clean, structured Markdown (do not dump raw JSON or internal tool IDs in prose).`;

interface FinalStreamPayload {
  type: 'final_response';
  status: LegalResponseStatus;
  answerMarkdown: string;
  citedDocIds: string[];
  keyHoldings: string[];
  sources: Array<Omit<LegalSourceRecord, 'extractedPassages' | 'retrievedVia'>>;
  structured: StructuredLegalOutput;
}

@Injectable()
export class WorkflowService implements OnModuleInit {
  private readonly logger = new Logger(WorkflowService.name);
  private checkpointer!: MongoDBSaver;

  constructor(
    private readonly chatService: ChatService,
    private readonly toolsService: ToolsService,
    @InjectConnection() private readonly connection: Connection,
  ) {}

  onModuleInit() {
    const nativeClient = this.connection.getClient();
    const dbName = this.connection.db?.databaseName || 'rockyLegal';

    this.checkpointer = new MongoDBSaver({
      client: nativeClient as any,
      dbName,
    });

    this.logger.log('✅ LangGraph Workflow (Dynamic SearXNG + Indian Kanoon + Validate/Finalize + Streaming) ready');
  }

  private extractChunkText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .filter((p: any) => p && typeof p === 'object' && p.type === 'text' && typeof p.text === 'string')
        .map((p: any) => p.text)
        .join('');
    }
    return '';
  }

  private getLatestHumanQuery(messages: any[]): { idx: number; text: string } {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i] instanceof HumanMessage || messages[i]?._getType?.() === 'human') {
        return { idx: i, text: this.extractChunkText(messages[i]?.content) };
      }
    }
    return { idx: 0, text: '' };
  }

  private inferBudgetTier(query: string): BudgetTier {
    const lower = query.toLowerCase();
    const multiPartIndicators = [
      'compare',
      'distinguish',
      'conflict',
      'difference between',
      'both',
      'various high courts',
      'amendments',
      'and also',
    ];
    if (query.length > 220 || multiPartIndicators.filter((k) => lower.includes(k)).length >= 1) {
      return 'complex';
    }
    if (query.length < 60) {
      return 'simple';
    }
    return 'standard';
  }

  private countRecentToolStats(messages: any[]): {
    webCalls: number;
    ikCalls: number;
    latestQuery: string;
  } {
    const { idx, text } = this.getLatestHumanQuery(messages);
    let webCalls = 0;
    let ikCalls = 0;
    for (let i = idx; i < messages.length; i++) {
      const calls = (messages[i] as any)?.tool_calls;
      if (Array.isArray(calls)) {
        for (const c of calls) {
          if (c.name === 'search_legal_web') {
            webCalls++;
          } else if (
            c.name === 'search_indian_kanoon' ||
            c.name === 'get_indian_kanoon_fragment' ||
            c.name === 'get_indian_kanoon_doc'
          ) {
            ikCalls++;
          }
        }
      }
    }
    return { webCalls, ikCalls, latestQuery: text };
  }

  private isSafeSourceUrl(rawUrl: string | undefined): boolean {
    if (!rawUrl || typeof rawUrl !== 'string') return false;
    const lower = rawUrl.toLowerCase();
    if (!lower.startsWith('http://') && !lower.startsWith('https://')) return false;
    return !DISALLOWED_DOMAINS.some((blocked) => lower.includes(blocked));
  }

  private extractKeyTerms(text: string): string[] {
    const stop = new Set([
      'indian',
      'india',
      'court',
      'supreme',
      'high',
      'state',
      'union',
      'under',
      'section',
      'order',
      'act',
      'case',
      'judgment',
      'limited',
      'others',
      'versus',
    ]);
    return Array.from(
      new Set(
        text
          .toLowerCase()
          .replace(/[^a-z0-9\s]/g, ' ')
          .split(/\s+/)
          .filter((w) => w.length >= 4 && !stop.has(w)),
      ),
    );
  }

  /** Verifies a cited source actually aligns with retrieved passages / case/act terms. */
  private sourceSupportsResponse(
    source: LegalSourceRecord,
    answerText: string,
    userQuery: string,
  ): boolean {
    if (!this.isSafeSourceUrl(source.webViewLink)) return false;

    const corpus = `${answerText}\n${userQuery}`.toLowerCase();
    const evidenceText = [
      source.caseTitle,
      source.citation,
      source.caseNumber,
      source.courtOrForum,
      ...(source.extractedPassages || []),
    ]
      .filter(Boolean)
      .join(' ');

    const evidenceTerms = this.extractKeyTerms(evidenceText);
    if (evidenceTerms.length === 0) return false;

    const matchCount = evidenceTerms.filter((t) => corpus.includes(t)).length;
    if (source.documentFetched) {
      return matchCount >= 1;
    }
    // Discovery-only snippets require stronger textual grounding before being citation-eligible
    return matchCount >= 2;
  }

  private sanitizeForClient(
    rec: LegalSourceRecord,
  ): Omit<LegalSourceRecord, 'extractedPassages' | 'retrievedVia'> {
    const { extractedPassages: _p, retrievedVia: _r, ...rest } = rec;
    return rest;
  }

  private buildCompiledGraph(budgetLimits: ResearchBudgetLimits) {
    const sourcesMap = new Map<string, LegalSourceRecord>();
    const turnBudget = createTurnBudgetState(budgetLimits);
    const tools = this.toolsService.createToolsForRun(sourcesMap, turnBudget);

    const baseLlm = this.chatService.getLlm();
    const baseToolNode = new ToolNode(tools, { handleToolErrors: true });

    let validatedRegistrySnapshot: Record<string, LegalSourceRecord> = {};

    const syncMapFromState = (registry: Record<string, LegalSourceRecord> | undefined) => {
      if (!registry) return;
      for (const [id, rec] of Object.entries(registry)) {
        if (!sourcesMap.has(id)) {
          sourcesMap.set(id, rec);
        }
      }
    };

    // Node 1: Research & Answer Chatbot
    const chatbotNode: GraphNode<typeof AgentState> = async (state) => {
      syncMapFromState(state.sourcesRegistry as Record<string, LegalSourceRecord>);

      const today = new Date().toISOString().split('T')[0];
      const { usage, limits } = turnBudget;

      const availableTools = tools.filter((t) => {
        if (t.name === 'search_legal_web') return usage.webSearches < limits.webSearches;
        if (t.name === 'search_indian_kanoon') {
          return usage.indianKanoonSearches < limits.indianKanoonSearches;
        }
        return usage.documentReads < limits.documentReads;
      });

      const notice =
        availableTools.length === 0
          ? '\n\nRESEARCH BUDGET LIMIT REACHED: Stop researching and synthesize your grounded Markdown answer now from collected authorities.'
          : usage.indianKanoonSearches >= limits.indianKanoonSearches
            ? '\n\nINDIAN KANOON SEARCH BUDGET REACHED: Do not run more searches; read retrieved `tid` fragments selectively if needed or write your final answer now.'
            : '';

      const systemMessage = new SystemMessage(
        `${ROCKY_LEGAL_SYSTEM_PROMPT}\n\nCurrent Date: ${today}${notice}`,
      );

      const activeLlm =
        availableTools.length > 0 ? baseLlm.bindTools(availableTools) : baseLlm;

      const response = await activeLlm.invoke([systemMessage, ...state.messages]);
      return { messages: [response] };
    };

    // Node 2: Tool Execution + Persist Sources to Graph State
    const toolsNode: GraphNode<typeof AgentState> = async (state, config) => {
      syncMapFromState(state.sourcesRegistry as Record<string, LegalSourceRecord>);
      const result = await baseToolNode.invoke(state, config);
      const delta: Record<string, LegalSourceRecord> = {};
      for (const [id, rec] of sourcesMap.entries()) {
        delta[id] = rec;
      }
      return {
        messages: result.messages,
        sourcesRegistry: delta,
      };
    };

    // Node 3: Deterministic Evidence Validator (Backend-enforced safety checks)
    const validateNode: GraphNode<typeof AgentState> = async (state) => {
      syncMapFromState(state.sourcesRegistry as Record<string, LegalSourceRecord>);
      const currentRegistry = mergeSourcesRegistry(
        (state.sourcesRegistry || {}) as Record<string, LegalSourceRecord>,
        Object.fromEntries(sourcesMap.entries()),
      );

      const cleaned: Record<string, LegalSourceRecord> = {};
      for (const [id, rec] of Object.entries(currentRegistry)) {
        if (!this.isSafeSourceUrl(rec.webViewLink)) {
          this.logger.warn(`🚫 Blocked unsafe/disallowed source URL: ${rec.webViewLink}`);
          continue;
        }
        cleaned[id] = rec;
      }

      validatedRegistrySnapshot = cleaned;
      return { sourcesRegistry: cleaned };
    };

    // Node 4: Deterministic Finalization & Grounded Citation Filtering
    const finalizeNode: GraphNode<typeof AgentState> = async (state, config) => {
      const registry = Object.keys(validatedRegistrySnapshot).length
        ? validatedRegistrySnapshot
        : ((state.sourcesRegistry || {}) as Record<string, LegalSourceRecord>);

      const { webCalls, ikCalls, latestQuery } = this.countRecentToolStats(state.messages);
      const didResearch = webCalls + ikCalls > 0;

      const lastAi = [...state.messages]
        .reverse()
        .find((m) => m instanceof AIMessage || m?._getType?.() === 'ai');
      const draftMarkdown = this.extractChunkText(lastAi?.content).trim();

      const allRecords = Object.values(registry);
      const catalogText = allRecords
        .map((s) => {
          const stageTag = s.documentFetched ? 'FETCHED_CONTENT' : 'DISCOVERY_SNIPPET';
          const combined = [...(s.extractedPassages || [])]
            .reverse()
            .concat(s.excerpt ? [s.excerpt] : [])
            .join(' | ')
            .replace(/\s+/g, ' ');
          const limit = s.documentFetched ? 3000 : 800;
          const passagePreview =
            combined.length > limit
              ? `${combined.slice(0, Math.floor(limit * 0.45))} ... ${combined.slice(-Math.floor(limit * 0.5))}`
              : combined;
          return `- ID="${s.docId}" [${s.sourceAuthority.toUpperCase()} | ${stageTag}]: ${s.caseTitle} (${s.courtOrForum || s.sourceDomain}) | Passage: ${passagePreview}`;
        })
        .join('\n');

      const structuredLlm = baseLlm.withStructuredOutput(FinalMetadataSchema);
      const evalPrompt =
        `Evaluate the user's question, the assistant's Markdown answer, and the retrieved legal sources below.\n` +
        `Return strict structured metadata:\n` +
        `- status:\n` +
        `  * "OUT_OF_SCOPE": non-Indian law or non-legal question declined by assistant.\n` +
        `  * "NO_EVIDENCE": Indian legal research returned no relevant authorities.\n` +
        `  * "INSUFFICIENT_EVIDENCE": retrieved snippets/sources are insufficient or unverified to support a definitive legal answer.\n` +
        `  * "ANSWERED": response is well-supported by verified/relevant retrieved authorities.\n` +
        `- citedDocIds: ONLY exact IDs from the catalog below whose passages actually support claims made in the answer ([] if not ANSWERED). Prefer OFFICIAL and SECONDARY (e.g. indiankanoon.org) legal authorities over generic WEB pages whenever available.\n` +
        `- keyHoldings: 2-4 crisp bullet takeaways.\n\n` +
        `User Question: ${latestQuery}\n\n` +
        `Retrieved Sources Catalog:\n${catalogText || '(No external sources retrieved)'}\n\n` +
        `Assistant Draft Answer:\n${draftMarkdown}`;

      let status: LegalResponseStatus = 'INSUFFICIENT_EVIDENCE';
      let citedDocIds: string[] = [];
      let keyHoldings: string[] = [];

      try {
        const meta = await structuredLlm.invoke(evalPrompt);
        status = meta.status;
        keyHoldings = Array.isArray(meta.keyHoldings) ? meta.keyHoldings : [];

        if (status === 'ANSWERED') {
          const uniqueIds = Array.from(
            new Set((meta.citedDocIds || []).map((id) => String(id).trim())),
          );
          const validatedSources: LegalSourceRecord[] = [];
          for (const id of uniqueIds) {
            const rec = registry[id];
            if (!rec) continue;
            if (this.sourceSupportsResponse(rec, draftMarkdown, latestQuery)) {
              validatedSources.push(rec);
            }
          }

          // Order verified sources cleanly: fetched content & official/secondary authorities first
          const authorityOrder: Record<string, number> = { official: 0, secondary: 1, web: 2 };
          validatedSources.sort((a, b) => {
            if (a.documentFetched !== b.documentFetched) {
              return a.documentFetched ? -1 : 1;
            }
            return (authorityOrder[a.sourceAuthority] ?? 2) - (authorityOrder[b.sourceAuthority] ?? 2);
          });

          // If authoritative legal sources (official/secondary) were cited, drop generic non-legal web results (e.g. Wikipedia)
          const hasAuthoritative = validatedSources.some((s) => s.sourceAuthority !== 'web');
          const filteredSources = hasAuthoritative
            ? validatedSources.filter((s) => s.sourceAuthority !== 'web')
            : validatedSources;

          citedDocIds = filteredSources.map((s) => s.docId);

          // Prevent ungrounded ANSWERED claims when research ran but zero citations passed validation
          if (didResearch && filteredSources.length === 0) {
            status = allRecords.length > 0 ? 'INSUFFICIENT_EVIDENCE' : 'NO_EVIDENCE';
            citedDocIds = [];
          }
        }
      } catch (err: any) {
        // Safe failure: NEVER mark ANSWERED or bulk-cite candidate sources on parser/API error
        this.logger.warn(`⚠️ Final metadata validation failed (${err.message}); defaulting safely.`);
        status = allRecords.length > 0 ? 'INSUFFICIENT_EVIDENCE' : 'NO_EVIDENCE';
        citedDocIds = [];
        keyHoldings = [];
      }

      const finalSources =
        status === 'ANSWERED'
          ? citedDocIds
              .map((id) => registry[id])
              .filter((s): s is LegalSourceRecord => Boolean(s))
              .map((s) => this.sanitizeForClient(s))
          : [];

      const structured: StructuredLegalOutput = {
        status,
        answerMarkdown: draftMarkdown,
        citedDocIds: finalSources.map((s) => s.docId),
        keyHoldings: status === 'ANSWERED' ? keyHoldings : [],
      };

      const payload: FinalStreamPayload = {
        type: 'final_response',
        status,
        answerMarkdown: draftMarkdown,
        citedDocIds: structured.citedDocIds,
        keyHoldings: structured.keyHoldings || [],
        sources: finalSources,
        structured,
      };

      config.writer?.(payload);
      return {};
    };

    const routeAfterChatbot = (state: typeof AgentState.State) => {
      const last = state.messages.at(-1) as AIMessage | undefined;
      if (last?.tool_calls && last.tool_calls.length > 0) {
        return 'tools';
      }
      return 'validate';
    };

    return new StateGraph(AgentState)
      .addNode('chatbot', chatbotNode)
      .addNode('tools', toolsNode)
      .addNode('validate', validateNode)
      .addNode('finalize', finalizeNode)
      .addEdge(START, 'chatbot')
      .addConditionalEdges('chatbot', routeAfterChatbot, ['tools', 'validate'])
      .addEdge('tools', 'chatbot')
      .addEdge('validate', 'finalize')
      .addEdge('finalize', END)
      .compile({ checkpointer: this.checkpointer });
  }

  async executeChat(
    inputMessages: any[],
    threadId: string,
  ): Promise<{
    answerMarkdown: string;
    sources: Array<Omit<LegalSourceRecord, 'extractedPassages' | 'retrievedVia'>>;
    status: LegalResponseStatus;
    keyHoldings: string[];
    structuredResponse: StructuredLegalOutput;
  }> {
    for await (const ev of this.streamChat(inputMessages, threadId)) {
      if (ev.event === 'done') {
        const parsed = JSON.parse(ev.data);
        return {
          answerMarkdown: parsed.fullText,
          sources: parsed.sources || [],
          status: parsed.status,
          keyHoldings: parsed.keyHoldings || [],
          structuredResponse: parsed.structuredResponse,
        };
      }
    }

    return {
      answerMarkdown: '',
      sources: [],
      status: 'NO_EVIDENCE',
      keyHoldings: [],
      structuredResponse: {
        status: 'NO_EVIDENCE',
        answerMarkdown: '',
        citedDocIds: [],
      },
    };
  }

  async *streamChat(
    inputMessages: any[],
    threadId: string,
  ): AsyncGenerator<{ event: string; data: string }> {
    const queryText = this.getLatestHumanQuery(inputMessages).text;
    const budgetLimits = RESEARCH_BUDGETS[this.inferBudgetTier(queryText)];
    const graph = this.buildCompiledGraph(budgetLimits);

    const config = {
      configurable: { thread_id: threadId },
      recursionLimit: 24,
      streamMode: ['messages', 'custom'] as Array<'messages' | 'custom'>,
    };

    let streamedText = '';
    let finalPayload: FinalStreamPayload | null = null;

    const stream = await (graph as any).stream({ messages: inputMessages }, config as any);

    for await (const chunk of stream) {
      const [mode, data] = chunk as unknown as [string, any];

      if (mode === 'messages') {
        const [messageChunk, metadata] = data;
        if (metadata?.langgraph_node === 'chatbot') {
          const hasToolChunk =
            Array.isArray(messageChunk?.tool_call_chunks) &&
            messageChunk.tool_call_chunks.length > 0;
          const hasToolCalls =
            Array.isArray(messageChunk?.tool_calls) && messageChunk.tool_calls.length > 0;
          if (!hasToolChunk && !hasToolCalls) {
            const token = this.extractChunkText(messageChunk?.content);
            if (token) {
              streamedText += token;
              yield {
                event: 'token',
                data: JSON.stringify({ token }),
              };
            }
          }
        }
      } else if (mode === 'custom') {
        if (data?.type === 'final_response') {
          finalPayload = data as FinalStreamPayload;
        }
      }
    }

    const fullText = finalPayload?.answerMarkdown || streamedText;
    const status: LegalResponseStatus = finalPayload?.status || 'INSUFFICIENT_EVIDENCE';
    const sources = finalPayload?.sources || [];
    const keyHoldings = finalPayload?.keyHoldings || [];
    const structuredResponse: StructuredLegalOutput = finalPayload?.structured || {
      status,
      answerMarkdown: fullText,
      citedDocIds: [],
      keyHoldings,
    };

    if (!streamedText && fullText) {
      yield {
        event: 'token',
        data: JSON.stringify({ token: fullText }),
      };
    }

    if (sources.length > 0 || keyHoldings.length > 0 || status !== 'ANSWERED') {
      yield {
        event: 'sources',
        data: JSON.stringify({
          sources,
          status,
          keyHoldings,
        }),
      };
    }

    yield {
      event: 'done',
      data: JSON.stringify({
        fullText,
        sources,
        status,
        keyHoldings,
        structuredResponse,
      }),
    };
  }

  async deleteThread(threadId: string): Promise<void> {
    try {
      if (typeof (this.checkpointer as any)?.deleteThread === 'function') {
        await (this.checkpointer as any).deleteThread(threadId);
        this.logger.log(`🗑️ Deleted LangGraph checkpoints for thread: ${threadId}`);
        return;
      }
    } catch (err: any) {
      this.logger.warn(`⚠️ checkpointer.deleteThread failed, falling back to manual cleanup: ${err.message}`);
    }

    try {
      const db = this.connection.db;
      if (db) {
        await db.collection('checkpoints').deleteMany({ thread_id: threadId });
        await db.collection('checkpoint_writes').deleteMany({ thread_id: threadId });
        this.logger.log(`🗑️ Manually cleared LangGraph checkpoints for thread: ${threadId}`);
      }
    } catch (err: any) {
      this.logger.warn(`Failed to clear LangGraph checkpoints manually: ${err.message}`);
    }
  }
}
