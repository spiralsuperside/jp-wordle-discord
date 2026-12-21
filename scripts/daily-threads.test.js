const test = require("node:test");
const assert = require("node:assert/strict");
const { DailyThreads } = require("../dist/src/daily_threads");
const { StatsTracker } = require("../dist/src/stats_tracker");
const { DAILY_PUZZLE_CHANNEL_ID, DAILY_THREAD_ROLE_ID } = require("../dist/src/channels");

test("backfill, admin opt-out and 22:00 JST reminders across restart", async t => {
    t.mock.timers.enable({apis:["Date"], now:Date.parse("2026-12-19T12:59Z")});
    const roles = new Set();
    const sent = [];
    const saved = new Map();
    const stats = Object.assign(Object.create(StatsTracker.prototype), {
        dailyStats: {"2026-12-19": {startedUserIds:["2","3"], completedUserIds:["3"]}},
        storeDailyStats() {},
        playerHistory: {
            remindersDisabled: id => id === "4",
            threadFor: id => saved.get(id),
            rememberThread: (id, thread) => saved.set(id, thread),
            dailyThreads: () => Array.from(saved, ([player, thread]) => ({ player, thread })),
        },
    });
    const all = new Map();
    const client = {user:{id:"bot"}, channels:{fetch: async id => all.get(id)}};
    const parent = {type:"GUILD_TEXT", id: DAILY_PUZZLE_CHANNEL_ID, client, threads:{
        fetchActive: async () => ({threads:new Map()}),
        fetchArchived: async () => ({threads:all}),
    }};
    all.set(parent.id, parent);
    for (const player of ["1","2","3","4"]) {
        const id = "thread"+player;
        all.set(id, {
            id, type:"GUILD_PRIVATE_THREAD", archived:true, parentId:parent.id,
            name:"12/18 | name", ownerId:"bot",
            members:{fetch: async () => new Set(["bot",player])},
            guild:{members:{fetch:async ({user}) => ({user:{bot:false},roles:{
                cache:{has: role => role === DAILY_THREAD_ROLE_ID && roles.has(user)},
                add: async role => {assert.equal(role, DAILY_THREAD_ROLE_ID); roles.add(user)},
            }})}},
            async setArchived(value) {this.archived=value},
            async send(payload) {assert.equal(this.archived,false); sent.push([player,payload])},
        });
    }
    const service = () => new DailyThreads(client, stats, {warn: (...args) => {throw args.at(-1)}});
    await service().tick();
    assert.equal(roles.size,4);
    assert.equal(sent.length,0);
    roles.delete("1");
    t.mock.timers.tick(60000);
    await service().tick();
    t.mock.timers.tick(3600000);
    await service().tick();
    assert.deepEqual(sent.map(([p]) => p),["1","2"]);
    assert.match(sent[0][1].content, /<@1>.*2時間/);
    assert.equal(sent[0][1].components[0].components[0].customId,"daily-reminder:2026-12-19:1");
    assert.deepEqual(sent[1][1].components,[]);
    assert.match(sent[1][1].content, /<@2>/);
});

test("results remain private when the old completion role had access", async () => {
    const edits = new Map();
    const channel = {
        guild: {roles: {everyone: {id:"everyone"}}},
        permissionOverwrites: {
            cache: new Map([[DAILY_THREAD_ROLE_ID, {
                id: DAILY_THREAD_ROLE_ID, allow: {has: () => true},
            }]]),
            edit: async (id, permissions) => edits.set(id, permissions),
        },
    };
    const stats = Object.assign(Object.create(StatsTracker.prototype), {channel, botUserId:"bot"});
    await stats.configureResultsAccess();
    assert.equal(edits.get("everyone").VIEW_CHANNEL, false);
    assert.equal(edits.get(DAILY_THREAD_ROLE_ID).VIEW_CHANNEL, false);
    assert.equal(edits.get("bot").VIEW_CHANNEL, true);
});

test("inactive days double after day two, cap at 32-day intervals and reset on start", () => {
    const date = n => new Date(Date.UTC(2026, 11, 30 + n)).toISOString().slice(0, 10);
    const stats = Object.assign(Object.create(StatsTracker.prototype), {
        dailyStats: {}, storeDailyStats() {},
    });
    stats.registerDailyStart(date(0), "returning");
    const sent = [];
    for (let n = 1; n <= 97; n++) {
        const state = stats.reminderState(date(n), "returning");
        assert.equal(stats.reminderState(date(n), "unknown"), state);
        if (state === "new") {
            sent.push(n);
            for (const id of ["returning", "unknown"]) stats.markReminded(date(n), id);
        }
    }
    assert.deepEqual(sent, [1, 2, 4, 8, 16, 32, 64, 96]);
    stats.registerDailyStart(date(97), "returning");
    assert.equal(stats.reminderState(date(97), "returning"), "playing");
    assert.equal(stats.reminderState(date(98), "returning"), "new");
    assert.equal(stats.reminderState(date(99), "returning"), "new");
    assert.equal(stats.reminderState(date(100), "returning"), "skip");
});

test("only results-channel admins can change persistent reminder settings", async t => {
    const { configuration } = require("../dist/src/configuration");
    const { PlayerHistory } = require("../dist/src/player_history");
    const { GAME_RESULTS_CHANNEL_ID } = require("../dist/src/channels");
    const fs = require("node:fs");
    const folder = fs.mkdtempSync(require("node:path").join(require("node:os").tmpdir(), "reminders-"));
    const original = configuration.backup;
    configuration.backup = { folder };
    const stats = {playerHistory: new PlayerHistory({info() {}})};
    t.after(() => {
        stats.playerHistory.close();
        configuration.backup = original;
        fs.rmSync(folder, {recursive:true, force:true});
    });
    const service = new DailyThreads({}, stats, {});
    const id = "123456789012345678";
    const replies = [];
    const run = (content, admin = true, channelId = GAME_RESULTS_CHANNEL_ID) =>
        service.manageReminders({content, channelId, author:{bot:false},
            member:{permissions:{has: key => admin && key === "ADMINISTRATOR"}},
            reply: text => replies.push(text)});
    await run("!reminderoff " + id, false);
    await run("!reminderoff " + id, true, "public");
    assert.equal(replies.length, 0);
    await run("!reminderoff " + id + " extra");
    assert.match(replies[0], /Usage/);
    assert.equal(stats.playerHistory.remindersDisabled(id), false);
    await run("!reminderoff <@" + id + ">");
    stats.playerHistory.close();
    stats.playerHistory = new PlayerHistory({info() {}});
    stats.playerHistory.rememberThread(id, "new");
    assert.equal(stats.playerHistory.remindersDisabled(id), true);
    await run("!reminderon " + id);
    assert.equal(stats.playerHistory.remindersDisabled(id), false);
});
