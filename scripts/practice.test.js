// Run with node --test scripts/practice.test.js after npm run build.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { configuration } = require("../dist/src/configuration");
const { Game, Options } = require("../dist/src/game");
const { CommandParser } = require("../dist/src/commands");
const { PlayerHistory } = require("../dist/src/player_history");
const { StatsTracker } = require("../dist/src/stats_tracker");
const { PRACTICE_CHANNEL_ID, PRACTICE_HINT } = require("../dist/src/channels");

test("shared channel isolates practice inputs, recovery and ending a game", async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "practice-"));
    configuration.backup = { folder };
    require("../dist/src/renderer").createTitleLogo = () => ({});
    const logger = { info() {}, debug() {}, getChildLogger() { return this; } };
    const sent = [];
    const channel = {
        id: PRACTICE_CHANNEL_ID, isThread: () => false,
        send: async payload => sent.push(payload),
    };
    let parser = new CommandParser(logger);
    const tracker = Object.assign(Object.create(StatsTracker.prototype), {
        logger, playerHistory: new PlayerHistory(logger),
    });
    const games = [];
    t.after(() => {
        games.forEach(g => clearTimeout(g.inactiveTimeout));
        tracker.playerHistory.close();
        fs.unlinkSync(path.join(folder, "player-history.sqlite"));
        fs.rmdirSync(folder);
    });
    const words = ["あさがお", "ひまわり", "たんぽぽ"];
    function start(id, saved) {
        const lists = { randomWord: () => ({ word: words.shift() }), checkLocal: () => true };
        const game = new Game(logger, id, channel, parser, lists, {render: () => ({})},
            {}, new Options(), tracker, [id], undefined, saved);
        games.push(game);
        return game;
    }
    const send = (id, content) => parser.messageReceived({
        channel, channelId: channel.id, author: { id }, content,
    });
    const a = start("111"), b = start("222");
    const deadline = b.inactiveTimeout;
    send("111", "ひまわり");
    send("333", "こたえ");
    assert.equal(a.guessCount, 1);
    assert.equal(b.guessCount, 0);
    assert.equal(b.inactiveTimeout, deadline);
    send("222", "あさがお");
    send("222", "たんぽぽ");
    games.forEach(g => clearTimeout(g.inactiveTimeout));
    tracker.playerHistory.close();
    // Simulate moving two existing games from the old practice channel.
    const db = new (require("node:sqlite").DatabaseSync)(path.join(folder, "player-history.sqlite"));
    db.exec(`UPDATE active_games SET
        channel_id = '1578773030585507941:' || json_extract(snapshot, '$.owner'),
        snapshot = json_set(snapshot, '$.channelId', '1578773030585507941')`);
    db.close();
    tracker.playerHistory = new PlayerHistory(logger);
    parser = new CommandParser(logger);
    const saved = tracker.playerHistory.activeGames();
    assert.equal(saved.length, 2);
    assert.ok(saved.every(s => s.channelId === "1583404014207242320"));
    for (const s of saved) start(s.owner, s);
    send("111", "ぬける");
    const next = start("111");
    await new Promise(resolve => setImmediate(resolve));
    send("111", "ひまわり");
    send("222", "たんぽぽ");
    assert.equal(next.guessCount, 1);
    assert.equal(tracker.playerHistory.activeGames().length, 2);
    const other = tracker.playerHistory.activeGames().find(s => s.owner === "222");
    assert.equal(other.attempts, 3);
    assert.equal(other.word.word, "ひまわり");
    assert.equal(tracker.playerHistory.getPlayerRecords("222").length, 0);
    assert.equal(tracker.playerHistory.getPlayerRecords("111").length, 1);
    assert.ok(sent.every(m => m.content.includes(PRACTICE_HINT)));
    assert.match(sent.at(-1).content, /<@222>/);
});
