import { ColorResolvable } from "discord.js";

export const DAILY_PUZZLE_CHANNEL_ID = "1578771778715648160";
export const GAME_RESULTS_CHANNEL_ID = "1578769534096244940";
export const DAILY_GRID_CHANNEL_ID = "1336760265013723146";
export const PRACTICE_CHANNEL_ID = "1583404014207242320";
export const DAILY_THREAD_ROLE_ID = "1578719955044532294";
export const DAILY_KING_ROLE_ID = "1583862545230467232";
export const DAILY_PUZZLE_BUTTON_ID = "jp-wordle:daily-start";

export const DAILY_PUZZLE_EMBED_COLOR = "#538D4E";
export const PRACTICE_EMBED_COLOR = "#4A90D9";
export const RESULTS_EMBED_COLOR = "#7656A8";

export function embedColorForChannel(channelId: string): ColorResolvable {
    switch (channelId) {
        case DAILY_PUZZLE_CHANNEL_ID:
            return DAILY_PUZZLE_EMBED_COLOR;
        case PRACTICE_CHANNEL_ID:
            return PRACTICE_EMBED_COLOR;
        case GAME_RESULTS_CHANNEL_ID:
            return RESULTS_EMBED_COLOR;
        default:
            return "#520711";
    }
}

export const PRACTICE_HINT =
    "**一人ずつ別の問題** · 自分の入力だけが有効。いつでも参加OK！\n" +
    "`かいし` 開始・残り確認 ｜ ひらがな4文字で回答（12回まで）\n" +
    "`こたえ` 答えを見て終了 ｜ `ぬける` 中止 ｜ `せいせき` 毎日の成績";

export function gameKey(channel: string, player: string): string {
    return channel === PRACTICE_CHANNEL_ID ? channel + ":" + player : channel;
}
