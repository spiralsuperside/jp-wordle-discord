const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { configuration } = require("../dist/src/configuration");
const { PlayerHistory } = require("../dist/src/player_history");
const { ListIdentifier, ListManager } = require("../dist/src/list_manager");
const day = "2026-12-19";
const log = { info() {}, debug() {} };

test("NLT pool and December 19 replacement", () => {
    const lists = new ListManager(log);
    lists.load();
    const answer = name => lists.wordForSeed(new ListIdentifier("jp", name), 4, day).word;
    assert.equal(answer("Kotobade"), "さんする");
    assert.notEqual(answer("NLT"), "さんする");
    const pool = new Set(require("../lists/jp/NLT.json").words.map(w => w.word));
    assert.equal(pool.size, 5221);
    for (const word of pool) assert.match(word, /^[ぁ-ゖー]{4}$/);
    for (const {word} of require("../lists/jp/Kotobade_valid.json").words) pool.add(word);
    assert.equal(pool.size, 36197);
});

test("reset only the old daily, retaining practice, prior days and replays", t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "nlt-"));
    const original = configuration.backup;
    configuration.backup = { folder };
    const history = new PlayerHistory(log);
    const db = new DatabaseSync(path.join(folder, "player-history.sqlite"));
    t.after(() => {
        db.close();
        history.close();
        configuration.backup = original;
        fs.rmSync(folder, { recursive: true });
    });
    const file = path.join(folder, "daily-distribution.json");
    const old = { startedUserIds: ["a", "b"], completedUserIds: ["a"] };
    fs.writeFileSync(file, JSON.stringify({ [day]: old, "2026-12-18": old }));
    const record = date => history.recordGame(["a"], "a", date ? "daily" : "practice",
        "正解", new Map([["a", 1]]), 1, undefined, date);
    record(day);
    record("2026-12-18");
    record();
    history.saveActive({channelId:"1", owner:"b", dailyDate:day, word:{word:"さんする"}});
    history.saveActive({channelId:"2", owner:"a", word:{word:"さんする"}});
    db.exec("INSERT INTO excluded_daily_results SELECT game_id, player_id FROM player_game_results WHERE puzzle_date='2026-12-19'");
    assert.deepEqual(history.resetSansuru(folder), ["a"]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file)), {"2026-12-18": old});
    assert.deepEqual(history.activeGames().map(g => g.channelId), ["2"]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM excluded_daily_results").get().n, 0);
    const dates = () => db.prepare("SELECT puzzle_date FROM player_game_results ORDER BY puzzle_date").all().map(r => r.puzzle_date);
    assert.deepEqual(dates(), [null, "2026-12-18"]);
    record(day);
    fs.writeFileSync(file, JSON.stringify({ [day]: old }));
    assert.deepEqual(history.resetSansuru(folder), []);
    assert.deepEqual(dates(), [null, "2026-12-18", day]);
    assert.deepEqual(JSON.parse(fs.readFileSync(file))[day], old);
});
