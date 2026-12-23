// Corpus data and the retrieval shared by functions/mcp (the synthesize tool)
// and functions/api/ask.
//
// The corpus is bundled into the Worker at build time by cmd/corpus-bundle
// (Go) → functions/_data/corpus.json, so there's no runtime fetch.

import corpusData from "../_data/corpus.json";

export interface Paper {
  id: string;
  title: string;
  authors?: string[];
  venue?: string;
  year: number;
  doi?: string;
  arxiv_id?: string;
  url?: string;
  abstract?: string;
  censors: string[];
  techniques: string[];
  defenses_discussed?: string[];
  defenses_evaluated_against?: string[];
  evaluation_methods?: string[];
  core?: boolean;
  notes?: string;
  visibility: string;
  references?: string[];
}

export interface Finding {
  id?: string;
  paper: string;
  kind: string;
  summary: string;
  techniques?: string[];
  defenses?: string[];
  censors?: string[];
  defense_implications?: string[];
  section?: string;
  extracted_by?: string;
  human_validated_by?: string;
}

interface Bundle {
  generated: string;
  papers: Paper[];
  findings: Finding[];
  taxonomy: Record<string, unknown>;
}

export const CORPUS = corpusData as unknown as Bundle;
export const BY_ID = new Map<string, Paper>(CORPUS.papers.map((p) => [p.id, p]));

// stopwords stripped from the AND-match haystack so natural-language
// questions ("what does the literature say about active probing")
// don't collapse to zero matches because none of the framing words
// appear in finding summaries.
const STOPWORDS: ReadonlySet<string> = new Set([
  "a", "an", "the", "and", "or", "but", "of", "in", "on", "at", "to",
  "from", "for", "with", "by", "as", "into", "onto", "upon", "out",
  "over", "under", "than", "so", "if", "then",
  "is", "are", "was", "were", "be", "been", "being", "am",
  "have", "has", "had", "having",
  "do", "does", "did", "doing", "done",
  "i", "me", "my", "we", "us", "our",
  "you", "your", "he", "him", "his", "she", "her",
  "they", "them", "their", "it", "its",
  "what", "which", "who", "whom", "whose",
  "how", "when", "where", "why",
  "this", "that", "these", "those", "there", "here",
  "any", "some", "all",
  "can", "could", "will", "would", "should", "may", "might", "must",
  "say", "says", "said", "tell", "tells", "told",
  "about", "literature", "research", "papers", "paper",
  "finding", "findings", "show", "shows", "showed",
  "know", "known", "knows", "think",
  "please", "explain", "describe", "describes",
  "summarize", "summarise", "summary",
  "give", "gives", "list", "lists",
]);

export function tokenize(s: string): string[] {
  return s
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !STOPWORDS.has(t));
}

export function anyOverlap(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!a || !b || a.length === 0 || b.length === 0) return false;
  const set = new Set(a);
  for (const x of b) if (set.has(x)) return true;
  return false;
}

export interface SynthesizeArgs {
  question: string;
  censors?: string[];
  techniques?: string[];
  defenses?: string[];
  limit?: number;
}

export type MatchedFinding = Finding & {
  paper_title: string;
  paper_authors?: string[];
  paper_year: number;
  paper_venue?: string;
  paper_url?: string;
};

export interface SynthesisBundle {
  question: string;
  findings: MatchedFinding[];
  counts: Record<string, number>;
  [key: string]: unknown;
}

export function synthesize(args: SynthesizeArgs): SynthesisBundle {
  const limit = Math.max(1, Math.min(100, args.limit ?? 30));
  const tokens = tokenize(args.question || "");
  const pool: { f: MatchedFinding; score: number }[] = [];
  const matchedPaperIDs = new Set<string>();

  for (const f of CORPUS.findings) {
    const p = BY_ID.get(f.paper);
    if (!p) continue;
    if (
      args.censors && args.censors.length > 0 &&
      !anyOverlap(args.censors, f.censors) && !anyOverlap(args.censors, p.censors)
    ) continue;
    if (
      args.techniques && args.techniques.length > 0 &&
      !anyOverlap(args.techniques, f.techniques) && !anyOverlap(args.techniques, p.techniques)
    ) continue;
    if (args.defenses && args.defenses.length > 0) {
      const paperDef = [
        ...(p.defenses_discussed || []),
        ...(p.defenses_evaluated_against || []),
      ];
      if (!anyOverlap(args.defenses, f.defenses) && !anyOverlap(args.defenses, paperDef)) continue;
    }
    // Score = number of question content-tokens hitting this finding's
    // haystack. Ranked-OR (highest score first, drop zero-score) is far
    // more forgiving than strict AND for natural-language questions —
    // "How does TLS record fragmentation evade SNI censorship" rarely
    // has all six content tokens in one finding's text but is clearly
    // satisfied by Niere et al's TLS-record-fragmentation finding (which
    // would score 4-5 on those tokens).
    let score = 0;
    if (tokens.length > 0) {
      const hay = [
        f.summary || "",
        (f.defense_implications || []).join(" "),
        f.section || "",
        p.title,
        p.abstract || "",
      ].join(" ").toLowerCase();
      for (const t of tokens) {
        if (hay.includes(t)) score++;
      }
      if (score === 0) continue;
    }
    pool.push({
      f: {
        ...f,
        paper_title: p.title,
        paper_authors: p.authors,
        paper_year: p.year,
        paper_venue: p.venue,
        paper_url: p.url,
      },
      score,
    });
    matchedPaperIDs.add(f.paper);
  }

  pool.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    if (a.f.paper_year !== b.f.paper_year) return b.f.paper_year - a.f.paper_year;
    return (a.f.id || "").localeCompare(b.f.id || "");
  });
  const truncated = pool.slice(0, limit).map((sc) => sc.f);
  const truncatedPaperIDs = new Set(truncated.map((f) => f.paper));

  const byTechnique: Record<string, string[]> = {};
  const byCensor: Record<string, string[]> = {};
  const byYear: Record<string, string[]> = {};
  for (const f of truncated) {
    const fid = f.id || f.summary.slice(0, 32);
    for (const t of f.techniques || []) (byTechnique[t] ||= []).push(fid);
    for (const c of f.censors || []) (byCensor[c] ||= []).push(fid);
    const y = String(f.paper_year);
    (byYear[y] ||= []).push(fid);
  }

  // Papers that match the question lexically but have no findings extracted
  // — surfacing them tells the caller "this paper looks relevant but its
  // specific claims haven't been extracted; you may want to read it directly."
  const orphans: Paper[] = [];
  if (tokens.length > 0) {
    const papersWithFindings = new Set(CORPUS.findings.map((f) => f.paper));
    for (const p of CORPUS.papers) {
      if (truncatedPaperIDs.has(p.id) || papersWithFindings.has(p.id)) continue;
      const hay = [p.title, p.abstract || "", p.notes || ""].join(" ").toLowerCase();
      let allHit = true;
      for (const t of tokens) {
        if (!hay.includes(t)) { allHit = false; break; }
      }
      if (!allHit) continue;
      orphans.push(p);
      if (orphans.length >= 10) break;
    }
  }

  const papersWithAnyFindings = new Set(CORPUS.findings.map((f) => f.paper)).size;

  return {
    question: args.question,
    findings: truncated,
    grouped: { by_technique: byTechnique, by_censor: byCensor, by_year: byYear },
    papers_without_findings: orphans,
    counts: {
      matched_findings: truncated.length,
      matched_papers: truncatedPaperIDs.size,
      papers_without_findings: orphans.length,
      total_findings_in_corpus: CORPUS.findings.length,
      total_papers_in_corpus: CORPUS.papers.length,
      papers_with_any_findings: papersWithAnyFindings,
    },
    synthesis_hint: {
      role: "You are answering a research question using extracted findings from a censorship-circumvention research corpus.",
      format: "Produce a structured answer with three sections: (1) What's known — claims supported by multiple findings, (2) What's contested or uncertain — where findings diverge or are limited to one paper, (3) Open questions — gaps the literature hasn't addressed. Cite every claim inline as (paper_id, §section) using the IDs in the findings array.",
      caveats: "If counts.matched_findings is low (< 3), say so explicitly — the corpus may not have strong evidence on this question yet. If papers_without_findings is non-empty, mention that those papers may contain relevant claims that haven't been extracted yet.",
    },
    coverage: {
      corpus_size_papers: CORPUS.papers.length,
      papers_with_findings: papersWithAnyFindings,
      total_findings: CORPUS.findings.length,
    },
  };
}
