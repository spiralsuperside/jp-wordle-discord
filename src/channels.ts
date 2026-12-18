import { ColorResolvable } from "discord.js";

export const DAILY_PUZZLE_CHANNEL_ID = "1578771778715648160";
export const GAME_RESULTS_CHANNEL_ID = "1578769534096244940";
export const DAILY_GRID_CHANNEL_ID = "1336760265013723146";
export const PRACTICE_CHANNEL_ID = "1578773030585507941";
export const DAILY_COMPLETED_ROLE_ID = "1578719955044532294";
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

export const PRACTICE_HINT = "自分の練習を始めるには `かいし` と送信。自分の入力だけが自分のゲームに反映されます。";

export function gameKey(channel: string, player: string): string {
    return channel === PRACTICE_CHANNEL_ID ? channel + ":" + player : channel;
}
