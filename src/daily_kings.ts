import { SnowflakeUtil, TextBasedChannel, TextChannel } from "discord.js";
import { Logger } from "tslog";
import { DAILY_GRID_CHANNEL_ID, DAILY_KING_ROLE_ID } from "./channels";
import { DailyKing, PlayerHistory } from "./player_history";

const badge = /🈂️?(\d+)★/u;

function stars(name: string): bigint {
    return BigInt(name.match(badge)?.[1] ?? "0");
}

export function kingNickname(name: string, target = stars(name) + 1n): string {
    const compact = name.replace(/📸\s*(\d{1,2})\s*★/gu, "📸$1★");
    const mark = `🈂️${target}★`;
    if (badge.test(compact)) return compact.replace(badge, mark);
    const index = compact.includes("📸") ? compact.indexOf("📸") : compact.indexOf("♨");
    if (index < 0) return compact.trimEnd() + " " + mark;
    const prefix = compact.slice(0, index).trimEnd();
    return (prefix ? prefix + " " : "") + mark + " " + compact.slice(index);
}

function announcements(history: PlayerHistory, { day, score }: DailyKing, answer: string) {
    const [year, month, date] = day.split("-").map(Number);
    const title = `${year}年${month}月${date}日の「ことばの王様」`;
    const posts: { content: string; users: string[] }[] = [];
    const addLine = (player: string, line: string) => {
        let post = posts[posts.length - 1];
        if (!post || post.content.length + line.length + 1 > 2000 || post.users.length >= 100) {
            post = {
                content: `🏆 ${title}\n本日の最高記録は **${score}/12**（${score}回で正解）！🎉\n答えは **${answer}** でした！`,
                users: [],
            };
            posts.push(post);
        }
        post.content += "\n" + line;
        post.users.push(player);
    };
    const former = new Map<string, string>();
    const winners = new Set<string>();
    for (const row of history.kingStreaks(day)) {
        if (!row.winner) {
            former.set(row.player, row.streak === 1 ? "昨日の王様" : `昨日まで${row.streak}日間、王座を守った`);
            continue;
        }
        winners.add(row.player);
        const mention = `<@${row.player}>さん`;
        const titleStatus = row.streak > 1
            ? `🔥 王様${row.streak}日連続`
            : row.prior ? "王座奪還！" : "✨ 初戴冠！";
        const played = history.dailyPlayStreak(row.player, day);
        const participation = played >= 7 ? ` 📅 ${played}日連続挑戦` : "";
        addLine(row.player, `👑 ${mention}（${titleStatus}${participation}）`);
    }
    for (const { player, score, place } of history.dailyRunnersUp(day)) {
        if (winners.has(player)) continue;
        const previous = former.get(player);
        const mention = `<@${player}>さん`;
        const name = previous ? `${previous}${mention}に拍手！👏` : mention;
        addLine(player, `${place === 3 ? "🥉" : "🥈"} ${place}位（${score}/12） ${name}`);
        former.delete(player);
    }
    for (const [player, previous] of former) {
        addLine(player, `👏 ${previous}<@${player}>さんに拍手！`);
    }
    return posts;
}

// On an interrupted send, check Discord before mentioning the winners again.
async function alreadySent(channel: TextChannel, since: number, text: string): Promise<boolean> {
    let before: string | undefined;
    for (;;) {
        const page = await channel.messages.fetch({ limit: 100, before }, { cache: false });
        if (page.some(m => m.author.id === channel.client.user?.id && m.content === text)) return true;
        if (page.size < 100) return false;
        before = page.last()!.id;
        if (SnowflakeUtil.timestampFrom(before) < since - 60_000) return false;
    }
}

export class DailyKings {
    private running = false;
    private selectedThrough?: string;
    private nextTry = 0;

    private rolesUpdated?: string;

    constructor(private history: PlayerHistory, private logger: Logger,
        private answerForDay: (day: string) => string | undefined) {}

    private async updateRoles(channel: TextChannel, today: string) {
        let success = true;
        for (const { player, reigning } of this.history.kingRoles()) {
            try {
                const member = await channel.guild.members.fetch({ user: player, force: true });
                if (reigning && !member.roles.cache.has(DAILY_KING_ROLE_ID)) {
                    await member.roles.add(DAILY_KING_ROLE_ID);
                } else if (!reigning && member.roles.cache.has(DAILY_KING_ROLE_ID)) {
                    await member.roles.remove(DAILY_KING_ROLE_ID);
                }
            } catch (error) {
                if ((error as {code?: number}).code === 10007) continue;
                success = false;
                this.logger.warn("Could not update king role", player, error);
            }
        }
        if (success) this.rolesUpdated = today;
    }

    async publish(source: TextBasedChannel, today: string): Promise<void> {
        if (this.running || (today === this.selectedThrough && Date.now() < this.nextTry)) return;
        this.running = true;
        try {
            if (this.selectedThrough !== today) {
                this.history.selectDailyKings(today);
                this.selectedThrough = today;
            }
            const pending = this.history.pendingKings();
            if (!pending.length && this.rolesUpdated === today) return;
            this.nextTry = Date.now() + 15 * 60_000;
            const channel = await source.client.channels.fetch(DAILY_GRID_CHANNEL_ID);
            if (channel?.type !== "GUILD_TEXT") throw new Error("Daily grid channel unavailable");

            const posts = pending.filter(k => !k.announced);
            while (posts.length) {
                const nextDay = posts.findIndex(k => k.day !== posts[0].day);
                const group = posts.splice(0, nextDay < 0 ? posts.length : nextDay);
                try {
                    const answer = this.answerForDay(group[0].day);
                    if (!answer) throw new Error("Missing daily answer");
                    const attempted = group[0].sending;
                    if (!attempted) {
                        const now = Date.now();
                        for (const k of group) k.sending = now;
                        this.history.saveKings(group);
                    }
                    for (const { content, users } of announcements(this.history, group[0], answer)) {
                        if (attempted && await alreadySent(channel, attempted, content)) continue;
                        await channel.send({ content, allowedMentions: { users } });
                    }
                    for (const k of group) k.announced = 1;
                    this.history.saveKings(group);
                } catch (error) {
                    this.logger.warn("Could not announce daily winners", group[0].day, error);
                }
            }

            if (this.rolesUpdated !== today) await this.updateRoles(channel, today);

            const blocked = new Set<string>();
            for (const king of pending) {
                if (king.applied || blocked.has(king.player)) continue;
                try {
                    const member = await channel.guild.members.fetch({ user: king.player, force: true });
                    const name = member.displayName;
                    const current = stars(name);
                    if (king.target === null) {
                        // Persist the absolute target before editing Discord, so a retry never adds twice.
                        king.target = String(current + 1n);
                        this.history.saveKings([king]);
                    }
                    if (current < BigInt(king.target)) {
                        const next = kingNickname(name, BigInt(king.target));
                        if (Array.from(next).length > 32) throw new Error("Nickname would exceed 32 characters");
                        await member.setNickname(next, `ことばの王様 ${king.day}`);
                    }
                    king.applied = 1;
                    this.history.saveKings([king]);
                } catch (error) {
                    blocked.add(king.player);
                    this.logger.warn("Could not update winner nickname", king.day, king.player, error);
                }
            }
        } catch (error) {
            this.logger.warn("Could not process daily kings", error);
        } finally {
            this.running = false;
        }
    }
}
