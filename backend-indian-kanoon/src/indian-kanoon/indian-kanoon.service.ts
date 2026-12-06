import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import axios, { AxiosInstance } from 'axios';
import { constants as cryptoConstants, createSign } from 'crypto';
import { v4 as uuidv4 } from 'uuid';

export interface IkSearchParams {
  query: string;
  pagenum?: number;
  limit?: number;
}

export interface IkSearchDoc {
  tid: number;
  title: string;
  headline: string;
  docsource: string;
  publishdate?: string;
  citation?: string;
  docsize?: number;
  numcites?: number;
  numcitedby?: number;
  fragment?: boolean;
  url: string;
}

export interface IkSearchResult {
  found: string;
  totalFound: number;
  docs: IkSearchDoc[];
}

export interface IkDocFragmentResult {
  tid: number;
  title: string;
  headline: string;
  formInput?: string;
  url: string;
}

export interface IkDocumentResult {
  tid: number;
  title: string;
  docsource: string;
  publishdate?: string;
  numcites?: number;
  numcitedby?: number;
  text: string;
  totalChars: number;
  url: string;
  citeList: Array<{ tid: number; title: string }>;
  citedbyList: Array<{ tid: number; title: string }>;
}

export interface IkDocMetaResult {
  tid: number;
  title: string;
  doctype?: string;
  publishdate?: string;
  caseno?: string | null;
  numcites?: number;
  numcitedby?: number;
  url: string;
}

/**
 * Client service for the official Indian Kanoon API (https://api.indiankanoon.org).
 * Sends authenticated POST form requests with `Authorization: Token <token>` (or RSA HMAC).
 */
@Injectable()
export class IndianKanoonService {
  private readonly logger = new Logger(IndianKanoonService.name);
  private readonly http: AxiosInstance;
  private readonly baseUrl: string;
  private readonly apiToken: string;
  private readonly customerEmail: string;
  private readonly privateKeyPem: string;

  constructor(private readonly configService: ConfigService) {
    this.baseUrl = (
      this.configService.get<string>('INDIAN_KANOON_BASE_URL') || 'https://api.indiankanoon.org'
    ).replace(/\/+$/, '');
    this.apiToken = (this.configService.get<string>('INDIAN_KANOON_API_TOKEN') || '').trim();
    this.customerEmail = (this.configService.get<string>('INDIAN_KANOON_CUSTOMER_EMAIL') || '').trim();
    this.privateKeyPem = (this.configService.get<string>('INDIAN_KANOON_PRIVATE_KEY') || '')
      .replace(/\\n/g, '\n')
      .trim();

    this.http = axios.create({
      baseURL: this.baseUrl,
      timeout: 20_000,
    });
  }

  /** Strips HTML tags and normalizes whitespace in Indian Kanoon HTML responses. */
  public stripHtml(html: string | undefined | null): string {
    if (!html) return '';
    return html
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<\/(p|div|li|h[1-6]|blockquote|tr|td|th)>/gi, '\n')
      .replace(/<(?:p|div|li|h[1-6]|blockquote|tr|td|th)\b[^>]*>/gi, ' ')
      .replace(/<\/?(?:b|strong|i|em|u|span|a|small|sup|sub)\b[^>]*>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&apos;|&#0*39;|&#x0*27;/gi, "'")
      .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .replace(/[ \t]{2,}/g, ' ')
      .trim();
  }

  private buildHeaders(pathWithParams: string): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      'Content-Type': 'application/x-www-form-urlencoded',
    };

    if (this.apiToken) {
      headers['Authorization'] = `Token ${this.apiToken}`;
      return headers;
    }

    if (this.customerEmail && this.privateKeyPem) {
      const rawMessage = `${Date.now()}:${uuidv4()}:${pathWithParams}`;
      const signer = createSign('RSA-SHA256');
      signer.update(rawMessage);
      signer.end();
      const signature = signer.sign({
        key: this.privateKeyPem,
        padding: cryptoConstants.RSA_PKCS1_PADDING,
      });

      headers['X-Customer'] = this.customerEmail;
      headers['X-Message'] = Buffer.from(rawMessage, 'utf8').toString('base64');
      headers['Authorization'] = `HMAC ${signature.toString('base64')}`;
      return headers;
    }

    throw new Error(
      'Indian Kanoon API credentials missing: set INDIAN_KANOON_API_TOKEN in backend-indian-kanoon/.env.',
    );
  }

  private async postForm<T>(path: string, formFields: Record<string, string> = {}): Promise<T> {
    const formBody = new URLSearchParams(formFields).toString();
    const headers = this.buildHeaders(formBody ? `${path}?${formBody}` : path);

    try {
      const { data } = await this.http.post<any>(path, formBody || undefined, { headers });
      if (data?.errmsg) {
        throw new Error(`Indian Kanoon API error: ${data.errmsg}`);
      }
      return data as T;
    } catch (err: any) {
      const status = err?.response?.status;
      const errDetail = err?.response?.data?.errmsg || err?.response?.data?.detail || err?.message;
      if (status === 403) {
        throw new Error(`Indian Kanoon authentication failed (403): ${errDetail}`);
      }
      if (status === 402) {
        throw new Error(`Indian Kanoon API balance exhausted (402): ${errDetail}`);
      }
      throw new Error(errDetail || 'Indian Kanoon API request failed');
    }
  }

  private parseTotalFound(found: string | undefined): number {
    if (!found) return 0;
    const match = found.match(/of\s+(\d+)/i);
    if (match) return parseInt(match[1], 10);
    const num = parseInt(found.replace(/\D/g, ''), 10);
    return Number.isNaN(num) ? 0 : num;
  }

  /** Primary Search: POST /search/ with form data `formInput` & `pagenum`, returning top 5–8 clean results. */
  async search(params: IkSearchParams): Promise<IkSearchResult> {
    const cleanQuery = params.query?.trim();
    if (!cleanQuery) {
      throw new BadRequestException('Search query cannot be empty.');
    }

    const pagenum = Math.max(0, params.pagenum ?? 0);
    const limit = Math.min(8, Math.max(5, params.limit ?? 8));

    this.logger.debug(`🔎 Indian Kanoon POST /search/ formInput="${cleanQuery}" pagenum=${pagenum}`);
    const data = await this.postForm<any>('/search/', {
      formInput: cleanQuery,
      pagenum: String(pagenum),
    });

    const rawDocs: any[] = Array.isArray(data?.docs) ? data.docs : [];
    const docs: IkSearchDoc[] = rawDocs.slice(0, limit).map((d) => ({
      tid: Number(d.tid),
      title: this.stripHtml(d.title),
      headline: this.stripHtml(d.headline),
      docsource: d.docsource || 'Indian Kanoon',
      publishdate: d.publishdate || undefined,
      citation: d.citation || undefined,
      docsize: typeof d.docsize === 'number' ? d.docsize : undefined,
      numcites: typeof d.numcites === 'number' ? d.numcites : undefined,
      numcitedby: typeof d.numcitedby === 'number' ? d.numcitedby : undefined,
      fragment: d.fragment,
      url: `https://indiankanoon.org/doc/${d.tid}/`,
    }));

    return {
      found: String(data?.found || '0'),
      totalFound: this.parseTotalFound(data?.found),
      docs,
    };
  }

  /** Document Content: POST /doc/{doc_id}/ with form data `maxcites`. */
  async getDocument(
    docId: string,
    opts?: { maxCites?: number; maxCitedBy?: number; maxChars?: number },
  ): Promise<IkDocumentResult> {
    const cleanId = String(docId).trim();
    if (!cleanId) {
      throw new BadRequestException('doc_id is required.');
    }

    const formFields: Record<string, string> = {
      maxcites: String(Math.min(50, Math.max(0, opts?.maxCites ?? 5))),
      maxcitedby: String(Math.min(50, Math.max(0, opts?.maxCitedBy ?? 5))),
    };

    const data = await this.postForm<any>(`/doc/${encodeURIComponent(cleanId)}/`, formFields);
    const plainText = this.stripHtml(data?.doc);
    const totalChars = plainText.length;
    const maxChars = opts?.maxChars ?? 24_000;

    let text = plainText;
    if (totalChars > maxChars) {
      const headLen = Math.floor(maxChars * 0.45);
      const tailLen = maxChars - headLen;
      text =
        `${plainText.slice(0, headLen)}\n\n` +
        `[... Omitted middle ${totalChars - maxChars} of ${totalChars} characters. Call get_indian_kanoon_fragment for targeted middle passages ...]\n\n` +
        `${plainText.slice(-tailLen)}`;
    }

    return {
      tid: Number(data?.tid ?? cleanId),
      title: this.stripHtml(data?.title),
      docsource: data?.docsource || 'Indian Kanoon',
      publishdate: data?.publishdate || undefined,
      numcites: typeof data?.numcites === 'number' ? data.numcites : undefined,
      numcitedby: typeof data?.numcitedby === 'number' ? data.numcitedby : undefined,
      text,
      totalChars,
      url: `https://indiankanoon.org/doc/${cleanId}/`,
      citeList: Array.isArray(data?.citeList) ? data.citeList : [],
      citedbyList: Array.isArray(data?.citedbyList) ? data.citedbyList : [],
    };
  }

  /** Document Fragments: POST /docfragment/{doc_id}/ with form data `formInput`. */
  async getDocumentFragments(docId: string, query: string): Promise<IkDocFragmentResult> {
    const cleanId = String(docId).trim();
    const cleanQuery = query?.trim();
    if (!cleanId || !cleanQuery) {
      throw new BadRequestException('Both doc_id and query are required for fragments.');
    }

    const data = await this.postForm<any>(`/docfragment/${encodeURIComponent(cleanId)}/`, {
      formInput: cleanQuery,
    });

    const headlineText = Array.isArray(data?.headline)
      ? data.headline.map((h: string) => this.stripHtml(h)).join('\n\n')
      : this.stripHtml(data?.headline);

    return {
      tid: Number(data?.tid ?? cleanId),
      title: this.stripHtml(data?.title),
      headline: headlineText,
      formInput: data?.formInput,
      url: `https://indiankanoon.org/doc/${cleanId}/`,
    };
  }

  /** Lightweight Metadata: POST /docmeta/{doc_id}/. */
  async getDocumentMeta(docId: string): Promise<IkDocMetaResult> {
    const cleanId = String(docId).trim();
    const data = await this.postForm<any>(`/docmeta/${encodeURIComponent(cleanId)}/`);
    return {
      tid: Number(data?.tid ?? cleanId),
      title: this.stripHtml(data?.title),
      doctype: data?.doctype || undefined,
      publishdate: data?.publishdate || undefined,
      caseno: data?.caseno ?? null,
      numcites: typeof data?.numcites === 'number' ? data.numcites : undefined,
      numcitedby: typeof data?.numcitedby === 'number' ? data.numcitedby : undefined,
      url: `https://indiankanoon.org/doc/${cleanId}/`,
    };
  }
}
