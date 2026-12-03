// @summary Zero-dependency Okapi BM25 ranker with identifier tokenization for deferred tool search

/** Parameters for weighted multi-field Okapi BM25 ranking. */
export interface Bm25Document {
  id: string;
  name: string;
  group: string;
  description: string;
  parameterNames: string[];
}

export interface Bm25Match {
  id: string;
  score: number;
}

export interface Bm25Index {
  search(query: string, limit: number): Bm25Match[];
}

const DEFAULT_K1 = 1.5;
const DEFAULT_B = 0.75;

const FIELD_WEIGHTS = {
  name: 3.0,
  group: 2.5,
  description: 1.0,
  parameterNames: 0.8,
} as const;

const EXACT_NAME_BOOST = 20.0;
const EXACT_GROUP_BOOST = 12.0;

/**
 * Splits snake_case, kebab-case, camelCase, and punctuation-delimited identifiers
 * into normalized lowercase search tokens without dropping the joined token when useful.
 */
export function tokenizeIdentifierText(text: string): string[] {
  if (!text) return [];
  const separated = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const rawTokens = separated.toLowerCase().split(/[^a-z0-9]+/);
  return rawTokens.filter((token) => token.length > 1 || /^\d+$/.test(token));
}

function addWeightedTerms(tf: Map<string, number>, text: string, weight: number): number {
  const tokens = tokenizeIdentifierText(text);
  for (const token of tokens) {
    tf.set(token, (tf.get(token) ?? 0) + weight);
  }
  return tokens.length * weight;
}

interface IndexedDocument {
  id: string;
  normalizedName: string;
  normalizedGroup: string;
  tf: Map<string, number>;
  length: number;
}

/** Builds an in-memory weighted Okapi BM25 index over tool metadata documents. */
export function createBm25Index(documents: readonly Bm25Document[]): Bm25Index {
  if (documents.length === 0) {
    return { search: () => [] };
  }

  const df = new Map<string, number>();
  const indexed: IndexedDocument[] = [];
  let totalLength = 0;

  for (const doc of documents) {
    const tf = new Map<string, number>();
    let length = 0;
    length += addWeightedTerms(tf, doc.name, FIELD_WEIGHTS.name);
    length += addWeightedTerms(tf, doc.group, FIELD_WEIGHTS.group);
    length += addWeightedTerms(tf, doc.description, FIELD_WEIGHTS.description);
    length += addWeightedTerms(tf, doc.parameterNames.join(" "), FIELD_WEIGHTS.parameterNames);

    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }

    totalLength += length;
    indexed.push({
      id: doc.id,
      normalizedName: doc.name.toLowerCase(),
      normalizedGroup: doc.group.toLowerCase(),
      tf,
      length,
    });
  }

  const docCount = indexed.length;
  const avgLength = totalLength / docCount || 1;

  return {
    search(query: string, limit: number): Bm25Match[] {
      if (limit <= 0) return [];
      const normalizedQuery = query.trim().toLowerCase();
      if (!normalizedQuery) return [];

      const queryTerms = Array.from(new Set(tokenizeIdentifierText(normalizedQuery)));
      if (queryTerms.length === 0) return [];

      const matches: Bm25Match[] = [];
      for (const doc of indexed) {
        let score = 0;
        for (const term of queryTerms) {
          const termFreq = doc.tf.get(term);
          if (!termFreq) continue;
          const docFreq = df.get(term) ?? 0;
          const idf = Math.log(1 + (docCount - docFreq + 0.5) / (docFreq + 0.5));
          const norm = 1 - DEFAULT_B + DEFAULT_B * (doc.length / avgLength);
          score += idf * ((termFreq * (DEFAULT_K1 + 1)) / (termFreq + DEFAULT_K1 * norm));
        }

        if (doc.normalizedName === normalizedQuery) score += EXACT_NAME_BOOST;
        if (doc.normalizedGroup === normalizedQuery) score += EXACT_GROUP_BOOST;

        if (score > 0) {
          matches.push({ id: doc.id, score });
        }
      }

      matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      return matches.slice(0, limit);
    },
  };
}
