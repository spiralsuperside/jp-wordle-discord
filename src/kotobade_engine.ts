import { CharResult, Result } from "./interfaces";

// Phonetic groupings follow Kotobade Asobou's Japanese hint rules.
const closeGroups = [
    "あぁ", "いぃ", "うゔぅ", "えぇ", "おぉ", "やゃ", "ゆゅ", "よょ",
    "かが", "きぎ", "くぐ", "けげ", "こご", "さざ", "しじ", "すず",
    "せぜ", "そぞ", "ただ", "ちぢ", "つづっ", "てで", "とど",
    "はばぱ", "ひびぴ", "ふぶぷ", "へべぺ", "ほぼぽ",
];

const consonantGroups = [
    "あいうえおぁぃぅぇぉ", "かきくけこがぎぐげご", "さしすせそざじずぜぞ",
    "たちつてとだぢづでどっ", "なにぬねの", "はひふへほばびぶべぼぱぴぷぺぽ",
    "まみむめも", "やゆよゃゅょ", "らりるれろ", "わを",
];

const vowelGroups = [
    "ぁあかさたなはまやらわがざだばぱゃ", "ぃいきしちにひみりぎじぢびぴ",
    "ぅうくすつぬふむゆるゔぐずづっぶぷゅ", "ぇえけせてねへめれげぜでべぺ",
    "ぉおこそとのほもよろをごぞどぼぽょ",
];

export function normalizeKana(value: string): string {
    return Array.from(value.normalize("NFC"), (kana) => {
        const code = kana.codePointAt(0) as number;
        return code >= 0x30a1 && code <= 0x30f6
            ? String.fromCodePoint(code - 0x60)
            : kana;
    }).join("");
}

function sharesGroup(groups: string[], left: string, right: string): boolean {
    return groups.some((group) => group.includes(left) && group.includes(right));
}

/** Score four-kana guesses with duplicate-aware Wordle matching and Japanese phonetic hints. */
export function evaluateGuess(solution: string, guess: string): CharResult[] {
    const solutionChars = Array.from(normalizeKana(solution));
    const guessChars = Array.from(normalizeKana(guess));
    const statuses = new Array<Result>(guessChars.length);
    const consumed = solutionChars.map(() => false);

    // Exact matches always take priority.
    guessChars.forEach((kana, index) => {
        if (kana === solutionChars[index]) {
            statuses[index] = Result.Correct;
            consumed[index] = true;
        }
    });

    // The source game's close/dakuten hint is checked before displaced matches.
    guessChars.forEach((kana, index) => {
        if (statuses[index] !== undefined) return;
        if (sharesGroup(closeGroups, kana, solutionChars[index])) {
            statuses[index] = Result.Close;
        }
    });

    // A matching kana elsewhere is present, with duplicate occurrences counted once.
    guessChars.forEach((kana, index) => {
        if (statuses[index] !== undefined) return;
        const matchIndex = solutionChars.findIndex(
            (solutionKana, i) => solutionKana === kana && !consumed[i],
        );
        if (matchIndex >= 0) {
            statuses[index] = Result.Moved;
            consumed[matchIndex] = true;
        }
    });

    // Weaker phonetic hints: same consonant row, then same vowel row.
    guessChars.forEach((kana, index) => {
        if (statuses[index] !== undefined) return;
        if (sharesGroup(consonantGroups, kana, solutionChars[index])) {
            statuses[index] = Result.Consonant;
        } else if (sharesGroup(vowelGroups, kana, solutionChars[index])) {
            statuses[index] = Result.Vowel;
        } else {
            statuses[index] = Result.Wrong;
        }
    });

    return statuses.map((result, index) => ({
        character: Array.from(guess)[index] ?? guessChars[index],
        result,
    }));
}
