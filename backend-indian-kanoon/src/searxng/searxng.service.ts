import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { createHash } from 'crypto';
import {
  DISALLOWED_DOMAINS,
  resolveSourceDomainInfo,
  SearxngPortalResult,
  SearxngSearchResponse,
} from './searxng.types';

export interface SearchLegalWebParams {
  query: string;
  domains?: string[];
  maxResults?: number;
}

/**
 * NestJS service wrapping the local SearXNG Docker instance (`http://127.0.0.1:8080`).
 * Supports dynamic single-domain, multi-domain, or unrestricted legal web discovery
 * while blocking legacy domains like `indiacode.nic.in` and tagging authority levels.
 */
@Injectable()
export class SearxngService {
  private readonly logger = new Logger(SearxngService.name);
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl = (
      this.configService.get<string>('SEARXNG_URL') || 'http://127.0.0.1:8080'
    ).replace(/\/+$/, '');

    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 15_000,
    });
  }

  private normalizeDomain(raw: string): string | null {
    const cleaned = raw
      .trim()
      .toLowerCase()
      .replace(/^https?:\/\//, '')
      .replace(/\/.*$/, '')
      .replace(/^www\./, '');
    if (!cleaned || !/^[a-z0-9.-]+\.[a-z]{2,}$/.test(cleaned)) {
      return null;
    }
    return cleaned;
  }

  private isDisallowedUrlOrDomain(target: string): boolean {
    const lower = target.toLowerCase();
    return DISALLOWED_DOMAINS.some((blocked) => lower.includes(blocked));
  }

  private matchesHostname(rawUrl: string, domain: string): boolean {
    try {
      const host = new URL(rawUrl).hostname.toLowerCase();
      return host === domain || host.endsWith(`.${domain}`);
    } catch {
      return false;
    }
  }

  private extractIndianKanoonTid(rawUrl: string): string | undefined {
    const match = rawUrl.match(/indiankanoon\.org\/(?:doc|docfragment)\/(\d+)/i);
    return match?.[1];
  }

  private async runSingleQuery(
    scopedQuery: string,
    targetDomain?: string,
  ): Promise<SearxngPortalResult[]> {
    this.logger.debug(`🌐 SearXNG query: "${scopedQuery}"`);

    try {
      const { data } = await this.http.get<any>('/search', {
        params: {
          q: scopedQuery,
          format: 'json',
        },
        headers: {
          Accept: 'application/json',
        },
      });

      const rawResults: any[] = Array.isArray(data?.results) ? data.results : [];
      const mapped: SearxngPortalResult[] = [];

      for (const item of rawResults) {
        const url = String(item?.url || '').trim();
        if (!url || this.isDisallowedUrlOrDomain(url)) {
          continue;
        }
        if (targetDomain && !this.matchesHostname(url, targetDomain)) {
          continue;
        }

        const resolved = resolveSourceDomainInfo(url);
        const urlHash = createHash('sha1').update(url).digest('hex').slice(0, 8);
        const rank = mapped.length + 1;

        mapped.push({
          id: `web:${resolved.domain}:${urlHash}`,
          title: String(item.title || url || `Search Result ${rank}`).trim(),
          url,
          content: String(item.content || '').trim(),
          domain: resolved.domain,
          sourceLabel: resolved.label,
          authority: resolved.authority,
          engine: typeof item.engine === 'string' ? item.engine : undefined,
          publishedDate:
            typeof item.publishedDate === 'string' && item.publishedDate
              ? item.publishedDate
              : undefined,
          rank,
          ikTid: this.extractIndianKanoonTid(url),
        });
      }

      return mapped;
    } catch (err: any) {
      const status = err?.response?.status;
      if (status === 403) {
        throw new Error(
          'SearXNG returned 403 Forbidden. Ensure `json` is enabled under `search.formats` in ~/searxng/settings.yml.',
        );
      }
      if (err?.code === 'ECONNREFUSED') {
        throw new Error(
          `SearXNG service unavailable at ${this.baseUrl}. Start the container with: docker start searxng`,
        );
      }
      throw new Error(`SearXNG search failed: ${err?.message || 'Unknown error'}`);
    }
  }

  /**
   * Executes dynamic web legal search via SearXNG.
   * Supports searching across zero domains (unrestricted discovery), one domain,
   * or multiple domains in parallel, deduplicating URLs and ranking official sources first.
   */
  async searchLegalWeb(params: SearchLegalWebParams): Promise<SearxngSearchResponse> {
    const cleanQuery = params.query?.trim();
    if (!cleanQuery) {
      throw new BadRequestException('Search query cannot be empty.');
    }

    if (this.isDisallowedUrlOrDomain(cleanQuery)) {
      throw new BadRequestException(
        'Legacy domain indiacode.nic.in is disallowed. Use indiacode.gov.in instead.',
      );
    }

    const maxResults = Math.min(20, Math.max(1, params.maxResults ?? 8));
    const uniqueDomains = Array.from(
      new Set(
        (params.domains || [])
          .map((d) => this.normalizeDomain(d))
          .filter((d): d is string => Boolean(d))
          .filter((d) => !this.isDisallowedUrlOrDomain(d)),
      ),
    ).slice(0, 6);

    const queries: string[] = [];
    let collected: SearxngPortalResult[] = [];

    if (uniqueDomains.length === 0) {
      queries.push(cleanQuery);
      collected = await this.runSingleQuery(cleanQuery);
    } else {
      const batch = await Promise.allSettled(
        uniqueDomains.map((domain) => {
          const q = `site:${domain} ${cleanQuery}`;
          queries.push(q);
          return this.runSingleQuery(q, domain);
        }),
      );

      let firstError: Error | null = null;
      for (const settled of batch) {
        if (settled.status === 'fulfilled') {
          collected.push(...settled.value);
        } else if (!firstError) {
          firstError = settled.reason instanceof Error ? settled.reason : new Error(String(settled.reason));
        }
      }

      if (collected.length === 0 && firstError) {
        throw firstError;
      }
    }

    // Deduplicate by normalized URL and prioritize official > secondary > web, then rank
    const authorityWeight: Record<string, number> = {
      official: 0,
      secondary: 1,
      web: 2,
    };
    const seenUrls = new Set<string>();
    const deduped: SearxngPortalResult[] = [];
    for (const item of collected) {
      const normalizedUrl = item.url.replace(/\/+$/, '');
      if (seenUrls.has(normalizedUrl)) continue;
      seenUrls.add(normalizedUrl);
      deduped.push(item);
    }

    deduped.sort((a, b) => {
      const authDiff = (authorityWeight[a.authority] ?? 2) - (authorityWeight[b.authority] ?? 2);
      if (authDiff !== 0) return authDiff;
      return a.rank - b.rank;
    });

    const results = deduped.slice(0, maxResults).map((r, idx) => ({
      ...r,
      rank: idx + 1,
    }));

    return {
      queries,
      domains: uniqueDomains,
      results,
    };
  }
}
