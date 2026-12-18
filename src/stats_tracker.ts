import { codeBlock } from "@discordjs/builders";
import {
    Message,
    MessageActionRow,
    MessageButton,
    MessageAttachment,
    MessageEmbed,
    Permissions,
    Snowflake,
    TextBasedChannel,
    TextChannel,
} from "discord.js";
import * as fs from "fs";
import * as path from "path";
import { Logger } from "tslog";

import { configuration } from "./configuration";
import {
    japanDateKey,
    millisecondsUntilJapanMidnight,
    previousDateKey,
} from "./daily_clock";
import {
    DAILY_COMPLETED_ROLE_ID,
    DAILY_GRID_CHANNEL_ID,
    PRACTICE_CHANNEL_ID,
    PRACTICE_HINT,
    DAILY_PUZZLE_CHANNEL_ID,
    GAME_RESULTS_CHANNEL_ID,
} from "./channels";
import { CharResult, Result } from "./interfaces";
import { WordWithDetails } from "./list_manager";
import { Renderer } from "./interfaces";
import { createTitleLogo } from "./renderer";
import { embedColorForChannel } from "./channels";
import { lookupAnswerInfo } from "./jisho";
import { PlayerGameRecord, PlayerHistory } from "./player_history";
import { DailyKings } from "./daily_kings";

export type GameResult =
    | "revealed"
    | "left"
    | number
    | "timeout"
    | "guessesExhausted";

interface DailyDistribution {
    startedUserIds: Snowflake[];
    completedUserIds: Snowflake[];
    solvedByGuess: number[];
    reported: boolean;
}

const resultEmoji = new Map<Result, string>([
    [Result.Correct, "🟩"],
    [Result.Moved, "🟨"],
    [Result.Close, "🟪"],
    [Result.Consonant, "🟧"],
    [Result.Vowel, "🟦"],
    [Result.Wrong, "⬛"],
]);

export class StatsTracker {
    private channel?: TextBasedChannel;
    private readonly logger: Logger;
    readonly playerHistory: PlayerHistory;
    private readonly kings: DailyKings;
    private readonly logo: MessageAttachment;
    private readonly dailyStatsPath: string;
    private readonly pendingRoleRevokePath: string;
    private dailyStats: Record<string, DailyDistribution> = {};
    private dailyTimer?: ReturnType<typeof setInterval>;
    private dailyAccessResetTimer?: ReturnType<typeof setTimeout>;
    private dailyAccessDate?: string;
    private botUserId?: Snowflake;

    constructor(logger: Logger, renderer: Renderer, channel?: TextBasedChannel) {
        this.logger = logger;
        this.channel = channel;
        this.playerHistory = new PlayerHistory(logger);
        this.kings = new DailyKings(this.playerHistory, logger);
        this.logo = createTitleLogo(renderer);
        this.dailyStatsPath = path.join(
            configuration.backup?.folder ?? "./backup",
            "daily-distribution.json",
        );
        this.pendingRoleRevokePath = path.join(
            configuration.backup?.folder ?? "./backup",
            "daily-role-revoke.json",
        );
        this.resetPlayers = this.playerHistory.resetSansuru(path.dirname(this.dailyStatsPath));
        this.restoreDailyStats();
    }

    private readonly resetPlayers: string[];

    startDailyReporting(): void {
        if (undefined === this.channel || undefined !== this.dailyTimer) return;
        void this.publishDueDailySummaries();
        this.dailyTimer = setInterval(
            () => void this.publishDueDailySummaries(),
            60_000,
        );
        this.scheduleDailyAccessReset();
    }

    async setChannel(channel: TextBasedChannel, botUserId: Snowflake): Promise<void> {
        this.channel = channel;
        this.botUserId = botUserId;
        if (this.resetPlayers.length && channel.id === GAME_RESULTS_CHANNEL_ID) {
            await this.removeSansuruPosts(channel, botUserId);
        }
        if (channel.id === GAME_RESULTS_CHANNEL_ID) {
            await this.updateDailyResultsAccess(japanDateKey(), true);
        }
        this.startDailyReporting();
    }

    private async removeSansuruPosts(results: TextBasedChannel, bot: string) {
        const start = Date.parse("2026-12-19T00:00:00+09:00");
        const end = Math.min(Date.now(), start + 86400000);
        for (const id of [GAME_RESULTS_CHANNEL_ID, DAILY_GRID_CHANNEL_ID]) {
            try {
                const channel = id === results.id ? results : await results.client.channels.fetch(id);
                if (!channel?.isText()) continue;
                let before: string | undefined;
                for (;;) {
                    const page = await channel.messages.fetch({ limit: 100, before }, { cache: false });
                    for (const message of page.values()) {
                        if (message.author.id !== bot || message.createdTimestamp < start ||
                            message.createdTimestamp >= end) continue;
                        const description = message.embeds[0]?.description ?? "";
                        const matches = id === GAME_RESULTS_CHANNEL_ID
                            ? description.startsWith("ことば 2026-12-19 ") &&
                              /^答え: (参する|さんする|.*（さんする）)$/m.test(description)
                            : this.resetPlayers.some(player => message.content.startsWith(
                                  `<#${DAILY_PUZZLE_CHANNEL_ID}> 結果発表 <@${player}> `,
                              ));
                        if (matches) await message.delete().catch(e => this.logger.warn("Old result deletion failed", e));
                    }
                    const last = page.last();
                    if (!last || last.createdTimestamp < start || page.size < 100) break;
                    before = last.id;
                }
            } catch (error) {
                this.logger.warn("Could not clean up December 19 result posts", error);
            }
        }
    }

    stopDailyReporting(): void {
        if (undefined !== this.dailyTimer) {
            clearInterval(this.dailyTimer);
            this.dailyTimer = undefined;
        }
        if (undefined !== this.dailyAccessResetTimer) {
            clearTimeout(this.dailyAccessResetTimer);
            this.dailyAccessResetTimer = undefined;
        }
    }

    close(): void {
        this.stopDailyReporting();
        this.playerHistory.close();
    }

    unfinishedDailyPlayers(date: string): Set<Snowflake> {
        const day = this.getDailyDistribution(date);
        return new Set(day.startedUserIds.filter(id => !day.completedUserIds.includes(id)));
    }

    registerDailyStart(date: string, user: Snowflake): boolean {
        const day = this.getDailyDistribution(date);
        if (day.startedUserIds.includes(user)) return false;
        day.startedUserIds.push(user);
        this.storeDailyStats();
        return true;
    }

    cancelDailyStart(date: string, user: Snowflake): void {
        const day = this.dailyStats[date];
        if (undefined === day) return;
        day.startedUserIds = day.startedUserIds.filter((id) => id !== user);
        this.storeDailyStats();
    }

    gameEnded(
        result: GameResult,
        contributors: Snowflake[],
        winner?: Snowflake,
        dailyDate?: string,
        guessRows: CharResult[][] = [],
        answer?: WordWithDetails,
        participantIds: Snowflake[] = [],
        playerGuessCounts: Map<Snowflake, number> = new Map(),
        totalGuesses = 0,
        channelId?: Snowflake,
    ): void {
        if (answer) {
            try {
                this.playerHistory.recordGame(
                    participantIds,
                    winner,
                    undefined === dailyDate ? "practice" : "daily",
                    typeof result === "number"
                        ? "正解"
                        : {
                              revealed: "答えを表示",
                              left: "参加者なし",
                              timeout: "タイムアウト",
                              guessesExhausted: "推測回数終了",
                          }[result],
                    playerGuessCounts,
                    totalGuesses,
                    channelId,
                    dailyDate,
                );
            } catch (error) {
                this.logger.warn("Could not save player game history", error);
            }
        }

        if (undefined !== dailyDate) {
            const day = this.getDailyDistribution(dailyDate);
            participantIds.forEach((playerId) => {
                if (!day.completedUserIds.includes(playerId)) {
                    day.completedUserIds.push(playerId);
                }
            });
            if (
                typeof result === "number" &&
                result >= 1 &&
                result <= 12
            ) {
                day.solvedByGuess[result - 1]++;
            }
            this.storeDailyStats();
            if (dailyDate < japanDateKey() && day.reported) {
                void this.publishDailySummary(dailyDate, true);
            }
        }

        // Practice results remain available in personal history, but are not
        // published to the shared daily-results channel.
        if (undefined === dailyDate || undefined === this.channel) return;

        const resultsChannel = this.channel as TextChannel;
        const resultPlayerId = winner ?? participantIds[0] ?? contributors[0];
        const playerFooter = resultPlayerId
            ? (async () => {
                  const member = await resultsChannel.guild.members
                      .fetch(resultPlayerId)
                      .catch(() => null);
                  if (member) {
                      return {
                          text: member.displayName,
                          iconURL: member.displayAvatarURL({ size: 64 }),
                      };
                  }
                  const user = await resultsChannel.client.users
                      .fetch(resultPlayerId)
                      .catch(() => null);
                  return user
                      ? {
                            text: user.username,
                            iconURL: user.displayAvatarURL({ size: 64 }),
                        }
                      : { text: "プレイヤー" };
              })()
            : Promise.resolve(undefined);
        const score = typeof result === "number" ? `${result}/12` : "X/12";
        if (
            resultPlayerId &&
            guessRows.length &&
            (typeof result === "number" || result === "guessesExhausted")
        ) {
            const grid = guessRows
                .map((row) =>
                    row.map((cell) => resultEmoji.get(cell.result) ?? "⬛").join(""),
                )
                .join("\n");
            void Promise.all([
                resultsChannel.client.channels.fetch(DAILY_GRID_CHANNEL_ID),
                playerFooter,
            ])
                .then(async ([channel, player]) => {
                    if (!channel?.isText() || !player) {
                        throw new Error("Daily grid channel or player unavailable");
                    }
                    const embed = new MessageEmbed()
                        .setColor(embedColorForChannel(GAME_RESULTS_CHANNEL_ID))
                        .setAuthor({ name: player.text, iconURL: player.iconURL })
                        .setDescription(grid);
                    await channel.send({
                        content: `<#${DAILY_PUZZLE_CHANNEL_ID}> 結果発表 <@${resultPlayerId}> ${score}`,
                        allowedMentions: { users: [resultPlayerId] },
                        embeds: [embed],
                    });
                })
                .catch((error) => this.logger.warn("Could not post daily grid", error));
        }
        const dailyAccessPromise =
            dailyDate === japanDateKey()
                ? this.syncDailyResultsRole(
                      dailyDate,
                      this.dailyStats[dailyDate]?.completedUserIds ?? [],
                  )
                : Promise.resolve();
        const shareText = `ことば ${dailyDate} ${score}\n${guessRows
            .map((row, index) => {
                const guess = row.map((cell) => cell.character).join("");
                const grid = row
                    .map((cell) => resultEmoji.get(cell.result) ?? "⬛")
                    .join("");
                return `${index + 1}. ${guess} ${grid}`;
            })
            .join("\n")}\n`;

        const answerDetails = answer
            ? lookupAnswerInfo(answer).then((answerInfo) => {
                  const shownAnswer =
                      answerInfo.displayWord === answerInfo.reading
                          ? answerInfo.reading
                          : `${answerInfo.displayWord}（${answerInfo.reading}）`;
                  return `答え: ${shownAnswer}`;
              })
            : Promise.resolve("");
        void Promise.all([answerDetails, playerFooter])
            .then(async ([details, footer]) => {
                await dailyAccessPromise;
                const embed = new MessageEmbed()
                    .setColor(embedColorForChannel(GAME_RESULTS_CHANNEL_ID))
                    .setTitle(
                        undefined === dailyDate
                            ? "今日のことば・練習結果"
                            : "今日のことば・結果",
                    )
                    .setDescription(
                        [shareText.trim(), details.trim(), "ゲーム終了"]
                            .filter(Boolean)
                            .join("\n\n"),
                    )
                    .setThumbnail("attachment://logo.jpg");
                if (footer) embed.setFooter(footer);
                return resultsChannel.send({
                    embeds: [embed],
                    files: [this.logo],
                });
            })
            .catch((e) => {
                this.logger.warn("Could not send to stats channel", e);
            });
    }

    async manageDailyResult(message: Message): Promise<void> {
        const match = /^!(removegame|restoregame)\s+(?:<@!?(\d{17,20})>|(\d{17,20}))(?:\s+(\d{4}-\d{2}-\d{2}))?$/i
            .exec(message.content.trim());
        if (!match) {
            await message.channel.send("使い方：`!removegame @ユーザー [YYYY-MM-DD]` ／ `!restoregame @ユーザー [YYYY-MM-DD]`（日本時間）");
            return;
        }
        const player = match[2] ?? match[3];
        const restore = match[1].toLowerCase() === "restoregame";
        const games = this.playerHistory.dailyCandidates(player, match[4] ?? null, restore);
        if (!games.length) {
            await message.channel.send("対象の記録がありません。");
            return;
        }
        const action = restore ? "成績に戻す" : "成績から除外";
        const preview = [
            `<@${player}> · ${restore ? "成績に戻す" : "成績から除外する"}記録を選んでください（日本時間・60秒以内）`,
            ...games.map((g, i) => `${i + 1}. ${g.jst} · ${g.end_reason} · ${g.guesses}回`),
        ].join("\n");
        const row = new MessageActionRow().addComponents(
            games.map((_, i) => new MessageButton()
                .setCustomId(`stats-${i}`)
                .setLabel(`${i + 1} · ${action}`)
                .setStyle(restore ? "SUCCESS" : "DANGER")),
        );
        const allowedMentions = { parse: [] };
        const prompt = await message.channel.send({ content: preview, components: [row], allowedMentions });
        const click = await prompt.awaitMessageComponent({
            componentType: "BUTTON",
            time: 60_000,
            filter: (button) => button.user.id === message.author.id &&
                button.memberPermissions?.has("ADMINISTRATOR") === true &&
                row.components.some((component) => component.customId === button.customId),
        }).catch(() => null);
        if (!click) {
            await prompt.edit({ content: "時間切れです。成績は変更されていません。", components: [] });
            return;
        }
        await click.deferUpdate();
        const game = games[Number(click.customId.slice(6))];
        const changed = this.playerHistory.setDailyExcluded(player, game.game_id, !restore);
        this.logger.info("Daily stats adjustment", message.author.id, player, game.game_id, action, changed);
        await prompt.edit({
            content: changed
                ? `<@${player}> · ${game.jst} JST · ${game.end_reason} · ${game.guesses}回 · ${restore ? "復元しました" : "成績から除外しました"}`
                : "対象の記録はすでに変更されています。",
            components: [], allowedMentions,
        });
    }

    async sendPlayerSummary(
        channel: TextBasedChannel,
        playerId: Snowflake,
    ): Promise<boolean> {
        const hint = channel.id === PRACTICE_CHANNEL_ID ? PRACTICE_HINT : "";
        try {
            const records = this.playerHistory
                .getPlayerRecords(playerId)
                .filter((record) => record.game_type === "daily");
            if (records.length === 0) {
                await channel.send("今日の問題の記録はまだありません。練習は成績に含まれません。" + (hint ? "\n" + hint : ""));
                return true;
            }

            const wins = records.filter((record) => record.outcome === "win");
            const sharedSolves = records.filter(
                (record) => record.outcome === "shared_solve",
            ).length;
            const winPercent = Math.round((wins.length / records.length) * 100);
            const averageGuesses = wins.length
                ? (
                      wins.reduce((sum, record) => sum + record.guesses, 0) /
                      wins.length
                  ).toFixed(1)
                : "—";
            const streaks = this.calculateWinStreaks(records);
            const ranges = [
                { name: "1〜3回", start: 1, end: 3 },
                { name: "4〜6回", start: 4, end: 6 },
                { name: "7〜9回", start: 7, end: 9 },
                { name: "10〜12回", start: 10, end: 12 },
            ];
            const guessDistribution = ranges
                .map((range) => {
                    const count = wins.filter(
                        (record) => record.guesses >= range.start && record.guesses <= range.end,
                    ).length;
                    return `${range.name}: ${count}`;
                })
                .join(" · ");
            const recent = records
                .slice(-5)
                .reverse()
                .map((record) => {
                    const date = new Intl.DateTimeFormat("ja-JP", {
                        timeZone: "Asia/Tokyo",
                        month: "2-digit",
                        day: "2-digit",
                    }).format(new Date(record.played_at));
                    const status =
                        record.outcome === "win"
                            ? `正解 ${record.guesses}回`
                            : record.outcome === "shared_solve"
                              ? `チーム正解に参加（${record.guesses}回）`
                              : `未正解（${record.guesses}回）`;
                    return `${date} · ${status}`;
                })
                .join("\n");
            const guild = (channel as TextBasedChannel & {
                guild?: import("discord.js").Guild;
            }).guild;
            const member = guild
                ? await guild.members.fetch(playerId).catch(() => null)
                : null;
            const user = member ? null : await channel.client.users.fetch(playerId).catch(() => null);
            const displayName = member?.displayName ?? user?.username ?? "プレイヤー";
            const embed = new MessageEmbed()
                .setColor(embedColorForChannel(channel.id))
                .setTitle(`${displayName} さんの成績（今日の問題）`)
                .addField("プレイ数", `${records.length}回`, true)
                .addField("正解数", `${wins.length}回`, true)
                .addField("正解率", `${winPercent}%`, true)
                .addField("現在 / 最高連勝", `${streaks.current} / ${streaks.best}回`, true)
                .addField("正解時の平均推測回数", `${averageGuesses}回`, true)
                .addField("チーム正解への参加", `${sharedSolves}回`, true)
                .addField("正解した推測回数", guessDistribution)
                .addField("最近の5ゲーム", recent || "記録なし")
                .setThumbnail("attachment://logo.jpg");
            await channel.send({
                ...(hint ? { content: hint } : {}),
                embeds: [embed],
                files: [this.logo],
                allowedMentions: { parse: [] },
            });
            return true;
        } catch (error) {
            this.logger.warn("Could not show player summary", error);
            await channel.send("成績を読み込めませんでした。しばらくしてからもう一度お試しください。" + (hint ? "\n" + hint : ""));
            return false;
        }
    }

    private calculateWinStreaks(records: PlayerGameRecord[]): {
        current: number;
        best: number;
    } {
        let current = 0;
        let best = 0;
        let streak = 0;
        records.forEach((record) => {
            if (record.outcome === "win") {
                streak++;
                best = Math.max(best, streak);
            } else {
                streak = 0;
            }
        });
        for (let index = records.length - 1; index >= 0; index--) {
            if (records[index].outcome !== "win") break;
            current++;
        }
        return { current, best };
    }

    private getDailyDistribution(date: string): DailyDistribution {
        if (undefined === this.dailyStats[date]) {
            this.dailyStats[date] = {
                startedUserIds: [],
                completedUserIds: [],
                solvedByGuess: new Array(12).fill(0),
                reported: false,
            };
        }
        this.dailyStats[date].completedUserIds ??= [];
        return this.dailyStats[date];
    }

    private restoreDailyStats(): void {
        try {
            if (fs.existsSync(this.dailyStatsPath)) {
                this.dailyStats = JSON.parse(
                    fs.readFileSync(this.dailyStatsPath, "utf8"),
                ) as Record<string, DailyDistribution>;
                Object.values(this.dailyStats).forEach((day) => {
                    day.completedUserIds ??= [];
                });
            }
        } catch (error) {
            this.logger.warn("Could not restore daily distribution data", error);
        }
    }

    private storeDailyStats(): void {
        try {
            fs.mkdirSync(path.dirname(this.dailyStatsPath), { recursive: true });
            fs.writeFileSync(
                this.dailyStatsPath,
                JSON.stringify(this.dailyStats, null, 2),
                "utf8",
            );
        } catch (error) {
            this.logger.warn("Could not save daily distribution data", error);
        }
    }

    private async publishDueDailySummaries(): Promise<void> {
        const today = japanDateKey();
        if (this.channel) void this.kings.publish(this.channel, today);
        await this.updateDailyResultsAccess(today);
        this.getDailyDistribution(previousDateKey(today));
        const dates = Object.keys(this.dailyStats)
            .filter((date) => date < today && !this.dailyStats[date].reported)
            .sort();
        for (const date of dates) {
            await this.publishDailySummary(date, false);
        }
    }

    private async publishDailySummary(
        date: string,
        correction: boolean,
    ): Promise<void> {
        const day = this.dailyStats[date];
        if (undefined === day) return;

        const total = day.startedUserIds.length;
        const solved = day.solvedByGuess.reduce((sum, value) => sum + value, 0);
        const unfinished = Math.max(0, total - solved);
        const ranges = [
            { name: "1〜3回", start: 0, end: 3 },
            { name: "4〜6回", start: 3, end: 6 },
            { name: "7〜9回", start: 6, end: 9 },
            { name: "10〜12回", start: 9, end: 12 },
        ];
        const embed = new MessageEmbed()
            .setColor(embedColorForChannel(GAME_RESULTS_CHANNEL_ID))
            .setTitle(`${date}の結果分布${correction ? "（更新）" : ""}`)
            .setDescription(
                `参加 ${total}人 · 正解 ${solved}人 · 未達成 ${
                    total > 0 ? Math.round((unfinished / total) * 100) : 0
                }%（${unfinished}人）${total === 0 ? "\nこの日のプレイはありませんでした。" : ""}`,
            )
            .setFooter({ text: "推測回数別の正解率 · 日本時間" })
            .setThumbnail("attachment://logo.jpg");

        ranges.forEach((range) => {
            const count = day.solvedByGuess
                .slice(range.start, range.end)
                .reduce((sum, value) => sum + value, 0);
            const percent = total > 0 ? Math.round((count / total) * 100) : 0;
            embed.addField(range.name, `${percent}%（${count}人）`, true);
        });

        try {
            await this.channel?.send({ embeds: [embed], files: [this.logo] });
            day.reported = true;
            this.storeDailyStats();
        } catch (error) {
            this.logger.warn("Could not post daily distribution", error);
        }
    }

    private scheduleDailyAccessReset(): void {
        if (
            undefined === this.channel ||
            this.channel.id !== GAME_RESULTS_CHANNEL_ID
        ) {
            return;
        }
        this.dailyAccessResetTimer = setTimeout(() => {
            if (this.channel) void this.kings.publish(this.channel, japanDateKey());
            void this.updateDailyResultsAccess(japanDateKey()).finally(() =>
                this.scheduleDailyAccessReset(),
            );
        }, millisecondsUntilJapanMidnight() + 1000);
    }

    private async updateDailyResultsAccess(
        date: string,
        force = false,
    ): Promise<void> {
        if (
            this.channel?.id !== GAME_RESULTS_CHANNEL_ID ||
            !this.channel.isText() ||
            undefined === this.botUserId ||
            (!force && this.dailyAccessDate === date)
        ) {
            return;
        }

        const channel = this.channel as TextChannel;
        const everyoneId = channel.guild.roles.everyone.id;
        if (force) {
            try {
                await channel.permissionOverwrites.edit(everyoneId, {
                    VIEW_CHANNEL: false,
                    SEND_MESSAGES: false,
                });
            } catch (error) {
                this.logger.error(
                    "Could not make the game-results channel private; grant the bot Manage Channels permission",
                    error,
                );
                return;
            }

            for (const overwrite of channel.permissionOverwrites.cache.values()) {
                if (
                    overwrite.id !== everyoneId &&
                    overwrite.id !== this.botUserId &&
                    overwrite.id !== DAILY_COMPLETED_ROLE_ID &&
                    overwrite.allow.has(Permissions.FLAGS.VIEW_CHANNEL)
                ) {
                    try {
                        await channel.permissionOverwrites.edit(overwrite.id, {
                            VIEW_CHANNEL: false,
                        });
                    } catch (error) {
                        this.logger.warn(
                            "Could not remove an existing game-results visibility grant",
                            overwrite.id,
                            error,
                        );
                    }
                }
            }

            try {
                await channel.permissionOverwrites.edit(this.botUserId, {
                    VIEW_CHANNEL: true,
                    READ_MESSAGE_HISTORY: true,
                    SEND_MESSAGES: true,
                    EMBED_LINKS: true,
                });
            } catch (error) {
                this.logger.error("Could not preserve the bot's results-channel access", error);
                return;
            }
        }

        await channel.permissionOverwrites.edit(DAILY_COMPLETED_ROLE_ID, {
            VIEW_CHANNEL: true,
            READ_MESSAGE_HISTORY: true,
            SEND_MESSAGES: false,
        });
        await this.syncDailyResultsRole(
            date,
            this.dailyStats[date]?.completedUserIds ?? [],
        );
        this.dailyAccessDate = date;
    }

    private async syncDailyResultsRole(
        date: string,
        completedUserIds: Snowflake[],
    ): Promise<void> {
        if (
            this.channel?.id !== GAME_RESULTS_CHANNEL_ID ||
            !this.channel.isText()
        ) {
            return;
        }
        const channel = this.channel as TextChannel;
        const role = await channel.guild.roles
            .fetch(DAILY_COMPLETED_ROLE_ID)
            .catch(() => null);
        if (!role) {
            this.logger.error(
                "Could not find the daily-completed role; check its ID and bot permissions",
            );
            return;
        }

        const eligible = new Set(completedUserIds);
        const knownMembers = new Set<Snowflake>(role.members.keys());
        try {
            if (fs.existsSync(this.pendingRoleRevokePath)) {
                const pending = JSON.parse(
                    fs.readFileSync(this.pendingRoleRevokePath, "utf8"),
                ) as { userIds?: Snowflake[] };
                (pending.userIds ?? []).forEach((playerId) =>
                    knownMembers.add(playerId),
                );
            }
        } catch (error) {
            this.logger.warn("Could not read pending daily-role cleanup", error);
        }
        Object.values(this.dailyStats).forEach((day) => {
            (day.completedUserIds ?? []).forEach((playerId) => {
                knownMembers.add(playerId);
            });
        });
        let allRevocationsSucceeded = true;
        for (const playerId of knownMembers) {
            const member = await channel.guild.members
                .fetch(playerId)
                .catch(() => null);
            if (
                member?.roles.cache.has(role.id) &&
                (!eligible.has(playerId) || date !== japanDateKey())
            ) {
                await member.roles.remove(role).catch((error) => {
                    allRevocationsSucceeded = false;
                    this.logger.warn("Could not remove daily-completed role", playerId, error);
                });
            }
        }
        if (date === japanDateKey()) {
            for (const playerId of eligible) {
                const member = await channel.guild.members
                    .fetch(playerId)
                    .catch(() => null);
                if (member && !member.roles.cache.has(role.id)) {
                    await member.roles.add(role).catch((error) =>
                        this.logger.warn("Could not grant daily-completed role", playerId, error),
                    );
                }
            }
        }
        try {
            if (allRevocationsSucceeded && fs.existsSync(this.pendingRoleRevokePath)) {
                fs.unlinkSync(this.pendingRoleRevokePath);
            }
        } catch (error) {
            this.logger.warn("Could not clear pending daily-role cleanup", error);
        }
    }

}
