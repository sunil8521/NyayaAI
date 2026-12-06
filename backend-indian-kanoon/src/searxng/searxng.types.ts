export type SourceAuthority = 'official' | 'secondary' | 'web';

export type LegalSourceCategory =
  | 'court'
  | 'consumer'
  | 'legislation'
  | 'tribunal'
  | 'regulator'
  | 'legal_search';

export interface LegalSourceConfig {
  domain: string;
  label: string;
  category: LegalSourceCategory;
  documentTypes: readonly string[];
  authority: 'official' | 'secondary';
}

export const LEGAL_SOURCES = {
  // Courts
  supreme_court: {
    domain: 'sci.gov.in',
    label: 'Supreme Court of India — Judgments & Orders',
    category: 'court',
    documentTypes: ['judgment', 'order'],
    authority: 'official',
  },
  ecourts: {
    domain: 'ecourts.gov.in',
    label: 'eCourts — District Court Services',
    category: 'court',
    documentTypes: ['case_details', 'order'],
    authority: 'official',
  },
  high_courts: {
    domain: 'hcservices.ecourts.gov.in',
    label: 'High Courts — Judgments & Orders',
    category: 'court',
    documentTypes: ['judgment', 'order'],
    authority: 'official',
  },

  // Consumer Disputes
  e_jagriti: {
    domain: 'e-jagriti.gov.in',
    label: 'e-Jagriti — Consumer Cases, Judgments & Status',
    category: 'consumer',
    documentTypes: ['judgment', 'order', 'case_details'],
    authority: 'official',
  },
  ncdrc: {
    domain: 'ncdrc.nic.in',
    label: 'NCDRC — National Consumer Commission',
    category: 'consumer',
    documentTypes: ['judgment', 'order'],
    authority: 'official',
  },

  // Legislation
  india_code: {
    domain: 'indiacode.gov.in',
    label: 'India Code — Central & State Acts',
    category: 'legislation',
    documentTypes: ['act', 'section', 'rule'],
    authority: 'official',
  },
  e_gazette: {
    domain: 'egazette.gov.in',
    label: 'e-Gazette — Official Government Notifications',
    category: 'legislation',
    documentTypes: ['notification', 'gazette'],
    authority: 'official',
  },
  legislative_dept: {
    domain: 'legislative.gov.in',
    label: 'Legislative Department — Laws & Publications',
    category: 'legislation',
    documentTypes: ['act', 'bill', 'publication'],
    authority: 'official',
  },

  // Corporate and appellate tribunals
  nclt: {
    domain: 'nclt.gov.in',
    label: 'NCLT — Corporate Law & Insolvency Orders',
    category: 'tribunal',
    documentTypes: ['judgment', 'order', 'notice'],
    authority: 'official',
  },
  nclat: {
    domain: 'nclat.nic.in',
    label: 'NCLAT — Corporate Appellate Judgments',
    category: 'tribunal',
    documentTypes: ['judgment', 'order'],
    authority: 'official',
  },

  // Regulatory authorities
  cci: {
    domain: 'cci.gov.in',
    label: 'CCI — Competition Law & Orders',
    category: 'regulator',
    documentTypes: ['order', 'regulation'],
    authority: 'official',
  },
  rbi: {
    domain: 'rbi.org.in',
    label: 'RBI — Banking Regulations & Circulars',
    category: 'regulator',
    documentTypes: ['circular', 'regulation', 'direction'],
    authority: 'official',
  },
  sebi: {
    domain: 'sebi.gov.in',
    label: 'SEBI — Securities Regulations & Orders',
    category: 'regulator',
    documentTypes: ['order', 'regulation', 'circular'],
    authority: 'official',
  },

  // Independent legal research
  indian_kanoon: {
    domain: 'indiankanoon.org',
    label: 'Indian Kanoon — Legal Judgment Search',
    category: 'legal_search',
    documentTypes: ['judgment', 'act'],
    authority: 'secondary',
  },
  scc_online: {
    domain: 'scconline.com',
    label: 'SCC Online — Legal Research Database',
    category: 'legal_search',
    documentTypes: ['judgment', 'commentary'],
    authority: 'secondary',
  },
  manupatra: {
    domain: 'manupatra.com',
    label: 'Manupatra — Legal Research Database',
    category: 'legal_search',
    documentTypes: ['judgment', 'statute'],
    authority: 'secondary',
  },
} as const satisfies Record<string, LegalSourceConfig>;

export const OFFICIAL_LEGAL_DOMAINS: string[] = Object.values(LEGAL_SOURCES).map((s) => s.domain);

export const OFFICIAL_LEGAL_DOMAIN_LABELS: Record<string, string> = Object.fromEntries(
  Object.values(LEGAL_SOURCES).map((s) => [s.domain, s.label]),
);

export const DISALLOWED_DOMAINS = ['indiacode.nic.in'] as const;

export function resolveSourceDomainInfo(rawUrl: string): {
  domain: string;
  label: string;
  authority: SourceAuthority;
} {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    // Match deepest/most specific domain first (e.g. hcservices.ecourts.gov.in before ecourts.gov.in)
    const entries = Object.values(LEGAL_SOURCES).sort((a, b) => b.domain.length - a.domain.length);
    for (const entry of entries) {
      if (host === entry.domain || host.endsWith(`.${entry.domain}`)) {
        return {
          domain: entry.domain,
          label: entry.label,
          authority: entry.authority,
        };
      }
    }
    return {
      domain: host.replace(/^www\./, ''),
      label: host.replace(/^www\./, ''),
      authority: 'web',
    };
  } catch {
    return {
      domain: 'web',
      label: 'Web Legal Result',
      authority: 'web',
    };
  }
}

export interface SearxngPortalResult {
  id: string;
  title: string;
  url: string;
  content: string;
  domain: string;
  sourceLabel: string;
  authority: SourceAuthority;
  engine?: string;
  publishedDate?: string;
  rank: number;
  ikTid?: string;
}

export interface SearxngSearchResponse {
  queries: string[];
  domains: string[];
  results: SearxngPortalResult[];
}
