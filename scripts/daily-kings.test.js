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
    const add = db.prepare("INSERT INTO player_game_results VALUES (?,?,?,?,?,?,?,?,NULL)");
    function result(key, player, time, score, mode = "daily", outcome = "win") {
        add.run(key, player, time, mode, outcome, "", score, score);
    }
    const start = "2026-12-18T15:00:00.000Z";
    result("old", "0", "2026-12-18T14:59:59.999Z", 1);
    result("a", "1", start, 3);
    result("b", "2", "2026-12-19T14:59:59.999Z", 3);
    result("c", "3", start, 4);
    result("c2", "7", start, 4);
    result("c3", "8", start, 5);
    result("c4", "9", start, 6);
    result("former", "2", "2026-12-19T16:00:00Z", 3);
    result("d", "4", start, 1, "practice");
    result("e", "5", start, 1, "daily", "not_solved");
    result("f", "6", start, 2);
    history.setDailyExcluded("6", "f", true);
    result("g", "1", "2026-12-19T15:00:00.000Z", 2);
    for (let day = 13; day <= 18; day++) {
        result("before" + day, "1", `2026-12-${day}T00:00:00Z`, 6, "daily", "not_solved");
        result("also" + day, "2", `2026-12-${day}T00:00:00Z`, 6, "daily", "not_solved");
    }
    history.setDailyExcluded("2", "also13", true);
    result("practice", "2", "2026-12-13T00:00:00Z", 4, "practice");
    const names = {1: "花 📸 7 ★", 2: "松 🈂️9★"};
    const posts = [];
    const holders = new Set();
    const channel = {
        type: "GUILD_TEXT", client: { user: { id: "bot" } },
        messages: { fetch: async () => posts },
        send: async payload => {
            posts.push({ ...payload, author: { id: "bot" } });
            if (posts.length === 1) throw Error("response lost after send");
        },
        guild: { members: { fetch: async ({user}) => ({
            roles: {
                cache: { has: id => id === "1583862545230467232" && holders.has(user) },
                add: async id => { assert.equal(id, "1583862545230467232"); holders.add(user); },
                remove: async id => { assert.equal(id, "1583862545230467232"); holders.delete(user); },
            },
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
    let kings = new DailyKings(history, log, day => day === "2026-12-19" ? "あさがお" : "あいうえ");
    await kings.publish(source, "2026-12-19");
    assert.equal(posts.length, 0);
    await Promise.all([kings.publish(source,"2026-12-20"), kings.publish(source,"2026-12-20")]);
    assert.equal(posts.length, 1);
    assert.match(posts[0].content, /答えは .*あさがお/);
    assert.deepEqual([...holders], ["1","2"]);
    assert.deepEqual(posts[0].allowedMentions.users, ["1","2","3","7","8"]);
    assert.match(posts[0].content, /🥈 2位（4\/12） <@3>さん/);
    assert.match(posts[0].content, /🥈 2位（4\/12） <@7>さん/);
    assert.match(posts[0].content, /🥉 3位（5\/12） <@8>さん/);
    assert.doesNotMatch(posts[0].content, /<@9>/);
    assert.match(posts[0].content, /12月19日の「ことばの王様」.*3\/12/s);
    assert.match(posts[0].content, /<@1>さん（✨ 初戴冠！ 📅 7日連続挑戦）.*<@2>さん（✨ 初戴冠！）/s);
    assert.doesNotMatch(posts[0].content, /拍手/);
    assert.deepEqual(names, {1:"花 🈂️1★ 📸7★",2:"松 🈂️10★"});
    assert.equal(errors.length, 2);
    history.close();
    history = new PlayerHistory(log);
    kings = new DailyKings(history, log, day => day === "2026-12-19" ? "あさがお" : "あいうえ");
    await kings.publish(source, "2026-12-20");
    assert.equal(posts.length, 1);
    assert.equal(names[1], "花 🈂️1★ 📸7★");
    assert.deepEqual(history.pendingKings(), []);
    await kings.publish(source, "2026-12-21");
    assert.equal(posts.length, 2);
    assert.deepEqual([...holders], ["1"]);
    assert.equal(names[1], "花 🈂️2★ 📸7★");
    assert.equal(errors.length, 2);
    assert.match(posts[1].content, /<@1>さん（🔥 王様2日連続 📅 8日連続挑戦）/);
    assert.equal(posts[1].content.split("<@2>").length, 2);
    assert.match(posts[1].content, /🥈 2位（3\/12） 昨日の王様<@2>さんに拍手/);
    assert.deepEqual(posts[1].allowedMentions.users, ["1", "2"]);
    assert.equal(names[2], "松 🈂️10★");
    result("h", "2", "2026-12-21T00:00:00.000Z", 4);
    await kings.publish(source, "2026-12-22");
    assert.match(posts[2].content, /<@2>さん（王座奪還！ 📅 8日連続挑戦）/);
    assert.match(posts[2].content, /昨日まで2日間、王座を守った<@1>/);
    assert.deepEqual([...holders], ["2"]);
    assert.deepEqual(posts[2].allowedMentions.users, ["2","1"]);
    await kings.publish(source, "2026-12-23");
    assert.equal(posts.length, 3);
    result("i", "2", "2026-12-23T00:00:00.000Z", 3);
    await kings.publish(source, "2026-12-24");
    assert.match(posts[3].content, /<@2>さん（王座奪還！）/);
    assert.doesNotMatch(posts[3].content, /拍手/);
});
