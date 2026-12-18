/*
 * Rebuild deleted daily result embeds from each player's private thread.
 * Defaults to a dry run. Pass <YYYY-MM-DD> --send to publish missing posts.
 */
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const {
    Client,
    Intents,
    MessageAttachment,
    MessageEmbed,
} = require("discord.js");
const { Logger } = require("tslog");

const root = path.resolve(__dirname, "..");
process.chdir(root);

const { configuration } = require("../dist/src/configuration");
const { ListIdentifier, ListManager } = require("../dist/src/list_manager");
const { evaluateGuess, normalizeKana } = require("../dist/src/kotobade_engine");
const { Result } = require("../dist/src/interfaces");
const { Basic, createTitleLogo } = require("../dist/src/renderer");
const { lookupAnswerInfo } = require("../dist/src/jisho");
const { embedColorForChannel, GAME_RESULTS_CHANNEL_ID, DAILY_PUZZLE_CHANNEL_ID } =
    require("../dist/src/channels");

const args = process.argv.slice(2);
const send = args.includes("--send");
const requestedDate = args.find((arg) => /^\d{4}-\d{2}-\d{2}$/.test(arg));
const markerPath = path.join(configuration.backup.folder, "daily-result-posts-cleared.json");
const date = requestedDate ||
    (fs.existsSync(markerPath) ? JSON.parse(fs.readFileSync(markerPath, "utf8")).date : undefined);

if (!date) {
    throw new Error("Pass the deleted post's date as YYYY-MM-DD.");
}

const database = new DatabaseSync(
    path.join(configuration.backup.folder, "player-history.sqlite"),
);
const records = database.prepare(`
    SELECT player_id, played_at, outcome, guesses
    FROM player_game_results
    WHERE game_type = 'daily' AND date(played_at, '+9 hours') = ?
    ORDER BY played_at ASC
`).all(date);
database.close();

if (records.length === 0) {
    throw new Error(`No saved daily game records for ${date}.`);
}

const lists = new ListManager(new Logger());
lists.load();
const jpList = new ListIdentifier("jp", date < "2026-12-19" ? "Kotobade" : "NLT");
const validList = new ListIdentifier("jp", "Kotobade_valid");
const solution = lists.wordForSeed(jpList, 4, date);
if (!solution) throw new Error(`Could not find the seeded answer for ${date}.`);

const tileEmoji = new Map([
    [Result.Correct, "🟩"],
    [Result.Moved, "🟨"],
    [Result.Close, "🟪"],
    [Result.Consonant, "🟧"],
    [Result.Vowel, "🟦"],
    [Result.Wrong, "⬛"],
]);

async function getMessages(channel) {
    const messages = [];
    let before;
    while (true) {
        const batch = await channel.messages.fetch(
            before ? { limit: 100, before } : { limit: 100 },
        );
        if (batch.size === 0) break;
        messages.push(...batch.values());
        before = batch.last()?.id;
        if (!before) break;
    }
    return messages.sort((a, b) => a.createdTimestamp - b.createdTimestamp);
}

async function main() {
    const client = new Client({ intents: [Intents.FLAGS.GUILDS] });
    try {
        await client.login(configuration.token);
        const parent = await client.channels.fetch(DAILY_PUZZLE_CHANNEL_ID);
        const results = await client.channels.fetch(GAME_RESULTS_CHANNEL_ID);
        if (!parent?.isText() || !results?.isText()) {
            throw new Error("Could not access the daily or results channel.");
        }

        const active = await parent.threads.fetchActive();
        const archived = await parent.threads.fetchArchived({
            type: "private",
            fetchAll: true,
        });
        const threads = new Map([...active.threads, ...archived.threads]);
        const candidates = [...threads.values()].filter(
            (thread) =>
                /^\d{2}\/\d{2} \| /.test(thread.name) ||
                thread.name.startsWith("ことば履歴 | "),
        );
        const rebuilt = [];
        const dateLabel = date.slice(5).replace("-", "/");

        for (const record of records) {
            const playedAt = Date.parse(record.played_at);
            let recovered;
            for (const thread of candidates) {
                const members = await thread.members.fetch(false).catch(() => null);
                if (!members?.has(record.player_id)) continue;

                const messages = await getMessages(thread);
                const markers = messages.filter(
                    (message) =>
                        message.content.includes(`${date} 今日の問題`) &&
                        message.createdTimestamp <= playedAt,
                );
                let startAt = markers.at(-1)?.createdTimestamp;
                if (
                    undefined === startAt &&
                    thread.name.startsWith(`${dateLabel} | `)
                ) {
                    startAt = 0;
                }
                if (undefined === startAt) continue;

                const nextMarker = messages.find(
                    (message) =>
                        message.createdTimestamp > startAt &&
                        message.content.includes("今日の問題"),
                );
                const endAt = Math.min(playedAt, nextMarker?.createdTimestamp ?? Infinity);
                const guesses = messages
                    .filter(
                        (message) =>
                            message.author.id === record.player_id &&
                            message.createdTimestamp >= startAt &&
                            message.createdTimestamp <= endAt,
                    )
                    .map((message) => normalizeKana(message.content.trim()))
                    .filter(
                        (guess) =>
                            Array.from(guess).length === 4 &&
                            lists.checkLocal(validList, guess),
                    );

                if (guesses.length !== record.guesses) continue;
                if (
                    record.outcome === "win" &&
                    guesses.at(-1) !== normalizeKana(solution.word)
                ) {
                    continue;
                }
                recovered = { record, thread, members, guesses };
                break;
            }

            if (!recovered) {
                throw new Error(
                    `Could not match a private-thread history to a saved game (${record.outcome}, ${record.guesses} guesses). No posts were sent.`,
                );
            }
            rebuilt.push(recovered);
        }

        const existing = await results.messages.fetch({ limit: 100 });
        const existingFooters = new Set(
            [...existing.values()]
                .filter((message) => message.author.id === client.user.id)
                .flatMap((message) =>
                    message.embeds
                        .filter((embed) => embed.description?.includes(`ことば ${date} `))
                        .map((embed) => embed.footer?.text)
                        .filter(Boolean),
                ),
        );

        const renderer = new Basic(configuration.font ?? undefined);
        const logo = createTitleLogo(renderer);
        const toPost = [];
        for (const item of rebuilt) {
            const member = await results.guild.members
                .fetch(item.record.player_id)
                .catch(() => null);
            const threadMember = item.members.get(item.record.player_id);
            const displayName =
                member?.displayName ??
                threadMember?.user?.username ??
                item.thread.name.split("|").slice(1).join("|").trim() ??
                "プレイヤー";
            if (existingFooters.has(displayName)) continue;

            let shownAnswer = solution.word;
            try {
                const answerInfo = await lookupAnswerInfo(solution);
                shownAnswer =
                    answerInfo.displayWord === answerInfo.reading
                        ? answerInfo.reading
                        : `${answerInfo.displayWord}（${answerInfo.reading}）`;
            } catch (_error) {
                // The reading itself is enough to rebuild the result offline.
            }

            const shareRows = item.guesses.map((guess, index) => {
                const cells = evaluateGuess(solution.word, guess);
                const tiles = cells
                    .map((cell) => tileEmoji.get(cell.result) ?? "⬛")
                    .join("");
                return `${index + 1}. ${guess} ${tiles}`;
            });
            const score =
                item.record.outcome === "win"
                    ? `${item.record.guesses}/12`
                    : "X/12";
            const embed = new MessageEmbed()
                .setColor(embedColorForChannel(GAME_RESULTS_CHANNEL_ID))
                .setTitle("今日のことば・結果")
                .setDescription(
                    [
                        `ことば ${date} ${score}\n${shareRows.join("\n")}`,
                        `答え: ${shownAnswer}`,
                        "ゲーム終了",
                    ].join("\n\n"),
                )
                .setThumbnail("attachment://logo.jpg");
            const avatarURL = member?.displayAvatarURL({ size: 64 });
            embed.setFooter({
                text: displayName,
                ...(avatarURL ? { iconURL: avatarURL } : {}),
            });
            toPost.push({ embed, displayName });
            existingFooters.add(displayName);
        }

        console.log(
            JSON.stringify({
                date,
                recovered: rebuilt.length,
                savedRecords: records.length,
                missingPosts: toPost.length,
                mode: send ? "send" : "dry-run",
            }),
        );
        if (!send) return;
        for (const item of toPost) {
            await results.send({ embeds: [item.embed], files: [logo] });
        }
        console.log(`Posted ${toPost.length} reconstructed result(s).`);
    } finally {
        client.destroy();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
});
