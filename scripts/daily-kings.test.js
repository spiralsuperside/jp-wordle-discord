const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { DatabaseSync } = require("node:sqlite");
const { configuration } = require("../dist/src/configuration");
const { PlayerHistory } = require("../dist/src/player_history");
const { DailyKings, kingNickname } = require("../dist/src/daily_kings");

test("nickname placement, spacing, and repeated stars", () => {
    for (const [input, expected] of [
        ["花 📸 7 ★", "花 🈂️1★ 📸7★"],
        ["📸 12 ★ 花", "🈂️1★ 📸12★ 花"],
        ["花 ♨️", "花 🈂️1★ ♨️"],
        ["花", "花 🈂️1★"],
        ["花 ♨ 📸7★", "花 ♨ 🈂️1★ 📸7★"],
        ["花 🈂️99★ 📸 7 ★", "花 🈂️100★ 📸7★"],
        ["🈂9★ 花", "🈂️10★ 花"],
        ["花 🈂️9007199254740999★", "花 🈂️9007199254741000★"],
    ]) assert.equal(kingNickname(input), expected);
});

test("JST cutoff, ties, exclusions, retries and consecutive wins", async t => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), "kings-"));
    configuration.backup = { folder };
    const errors = [];
    const log = { info() {}, warn(...args) { errors.push(args); } };
    let history = new PlayerHistory(log);
    const file = path.join(folder, "player-history.sqlite");
    const db = new DatabaseSync(file);
    t.after(() => {
        db.close();
        history.close();
        fs.unlinkSync(file);
        fs.rmdirSync(folder);
    });
    const add = db.prepare("INSERT INTO player_game_results VALUES (?,?,?,?,?,?,?,?)");
    function result(key, player, time, score, mode = "daily", outcome = "win") {
        add.run(key, player, time, mode, outcome, "", score, score);
    }
    const start = "2026-12-18T15:00:00.000Z";
    result("old", "0", "2026-12-18T14:59:59.999Z", 1);
    result("a", "1", start, 3);
    result("b", "2", "2026-12-19T14:59:59.999Z", 3);
    result("c", "3", start, 4);
    result("d", "4", start, 1, "practice");
    result("e", "5", start, 1, "daily", "not_solved");
    result("f", "6", start, 2);
    history.setDailyExcluded("6", "f", true);
    result("g", "1", "2026-12-19T15:00:00.000Z", 2);
    const names = {1: "花 📸 7 ★", 2: "松 🈂️9★"};
    const posts = [];
    const channel = {
        type: "GUILD_TEXT", client: { user: { id: "bot" } },
        messages: { fetch: async () => posts },
        send: async payload => {
            posts.push({ ...payload, author: { id: "bot" } });
            if (posts.length === 1) throw Error("response lost after send");
        },
        guild: { members: { fetch: async ({user}) => ({
            displayName: names[user],
            setNickname: async name => {
                names[user] = name;
                if (user === "1" && posts.length === 1) throw Error("response lost after edit");
            }
        }) } }
    };
    const source = {client:{channels:{fetch: async id => {
        assert.equal(id, "1336760265013723146");
        return channel;
    }}}};
    let kings = new DailyKings(history, log);
    await kings.publish(source, "2026-12-19");
    assert.equal(posts.length, 0);
    await Promise.all([kings.publish(source,"2026-12-20"), kings.publish(source,"2026-12-20")]);
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0].allowedMentions.users, ["1","2"]);
    assert.match(posts[0].content, /12月19日の「ことばの王様」.*<@1>.*<@2>.*\n.*3\/12/);
    assert.deepEqual(names, {1:"花 🈂️1★ 📸7★",2:"松 🈂️10★"});
    assert.equal(errors.length, 2);
    history.close();
    history = new PlayerHistory(log);
    kings = new DailyKings(history, log);
    await kings.publish(source, "2026-12-20");
    assert.equal(posts.length, 1);
    assert.equal(names[1], "花 🈂️1★ 📸7★");
    assert.deepEqual(history.pendingKings(), []);
    await kings.publish(source, "2026-12-21");
    assert.equal(posts.length, 2);
    assert.equal(names[1], "花 🈂️2★ 📸7★");
    assert.equal(errors.length, 2);
    await kings.publish(source, "2026-12-22");
    assert.equal(posts.length, 2);
});
