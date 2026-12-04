import { newStemmer } from "snowball-stemmers";

export interface Bm25Document {
  id: string;
  name: string;
  group: string;
  description: string;
  parameterNames: string[];
  nestedParameterNames?: readonly string[];
  groupDescription?: string;
}

export interface Bm25Match {
  id: string;
  score: number;
}

export interface Bm25Index {
  search(query: string, limit: number): Bm25Match[];
}

const NAME_WEIGHT = 3;
const K1 = 1.2;
const B = 0.75;
const stemmer = newStemmer("english");
const stopWords = new Set(
  [
    "i me my myself we our ours ourselves you you're you've you'll you'd your yours yourself yourselves he him his",
    "himself she she's her hers herself it it's its itself they them their theirs themselves what which who whom",
    "this that that'll these those am is are was were be been being have has had having do does did doing a an the",
    "and but if or because as until while of at by for with about against between into through during before after",
    "above below to from up down in out on off over under again further then once here there when where why how all",
    "any both each few more most other some such no nor not only own same so than too very s t can will just don",
    "don't should should've now d ll m o re ve y ain aren aren't couldn couldn't didn didn't doesn doesn't hadn",
    "hadn't hasn hasn't haven haven't isn isn't ma mightn mightn't mustn mustn't needn needn't shan shan't shouldn",
    "shouldn't wasn wasn't weren weren't won won't wouldn wouldn't",
  ]
    .join(" ")
    .split(" "),
);

export function tokenizeIdentifierText(text: string): string[] {
  const separated = text.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  return separated
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function searchTokens(text: string): string[] {
  const normalized = text
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  const words = normalized.match(/[\p{L}\p{N}_]+(?:['’][\p{L}\p{N}_]+)*/gu) ?? [];
  return words.filter((word) => !stopWords.has(word)).map((word) => stemmer.stem(word));
}

export function createBm25Index(documents: readonly Bm25Document[]): Bm25Index {
  const documentFrequency = new Map<string, number>();
  let totalLength = 0;
  const indexed = documents.map((doc) => {
    const nameTokens = searchTokens([doc.name, ...tokenizeIdentifierText(doc.name)].join(" "));
    const text = [
      doc.description,
      doc.group,
      doc.groupDescription,
      ...doc.parameterNames,
      ...(doc.nestedParameterNames ?? []),
    ].join(" ");
    const tokens = searchTokens(text);
    const frequency = new Map<string, number>();
    for (const token of tokens) frequency.set(token, (frequency.get(token) ?? 0) + 1);
    for (const token of nameTokens) frequency.set(token, (frequency.get(token) ?? 0) + NAME_WEIGHT);
    for (const token of frequency.keys()) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
    const length = tokens.length + NAME_WEIGHT * nameTokens.length;
    totalLength += length;
    return { id: doc.id, name: doc.name.toLowerCase(), frequency, length };
  });
  const averageLength = totalLength / indexed.length || 1;

  return {
    search(query, limit) {
      if (limit <= 0) return [];
      const normalizedQuery = query.trim().toLowerCase();
      if (!normalizedQuery) return [];
      const terms = searchTokens(query);
      let exactName: Bm25Match | undefined;
      const matches: Bm25Match[] = [];
      for (const doc of indexed) {
        const lengthNorm = K1 * (1 - B + (B * doc.length) / averageLength);
        let score = 0;
        for (const term of terms) {
          const frequency = doc.frequency.get(term);
          if (!frequency) continue;
          const df = documentFrequency.get(term)!;
          const idf = Math.log1p((indexed.length - df + 0.5) / (df + 0.5));
          score += (idf * frequency * (K1 + 1)) / (frequency + lengthNorm);
        }
        if (doc.name === normalizedQuery) exactName = { id: doc.id, score };
        else if (score > 0) matches.push({ id: doc.id, score });
      }
      matches.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
      if (exactName) matches.unshift(exactName);
      return matches.slice(0, limit);
    },
  };
}
