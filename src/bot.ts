import {
    Client,
    Intents,
    Interaction,
    MessageActionRow,
    MessageButton,
    MessageEmbed,
    Message,
    Snowflake,
    TextBasedChannel,
    TextChannel,
} from "discord.js";
import * as fs from "fs";
import * as path from "path";
import { Logger } from "tslog";

import { CommandParser } from "./commands";
import { configuration } from "./configuration";
import { Game, Options, SavedGame } from "./game";
import { dailyMessages, reconstructDaily } from "./recovery";
import { State } from "./interfaces";
import { LengthRange, ListIdentifier, ListManager } from "./list_manager";
import {
    DAILY_PUZZLE_BUTTON_ID,
    DAILY_PUZZLE_CHANNEL_ID,
    DAILY_PUZZLE_EMBED_COLOR,
    GAME_RESULTS_CHANNEL_ID,
    PRACTICE_CHANNEL_ID,
} from "./channels";
import { japanDateKey } from "./daily_clock";
import { millisecondsUntilJapanMidnight } from "./daily_clock";
import { Messages } from "./messages";
import { Basic as Renderer } from "./renderer";
import { SettingsDb } from "./settings_db";
import { StatsTracker } from "./stats_tracker";

class Bot {
    private readonly client: Client;
    private readonly logger = new Logger();
    private readonly globalSettingsDb = new SettingsDb(
        this.logger.getChildLogger(),
    );

    private readonly activeGames = new Map<Snowflake, Game>();
    private recovery: Promise<void> = Promise.resolve();
    private readonly listManager: ListManager = new ListManager(
        this.logger.getChildLogger(),
    );
    private readonly commandParser = new CommandParser(
        this.logger.getChildLogger(),
    );
    private readonly renderer: Renderer;

    private statusUpdateTimer?: ReturnType<typeof setTimeout> = undefined;
    private practiceLobbyTimer?: ReturnType<typeof setTimeout>;
    private readonly statsTracker: StatsTracker;

    constructor(client: Client) {
        this.logger.info(
            "Debug mode is ",
            configuration.debug ? "ON" : "OFF",
            ".",
        );
        if (configuration.debug) {
            this.logger.setSettings({ minLevel: "trace" });
        } else {
            this.logger.setSettings({ minLevel: "info" });
        }
        this.client = client;
        this.renderer = new Renderer(configuration.font ?? undefined);
        this.statsTracker = new StatsTracker(
            this.logger.getChildLogger(),
            this.renderer,
        );
    }

    start(token: string) {
        this.logger.info("Starting..");
        this.listManager.load();
        this.globalSettingsDb.restore();
        this.globalSettingsDb.start();

        this.commandParser.registerGlobalListener(/!start|かいし/, (channel, user) => {
            if (channel.id !== PRACTICE_CHANNEL_ID) return false;
            const game = this.activeGames.get(channel.id);
            // Existing lobbies keep their owner and mode checks.
            if (game && game.getState() !== State.Ended) return false;
            return this.createGame(channel, user, new Options(), undefined, true);
        });
        this.commandParser.registerGlobalListener(/!wordle|ことば/, (channel, user) =>
            channel.id === PRACTICE_CHANNEL_ID
                ? this.wakeUp(channel, user)
                : false,
        );
        this.commandParser.registerGlobalListener(
            /せいせき|きろく/,
            (channel, user) =>
                [
                    DAILY_PUZZLE_CHANNEL_ID,
                    GAME_RESULTS_CHANNEL_ID,
                    PRACTICE_CHANNEL_ID,
                ].includes(channel.id)
                    ? this.statsTracker.sendPlayerSummary(channel, user)
                    : false,
        );

        client.once("ready", () => {
            this.recovery = this.ready();
        });
        client.on("messageCreate", (message: Message) =>
            this.recovery.then(() => this.messageCreate(message)),
        );
        client.on("interactionCreate", (interaction: Interaction) =>
            this.interactionCreate(interaction),
        );

        client.login(token).then(() => this.updateStatus());
    }

    shutdown() {
        this.logger.info("Shutting down..");
        this.client.destroy();
        this.statsTracker.close();
        if (undefined !== this.statusUpdateTimer) {
            clearTimeout(this.statusUpdateTimer);
        }
        if (undefined !== this.practiceLobbyTimer) {
            clearTimeout(this.practiceLobbyTimer);
        }
        this.globalSettingsDb.shutdown();
    }

    private updateStatus() {
        if (client.user) {
            this.logger.info(
                "Currently active in",
                client.guilds.cache.size,
                "servers",
            );
            client.user.setActivity(
                `ことば · ${client.guilds.cache.size} サーバーで稼働中`,
            );
        }

        if (undefined != this.statusUpdateTimer) {
            clearTimeout(this.statusUpdateTimer);
        }

        this.statusUpdateTimer = setTimeout(() => this.updateStatus(), 3600000);
    }

    private async wakeUp(
        channel: TextBasedChannel,
        player: Snowflake,
    ): Promise<boolean> {
        let loadedOptions = this.globalSettingsDb.load(player);
        if (undefined === loadedOptions) {
            loadedOptions = new Options();
            this.globalSettingsDb.update(player, loadedOptions);
        }

        if (channel.id === PRACTICE_CHANNEL_ID && loadedOptions.useThreads) {
            loadedOptions.useThreads = false;
            this.globalSettingsDb.update(player, loadedOptions);
        }

        if (loadedOptions.useThreads && channel.type === "GUILD_TEXT") {
            const textChannel = channel as TextChannel;
            try {
                let gameTitle = "今日のことば";
                const user = textChannel.members.get(player);
                if (user && undefined !== user.displayName) {
                    gameTitle += ` (${user.displayName})`;
                }

                const thread = await textChannel.threads.create({
                    name: gameTitle,
                    // this only allows specific values, 60 is the smallest one..
                    // reason we set it: if we do not actually have permissions to archive the thread,
                    // this at least makes it disappear reasonably quickly
                    autoArchiveDuration: 60,
                });
                await thread.members.add(player);
                return this.createGame(thread, player, loadedOptions);
            } catch (_e) {
                this.logger.warn(
                    "Could not create thread for channel",
                    textChannel.name,
                    ", falling back to normal channel-based game.",
                );
                return this.createGame(channel, player, loadedOptions);
            }
        } else if (!channel.isThread()) {
            // forbid this for threads, once they are archived, they should be left archived
            // and users should just create new threads
            return this.createGame(channel, player, loadedOptions);
        } else {
            return false;
        }
    }

    private async ready() {
        if (null !== this.client.user) {
            this.logger.info("Sucessfully logged in as", this.client.user.tag);
            this.commandParser.setThisId(this.client.user.id);
            if (configuration.statsChannel) {
                try {
                    const reportingChannel = await this.client.channels.fetch(
                        configuration.statsChannel,
                    );
                    if (reportingChannel && reportingChannel.isText()) {
                        await this.statsTracker.setChannel(
                            reportingChannel as TextChannel,
                            this.client.user.id,
                        );
                        if (reportingChannel.id !== GAME_RESULTS_CHANNEL_ID) {
                            this.logger.warn(
                                "statsChannel differs from the configured game-results channel",
                            );
                        }
                    } else {
                        this.logger.error(
                            "Could not fetch stats channel or is not a text channel!",
                        );
                    }
                } catch (e) {
                    this.logger.error("Could not fetch stats channel!", e);
                }
            }
        } else {
            this.logger.error("Error logging in..");
        }
        await this.restoreGames().catch(error => this.logger.error("Recovery failed", error));
        await this.ensureDailyPuzzleMessage();
        await this.ensureDailyPracticeLobby();
        this.scheduleDailyPracticeLobby();
    }

    private async restoreGames(): Promise<void> {
        const bot = this.client.user!.id;
        const date = japanDateKey();
        const pending = this.statsTracker.unfinishedDailyPlayers(date);
        const history = this.statsTracker.playerHistory;
        const snapshots = new Map(history.activeGames().map(s => [s.channelId, s]));
        const restore = (channel: TextBasedChannel, saved: SavedGame) => {
            const options = new Options();
            options.mode = saved.mode;
            this.createGame(channel, saved.owner, options, saved.dailyDate, false, saved);
            this.logger.info("Restored game", channel.id, saved.attempts);
        };
        for (const saved of snapshots.values()) {
            if (saved.dailyDate && saved.dailyDate !== date ||
                !saved.dailyDate && saved.idleUntil <= Date.now()) {
                const counts = new Map(saved.counts);
                this.statsTracker.gameEnded("timeout", [...counts.keys()], undefined,
                    saved.dailyDate, saved.rows, saved.word,
                    [...new Set([...saved.participants, ...counts.keys()])],
                    counts, saved.attempts, saved.channelId);
                snapshots.delete(saved.channelId);
            }
        }
        const practice = snapshots.get(PRACTICE_CHANNEL_ID);
        if (practice) {
            const channel = await this.client.channels.fetch(PRACTICE_CHANNEL_ID).catch(() => null);
            if (channel?.isText()) restore(channel, practice);
        }
        if (!pending.size) return;
        const parent = await this.client.channels.fetch(DAILY_PUZZLE_CHANNEL_ID);
        if (parent?.type !== "GUILD_TEXT") return;
        const threads = (await parent.threads.fetchActive()).threads;
        if (pending.size > threads.filter(t => t.type === "GUILD_PRIVATE_THREAD").size ||
            [...snapshots.values()].some(s => s.dailyDate && !threads.has(s.channelId))) {
            const archived = await parent.threads.fetchArchived({ type: "private", fetchAll: true });
            for (const [id, t] of archived.threads) threads.set(id, t);
        }
        for (const thread of threads.values()) {
            if (!pending.size || japanDateKey() !== date) break;
            if (thread.parentId !== parent.id || thread.type !== "GUILD_PRIVATE_THREAD" ||
                thread.ownerId !== bot) continue;
            try {
                const saved = snapshots.get(thread.id);
                const messages = await dailyMessages(thread, date, bot);
                if (!messages.length && !saved) continue;
                const members = await thread.members.fetch(false);
                const owners = [...pending].filter(id => members.has(id));
                if (owners.length !== 1) continue;
                const owner = owners[0];
                const state = saved ?? reconstructDaily(messages, date, bot, owner, this.listManager);
                if (!state || state.owner !== owner || japanDateKey() !== date) continue;
                if (thread.archived) await thread.setArchived(false);
                history.saveActive(state);
                restore(thread, state);
                pending.delete(owner);
                for (const message of messages) {
                    if (this.activeGames.get(thread.id)?.getState() !== State.Running) break;
                    if (message.author.id === owner) this.messageCreate(message);
                }
            } catch (error) {
                this.logger.error("Failed to restore thread", thread.id, error);
            }
        }
        if (pending.size) this.logger.warn("Unresolved daily games", pending.size);
    }

    private async ensureDailyPracticeLobby(): Promise<void> {
        try {
            const channel = await this.client.channels.fetch(PRACTICE_CHANNEL_ID);
            if (!channel || channel.type !== "GUILD_TEXT") {
                this.logger.error("Practice channel is not a text channel");
                return;
            }

            const date = japanDateKey();
            const statePath = path.join(
                configuration.backup?.folder ?? "./backup",
                "practice-lobby-post.json",
            );
            if (fs.existsSync(statePath)) {
                try {
                    const previous = JSON.parse(
                        fs.readFileSync(statePath, "utf8"),
                    ) as { date?: string; messageId?: string };
                    if (previous.date === date && previous.messageId) {
                        const existing = await channel.messages
                            .fetch(previous.messageId)
                            .catch(() => null);
                        if (existing) return;
                    }
                } catch (error) {
                    this.logger.warn("Could not read practice lobby post state", error);
                }
            }

            const lobby = new Messages(
                this.renderer,
                channel as TextChannel,
                this.logger.getChildLogger(),
            );
            const message = await lobby.dailyPracticeLobby(date);
            if (!message || !message.id) return;

            fs.mkdirSync(path.dirname(statePath), { recursive: true });
            fs.writeFileSync(
                statePath,
                JSON.stringify({ date, messageId: message.id }, null, 2),
                "utf8",
            );
        } catch (error) {
            this.logger.error("Could not post daily practice lobby", error);
        }
    }

    private scheduleDailyPracticeLobby(): void {
        if (undefined !== this.practiceLobbyTimer) {
            clearTimeout(this.practiceLobbyTimer);
        }
        this.practiceLobbyTimer = setTimeout(() => {
            void this.ensureDailyPracticeLobby().finally(() =>
                this.scheduleDailyPracticeLobby(),
            );
        }, millisecondsUntilJapanMidnight() + 1000);
    }

    private async ensureDailyPuzzleMessage(): Promise<void> {
        try {
            const channel = await this.client.channels.fetch(
                DAILY_PUZZLE_CHANNEL_ID,
            );
            if (!channel || channel.type !== "GUILD_TEXT") {
                this.logger.error("Daily puzzle channel is not a text channel");
                return;
            }

            const textChannel = channel as TextChannel;
            const branding = new Messages(
                this.renderer,
                textChannel,
                this.logger.getChildLogger(),
            );
            const pinnedMessages = await textChannel.messages.fetchPinned();
            const recentMessages = await textChannel.messages.fetch({ limit: 100 });
            const sticky = [...pinnedMessages.values(), ...recentMessages.values()].find(
                (message) =>
                    message.author.id === this.client.user?.id &&
                    message.components.some((row) =>
                        row.components.some(
                            (component) =>
                                component.customId === DAILY_PUZZLE_BUTTON_ID,
                        ),
                    ),
            );
            const embed = new MessageEmbed()
                .setColor(DAILY_PUZZLE_EMBED_COLOR)
                .setTitle("今日のことば")
                .setDescription(
                    "ボタンを押すと、今日の共通の答えに挑戦する専用の非公開スレッドを作ります。あなたの推測は他の人には見えません。1日1回参加できます。\n\n当日のパズルを諦める場合のみ、スレッド内で「こたえ」と入力してください。答えが表示され、その日の挑戦は終了します。結果はゲーム終了後に結果チャンネルへ共有されます。個人の成績は「せいせき」で確認できます。日付は日本時間（JST）で切り替わります。",
                );
            const row = new MessageActionRow().addComponents(
                new MessageButton()
                    .setCustomId(DAILY_PUZZLE_BUTTON_ID)
                    .setLabel("今日のパズルに挑戦")
                    .setStyle("PRIMARY"),
            );
            if (sticky) {
                await branding.editEmbedWithComponents(sticky, embed, [row]);
                if (!sticky.pinned) await sticky.pin();
                return;
            }

            const message = await branding.sendEmbedWithComponents(embed, [row]);
            await message.pin();
        } catch (error) {
            this.logger.error("Could not ensure the daily puzzle message", error);
        }
    }

    private async interactionCreate(interaction: Interaction): Promise<void> {
        if (
            !interaction.isButton() ||
            interaction.customId !== DAILY_PUZZLE_BUTTON_ID ||
            interaction.channelId !== DAILY_PUZZLE_CHANNEL_ID
        ) {
            return;
        }

        await interaction.deferReply({ ephemeral: true });
        await this.recovery;
        const player = interaction.user.id;
        const date = japanDateKey();
        const channel = interaction.channel;
        if (!channel || channel.type !== "GUILD_TEXT") {
            await interaction.editReply("このチャンネルでは開始できません。");
            return;
        }

        let dailyThread: import("discord.js").ThreadChannel | undefined;
        try {
            const member = await interaction.guild?.members
                .fetch(player)
                .catch(() => null);
            const displayName = (member?.displayName ?? interaction.user.username)
                .replace(/[\r\n]/g, " ")
                .trim()
                .slice(0, 90) || "プレイヤー";
            const dateLabel = date.slice(5).replace("-", "/");
            const threadName = `${dateLabel} | ${displayName}`;
            const threadManager = (channel as TextChannel).threads;
            const activeThreads = await threadManager.fetchActive();
            const archivedThreads = await threadManager.fetchArchived({
                type: "private",
                fetchAll: true,
            });
            const candidateThreads = [
                ...activeThreads.threads.values(),
                ...archivedThreads.threads.values(),
            ]
                .filter((thread) =>
                    thread.name.startsWith("ことば履歴 | ") ||
                    /^\d{2}\/\d{2} \| /.test(thread.name) ||
                    /^daily-\d{4}-\d{2}-\d{2}-/.test(thread.name),
                )
                .sort((left, right) => right.createdTimestamp - left.createdTimestamp);
            let existing: import("discord.js").ThreadChannel | undefined;
            for (const thread of candidateThreads) {
                const members = await thread.members.fetch(false);
                if (members.has(player)) {
                    existing = thread;
                    break;
                }
            }
            const registered = this.statsTracker.registerDailyStart(date, player);
            if (!registered && existing) {
                await interaction.editReply(
                    `今日のスレッドはこちらです: <#${existing.id}>`,
                );
                return;
            }
            if (!registered) {
                await interaction.editReply(
                    "今日はすでにパズルを開始しています。結果チャンネルで結果をご確認ください。",
                );
                return;
            }

            if (existing) {
                dailyThread = existing;
                if (existing.archived) await existing.setArchived(false);
                if (existing.name !== threadName) await existing.setName(threadName);
                await existing.members.add(player);
                await existing.send(`──────── ${date} 今日の問題 ────────`);
            } else {
                dailyThread = await threadManager.create({
                    name: threadName,
                    autoArchiveDuration: 1440,
                    type: "GUILD_PRIVATE_THREAD",
                    invitable: false,
                });
                await dailyThread.members.add(player);
                await dailyThread.send(`──────── ${date} 今日の問題 ────────`);
            }

            const word = this.listManager.wordForSeed(
                new ListIdentifier("jp", "Kotobade"),
                4,
                date,
            );
            if (!word) {
                this.statsTracker.cancelDailyStart(date, player);
                if (dailyThread) await dailyThread.setArchived(true);
                await interaction.editReply("今日の問題を用意できませんでした。");
                return;
            }

            const options = new Options();
            options.useThreads = false;
            options.maxAttempts = 12;
            options.lengthRange = new LengthRange(4, 4);
            if (!dailyThread || !this.createGame(dailyThread, player, options, date)) {
                this.statsTracker.cancelDailyStart(date, player);
                if (dailyThread) await dailyThread.setArchived(true);
                await interaction.editReply("今日のゲームを開始できませんでした。");
                return;
            }

            this.activeGames.get(dailyThread.id)?.startDailyPuzzle(word);
            await interaction.editReply(
                `あなた専用の履歴スレッドで今日のパズルを始めました: <#${dailyThread.id}>`,
            );
        } catch (error) {
            this.statsTracker.cancelDailyStart(date, player);
            if (dailyThread) {
                try {
                    await dailyThread.setArchived(true);
                } catch (_archiveError) {
                    this.logger.warn("Could not archive failed daily thread");
                }
            }
            this.logger.error("Could not start a private daily puzzle", error);
            await interaction.editReply(
                "非公開スレッドを作成できませんでした。ボットのスレッド権限を確認してください。",
            );
        }
    }

    private messageCreate(message: Message) {
        if (message.author.bot) return;
        const game = this.activeGames.get(message.channelId);
        if (game && !game.acceptMessage(message.id)) return;
        if (/^!(removegame|restoregame)\b/i.test(message.content)) {
            if (message.channelId === GAME_RESULTS_CHANNEL_ID &&
                !message.author.bot && message.member?.permissions.has("ADMINISTRATOR")) {
                void this.statsTracker.manageDailyResult(message).catch((error) =>
                    this.logger.error("Could not manage daily result", error),
                );
            }
            return;
        }
        this.commandParser.messageReceived(message);
    }

    createGame(
        channel: TextBasedChannel,
        player: Snowflake,
        options: Options,
        dailyPuzzleDate?: string,
        quickStart = false,
        saved?: SavedGame,
    ): boolean {
        const game = this.activeGames.get(channel.id);
        if (undefined === game || State.Ended === game.getState()) {
            this.activeGames.set(
                channel.id,
                new Game(
                    this.logger.getChildLogger(),
                    player,
                    channel,
                    this.commandParser,
                    this.listManager,
                    this.renderer,
                    this.globalSettingsDb,
                    options,
                    this.statsTracker,
                    saved?.players ?? [player],
                    dailyPuzzleDate,
                    quickStart,
                    saved,
                ),
            );

            return true;
        } else {
            return false;
        }
    }
}

// https://discord.com/developers/docs/topics/gateway#gateway-intents
const client = new Client({
    intents: [
        Intents.FLAGS.GUILDS,
        Intents.FLAGS.GUILD_MESSAGES,
        32768, // GatewayIntentBits.MessageContent; discord.js 13.6 predates the named flag.
        Intents.FLAGS.DIRECT_MESSAGES,
    ],
    // required to receive direct messages, see https://github.com/discordjs/discord.js/issues/5516
    partials: ["CHANNEL"],
});

const bot = new Bot(client);

bot.start(configuration.token);

process.once("SIGTERM", () => {
    bot.shutdown();
    process.exit(0);
});

process.once("SIGINT", () => {
    bot.shutdown();
    process.exit(0);
});
