import { Message, ThreadChannel } from "discord.js";
import { Mode, SavedGame } from "./game";
import { ListIdentifier, ListManager } from "./list_manager";
import { evaluateGuess, normalizeKana } from "./kotobade_engine";
import { Result } from "./interfaces";

// Read backwards only as far as today's bot-authored round marker.
// The same private thread may contain many previous days' answers.
export async function dailyMessages(thread: ThreadChannel, date: string, bot: string) {
    const messages: Message[] = [];
    let before: string | undefined;
    const start = Date.parse(date + "T00:00:00+09:00");
    for (;;) {
        const page = await thread.messages.fetch({ limit: 100, before }, { cache: false });
        const ordered = [...page.values()].sort((a, b) => Number(BigInt(b.id) - BigInt(a.id)));
        for (const message of ordered) {
            if (message.createdTimestamp < start) return [];
            messages.push(message);
            if (message.author.id === bot && message.content === `──────── ${date} 今日の問題 ────────`) {
                return messages.reverse();
            }
            before = message.id;
        }
        if (page.size < 100) return [];
    }
}

export function reconstructDaily(
    history: Message[], date: string, bot: string, owner: string, lists: ListManager,
): SavedGame | undefined {
    const word = lists.wordForSeed(new ListIdentifier("jp", "Kotobade"), 4, date);
    if (!word || !history.length) return;
    const inputs: Message[] = [];
    const rows: SavedGame["rows"] = [];
    let lastMessageId = history[0].id;
    for (const message of history.slice(1)) {
        if (message.author.id === owner) {
            if (/^(こたえ|!reveal|ぬける|!leave)$/.test(message.content)) break;
            if (/^\S+$/.test(message.content) && normalizeKana(message.content).length === 4) {
                inputs.push(message);
            }
        }
        if (message.author.id !== bot) continue;
        const embed = message.embeds[0];
        if (!embed) continue;
        if (/正解しました！|推測回数を使い切りました|ゲームを終了しました/.test(embed.description ?? "")) return;
        const footer = /^(\d+) 回残っています/.exec(embed.footer?.text ?? "");
        const invalid = embed.title === "未登録のことば";
        if (!invalid && (!footer || Number(footer[1]) === 12)) continue;
        const input = inputs.shift();
        if (!input) throw new Error("Missing original guess");
        lastMessageId = input.id;
        if (invalid) continue;
        const guess = normalizeKana(input.content.toLowerCase());
        const result = evaluateGuess(word.word, guess);
        if (result.every(c => c.result === Result.Correct) ||
            Number(footer![1]) !== 11 - rows.length) throw new Error("Daily history mismatch");
        rows.push(result);
    }
    if (rows.length >= 12) return;
    return {
        channelId: history[0].channelId, dailyDate: date, owner, players: [owner],
        originalOwner: true, mode: Mode.Free, playerIndex: 0, word,
        participants: [owner], counts: rows.length ? [[owner, rows.length]] : [],
        rows, attempts: rows.length, idleUntil: 0, lastMessageId,
    };
}
