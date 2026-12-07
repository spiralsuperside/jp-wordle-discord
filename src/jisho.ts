import * as https from "https";
import { URLSearchParams } from "url";

import { WordWithDetails } from "./list_manager";

interface JishoWord {
    japanese?: Array<{ word?: string; reading?: string }>;
    senses?: Array<{ english_definitions?: string[] }>;
}

interface JishoResponse {
    data?: JishoWord[];
}

export interface AnswerInfo {
    displayWord: string;
    reading: string;
    meaningJa?: string;
}

const answerCache = new Map<string, Promise<AnswerInfo>>();

/** Find a kanji form with Jisho, then show its gloss in Japanese. */
export function lookupAnswerInfo(word: WordWithDetails): Promise<AnswerInfo> {
    const cached = answerCache.get(word.word);
    if (cached) return cached;

    const lookup = loadAnswerInfo(word);
    answerCache.set(word.word, lookup);
    return lookup;
}

async function loadAnswerInfo(word: WordWithDetails): Promise<AnswerInfo> {
    const alternate = word.details?.alternateSpelling;
    const exact =
        (alternate ? await requestJisho(alternate) : undefined) ??
        (await requestJisho(word.word));
    const matchingForm = exact?.japanese?.find(
        (entry) =>
            entry.reading === word.word ||
            entry.word === alternate ||
            entry.word === word.word,
    );
    const displayWord =
        matchingForm?.word ?? alternate ?? matchingForm?.reading ?? word.word;
    const englishDefinitions = Array.from(
        new Set(
            (exact?.senses ?? []).flatMap(
                (sense) => sense.english_definitions ?? [],
            ),
        ),
    ).slice(0, 3);
    const localDefinitions = word.details?.meaning?.definitions ?? [];
    const localLanguage = word.details?.meaning?.language.toLowerCase();
    const localJapaneseMeaning =
        localLanguage === "ja" || localLanguage === "jp"
            ? localDefinitions.join("；")
            : undefined;
    const englishMeaning = englishDefinitions.length
        ? englishDefinitions.join("; ")
        : localDefinitions.join("; ");
    const meaningJa =
        localJapaneseMeaning ??
        (englishMeaning ? await translateToJapanese(englishMeaning) : undefined);

    return { displayWord, reading: word.word, meaningJa };
}

function requestJisho(query: string): Promise<JishoWord | undefined> {
    return new Promise((resolve) => {
        const request = https.get(
            {
                hostname: "jisho.org",
                path: `/api/v1/search/words?keyword=${encodeURIComponent(query)}`,
                headers: { "User-Agent": "jp-wordle-discord" },
            },
            (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk: string) => (body += chunk));
                response.on("end", () => {
                    try {
                        if (response.statusCode !== 200) return resolve(undefined);
                        const results = (JSON.parse(body) as JishoResponse).data ?? [];
                        resolve(
                            results.find((result) =>
                                result.japanese?.some(
                                    (entry) =>
                                        entry.word === query ||
                                        entry.reading === query,
                                ),
                            ),
                        );
                    } catch (_error) {
                        resolve(undefined);
                    }
                });
            },
        );
        request.setTimeout(4000, () => request.destroy());
        request.on("error", () => resolve(undefined));
    });
}

function translateToJapanese(text: string): Promise<string | undefined> {
    return new Promise((resolve) => {
        const query = new URLSearchParams({
            client: "gtx",
            sl: "en",
            tl: "ja",
            dt: "t",
            q: text,
        });
        const request = https.get(
            `https://translate.googleapis.com/translate_a/single?${query}`,
            { headers: { "User-Agent": "jp-wordle-discord" } },
            (response) => {
                let body = "";
                response.setEncoding("utf8");
                response.on("data", (chunk: string) => (body += chunk));
                response.on("end", () => {
                    try {
                        if (response.statusCode !== 200) return resolve(undefined);
                        const data = JSON.parse(body) as unknown[][];
                        const segments = data[0] as Array<unknown[]> | undefined;
                        const translated = segments
                            ?.map((segment) => segment[0])
                            .filter((part): part is string => typeof part === "string")
                            .join("");
                        resolve(translated || undefined);
                    } catch (_error) {
                        resolve(undefined);
                    }
                });
            },
        );
        request.setTimeout(4000, () => request.destroy());
        request.on("error", () => resolve(undefined));
    });
}
