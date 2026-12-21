import { Client, Message, MessageActionRow, MessageButton, TextChannel, ThreadChannel } from "discord.js";
import { Logger } from "tslog";
import { DAILY_PUZZLE_CHANNEL_ID, DAILY_THREAD_ROLE_ID, GAME_RESULTS_CHANNEL_ID } from "./channels";
import { japanDateKey, millisecondsUntilJapanMidnight } from "./daily_clock";
import type { StatsTracker } from "./stats_tracker";

export const reminderId = (date: string, player: string) => `daily-reminder:${date}:${player}`;

export async function dailyCandidates(parent: TextChannel) {
    const active = await parent.threads.fetchActive();
    const archived = await parent.threads.fetchArchived({ type: "private", fetchAll: true });
    return [...active.threads.values(), ...archived.threads.values()]
        .filter(t => t.type === "GUILD_PRIVATE_THREAD" && t.parentId === parent.id &&
            t.ownerId === parent.client.user?.id &&
            /^(ことば履歴 \| |\d{2}\/\d{2} \| |daily-\d{4}-\d{2}-\d{2}-)/.test(t.name))
        .sort((a, b) => b.createdTimestamp - a.createdTimestamp);
}

export class DailyThreads {
    private timer?: ReturnType<typeof setInterval>;
    private running = false;
    private scanned = false;

    constructor(private client: Client, private stats: StatsTracker, private logger: Logger) {}

    async manageReminders(message: Message) {
        if (message.channelId !== GAME_RESULTS_CHANNEL_ID || message.author.bot ||
            !message.member?.permissions.has("ADMINISTRATOR")) return;
        const match = /^!reminder(on|off)\s+(?:<@!?(\d{17,20})>|(\d{17,20}))$/i.exec(message.content.trim());
        if (!match) {
            await message.reply("Usage: !reminderoff USER_ID or !reminderon USER_ID");
            return;
        }
        const player = match[2] ?? match[3];
        const enabled = match[1].toLowerCase() === "on";
        this.stats.playerHistory.setReminders(player, enabled);
        await message.reply(`Daily reminders for ${player} are ${enabled ? "on" : "off"}.`);
    }

    start() {
        if (this.timer) return;
        this.timer = setInterval(() => void this.tick(), 60_000);
        void this.tick();
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = undefined;
    }

    async register(player: string, thread: ThreadChannel) {
        try {
            const history = this.stats.playerHistory;
            const previous = history.threadFor(player);
            if (previous === thread.id) return true;
            if (!previous) {
                const member = await thread.guild.members.fetch({ user: player, force: true });
                if (member.user.bot) return true;
                if (!member.roles.cache.has(DAILY_THREAD_ROLE_ID)) await member.roles.add(DAILY_THREAD_ROLE_ID);
            }
            history.rememberThread(player, thread.id);
            return true;
        } catch (error) {
            if ((error as {code?: number}).code === 10007) return true;
            this.logger.warn("Could not register daily player", player, error);
            this.scanned = false;
            return false;
        }
    }

    private async backfill() {
        const parent = await this.client.channels.fetch(DAILY_PUZZLE_CHANNEL_ID);
        if (parent?.type !== "GUILD_TEXT") throw new Error("Daily channel unavailable");
        const seen = new Set<string>();
        let complete = true;
        for (const thread of await dailyCandidates(parent)) {
            try {
                const members = await thread.members.fetch(false);
                const players = [...members.keys()].filter(id => id !== this.client.user?.id);
                // Never infer ownership in a shared thread.
                if (players.length !== 1 || seen.has(players[0])) continue;
                seen.add(players[0]);
                if (!await this.register(players[0], thread)) complete = false;
            } catch (error) {
                complete = false;
                this.logger.warn("Could not inspect daily thread", thread.id, error);
            }
        }
        this.scanned = complete;
    }

    private async tick() {
        if (this.running) return;
        this.running = true;
        try {
            if (!this.scanned) await this.backfill().catch(e => this.logger.warn("Thread scan failed", e));
            if (millisecondsUntilJapanMidnight() > 2 * 60 * 60 * 1000) return;
            const date = japanDateKey();
            for (const { player, thread } of this.stats.playerHistory.dailyThreads()) {
                if (japanDateKey() !== date) break;
                if (this.stats.playerHistory.remindersDisabled(player) || this.stats.reminderState(date, player) === "skip") continue;
                try {
                    const target = await this.client.channels.fetch(thread);
                    if (target?.type !== "GUILD_PRIVATE_THREAD" || target.parentId !== DAILY_PUZZLE_CHANNEL_ID) continue;
                    if (!(await target.members.fetch(false)).has(player)) continue;
                    if (target.archived) await target.setArchived(false);
                    const state = this.stats.reminderState(date, player);
                    if (this.stats.playerHistory.remindersDisabled(player) || state === "skip" || japanDateKey() !== date) continue;
                    const minutes = Math.ceil(millisecondsUntilJapanMidnight() / 60000);
                    const left = minutes % 60 === 0 ? `${minutes / 60}時間` : `${minutes}分`;
                    await target.send({
                        content: `<@${player}> 今日のことばはあと${left}です！`,
                        allowedMentions: { users: [player] },
                        components: state === "playing" ? [] : [
                            new MessageActionRow().addComponents(new MessageButton()
                                .setCustomId(reminderId(date, player)).setStyle("PRIMARY")
                                .setLabel("今日の問題を始める")),
                        ],
                    });
                    this.stats.markReminded(date, player);
                } catch (error) {
                    this.logger.warn("Could not send daily reminder", player, error);
                }
            }
        } finally {
            this.running = false;
        }
    }
}
