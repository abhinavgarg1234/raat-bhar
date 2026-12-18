import type { LandmarkCandidate, Section, VoiceInterpretation } from "../../shared/contract";
import type { ShelterRecord } from "./core";

/**
 * Deterministic Hindi / romanised-Hindi extraction. No ML and no auto-hold:
 * the seeker always confirms the interpretation before beds are held.
 */

export function normalizeText(input: string): string {
  return input
    .normalize("NFC")
    .toLowerCase()
    .replace(/[।.,!?;:'"()\[\]{}|/\\_-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const SECTION_KEYWORDS: Array<{ section: Section; keywords: string[] }> = [
  {
    section: "wheelchair",
    keywords: [
      "व्हीलचेयर", "व्हील चेयर", "विकलांग", "दिव्यांग", "wheelchair", "wheel chair",
      "viklang", "divyang", "chal nahi sakta", "chal nahi sakti",
    ],
  },
  {
    section: "family",
    keywords: [
      "परिवार", "बच्चे", "बच्चों", "बच्चा", "बेटा", "बेटी", "पत्नी", "पति",
      "family", "parivaar", "parivar", "bachche", "bachon", "bachchon", "bachcho", "bachcha", "bachha",
      "children", "kids", "wife", "husband",
    ],
  },
  {
    section: "women",
    keywords: [
      "महिला", "महिलाओं", "औरत", "औरतों", "लड़की", "महिला वर्ग",
      "women", "woman", "mahila", "aurat", "ladki", "female", "ladies",
    ],
  },
  {
    section: "general",
    keywords: ["सामान्य", "पुरुष", "आदमी", "general", "purush", "aadmi", "men", "male"],
  },
];

const NUMBER_WORDS: Record<string, number> = {
  "एक": 1, "दो": 2, "तीन": 3, "चार": 4, "पाँच": 5, "पांच": 5,
  "छह": 6, "छः": 6, "सात": 7, "आठ": 8, "नौ": 9, "दस": 10,
  "१": 1, "२": 2, "३": 3, "४": 4, "५": 5, "६": 6, "७": 7, "८": 8, "९": 9, "१०": 10,
  ek: 1, do: 2, teen: 3, tin: 3, char: 4, chaar: 4, paanch: 5, panch: 5,
  chhe: 6, chhah: 6, saat: 7, aath: 8, nau: 9, das: 10,
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
};

const CHILD_WORDS = ["बच्चे", "बच्चों", "बच्चा", "bachche", "bachon", "bachchon", "bachcho", "bachcha", "children", "kids"];
const BED_WORDS = ["बिस्तर", "बेड", "जगह", "bed", "beds", "bistar", "jagah", "logo", "logon", "लोग", "लोगों", "आदमी", "persons", "people"];

function containsPhrase(normalized: string, phrase: string): boolean {
  const needle = normalizeText(phrase);
  if (!needle) return false;
  return ` ${normalized} `.includes(` ${needle} `) || normalized.includes(needle);
}

export function detectSection(normalized: string): { section: Section; matched: boolean } {
  for (const entry of SECTION_KEYWORDS) {
    if (entry.keywords.some((keyword) => containsPhrase(normalized, keyword))) {
      return { section: entry.section, matched: true };
    }
  }
  return { section: "general", matched: false };
}

export function detectBeds(normalized: string, section: Section): { beds: number; matched: boolean } {
  const tokens = normalized.split(" ").filter(Boolean);
  const candidates: Array<{ value: number; score: number }> = [];
  tokens.forEach((token, index) => {
    // Landmark numbers ("Rohini Sector 7", "platform 3") are not bed counts.
    const previous = tokens[index - 1];
    if (previous && ["sector", "सेक्टर", "platform", "प्लेटफॉर्म", "gate", "गेट", "no", "number"].includes(previous)) return;
    let value: number | undefined;
    if (/^\d{1,2}$/.test(token)) value = Number.parseInt(token, 10);
    else value = NUMBER_WORDS[token];
    if (value === undefined || value < 1 || value > 20) return;
    const window = tokens.slice(Math.max(0, index - 3), index + 4).join(" ");
    let score = 1;
    if (BED_WORDS.some((word) => containsPhrase(window, word))) score += 3;
    if (CHILD_WORDS.some((word) => containsPhrase(window, word))) score += 2;
    candidates.push({ value, score });
  });
  if (candidates.length > 0) {
    candidates.sort((a, b) => b.score - a.score || b.value - a.value);
    const best = candidates[0];
    if (best) {
      // "मैं और दो बच्चे" / "main aur do bachche" means speaker + two children = 3 beds.
      const mentionsChildren = CHILD_WORDS.some((word) => containsPhrase(normalized, word));
      const mentionsSelf = containsPhrase(normalized, "मैं") || containsPhrase(normalized, "main") || containsPhrase(normalized, "hum");
      if (mentionsChildren && mentionsSelf && best.value < 10) {
        return { beds: Math.min(20, best.value + 1), matched: true };
      }
      return { beds: best.value, matched: true };
    }
  }
  const mentionsChildren = CHILD_WORDS.some((word) => containsPhrase(normalized, word));
  if (mentionsChildren || section === "family") return { beds: 3, matched: false };
  return { beds: 1, matched: false };
}

interface AliasMatch {
  record: ShelterRecord;
  alias: string;
  score: number;
}

export function matchLandmarks(transcript: string, shelters: ShelterRecord[]): LandmarkCandidate[] {
  const normalized = normalizeText(transcript);
  const bestByShelter = new Map<string, AliasMatch>();
  for (const record of shelters) {
    const aliases = [...(record.aliases ?? []), record.name, record.nameHi, record.area];
    for (const alias of aliases) {
      const normalizedAlias = normalizeText(alias);
      if (normalizedAlias.length < 3) continue;
      if (!containsPhrase(normalized, normalizedAlias)) continue;
      // Longer, more specific aliases beat generic ones such as a station name
      // shared by several shelters.
      const score = normalizedAlias.length + normalizedAlias.split(" ").length * 4;
      const existing = bestByShelter.get(record.shelterId);
      if (!existing || score > existing.score) {
        bestByShelter.set(record.shelterId, { record, alias, score });
      }
    }
  }
  const matches = [...bestByShelter.values()].sort(
    (a, b) => b.score - a.score || a.record.shelterId.localeCompare(b.record.shelterId),
  );
  const topScore = matches[0]?.score ?? 0;
  // Generic station aliases are shared by several shelters; rank from the
  // station itself, not from whichever shelter happened to match first.
  const stationAliases = new Set(["नई दिल्ली स्टेशन", "new delhi station", "ndls"]);
  return matches.slice(0, 3).map((match) => {
    const atStation = stationAliases.has(normalizeText(match.alias));
    return {
    shelterId: match.record.shelterId,
    name: match.record.name,
    nameHi: match.record.nameHi,
    area: match.record.area,
    lat: atStation ? 28.6429 : match.record.lat,
    lng: atStation ? 77.2197 : match.record.lng,
    matchedAlias: match.alias,
    confidence: topScore > 0 ? Math.round((match.score / topScore) * 100) / 100 : 0,
    };
  });
}

export function interpretTranscript(transcript: string, shelters: ShelterRecord[]): VoiceInterpretation {
  const normalized = normalizeText(transcript);
  const candidateLandmarks = matchLandmarks(transcript, shelters);
  const landmark = candidateLandmarks[0] ?? null;
  const { section, matched: sectionMatched } = detectSection(normalized);
  const { beds, matched: bedsMatched } = detectBeds(normalized, section);
  let confidence = 0.2;
  if (landmark) confidence += 0.45 * landmark.confidence;
  if (sectionMatched) confidence += 0.2;
  if (bedsMatched) confidence += 0.15;
  return {
    transcript,
    landmark,
    candidateLandmarks,
    section,
    beds,
    confidence: Math.min(1, Math.round(confidence * 100) / 100),
    needsConfirmation: true,
  };
}
