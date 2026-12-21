import { previousDateKey } from "./daily_clock";
import { gameKey, PRACTICE_CHANNEL_ID } from "./channels";
import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Logger } from "tslog";
import type { SavedGame } from "./game";

import { configuration } from "./configuration";

type SqlParameter = string | number | bigint | null;

interface SqlStatement {
    run(...parameters: SqlParameter[]): unknown;
    get(...parameters: SqlParameter[]): Record<string, unknown> | undefined;
    all(...parameters: SqlParameter[]): Array<Record<string, unknown>>;
}

interface SqliteDatabase {
    exec(sql: string): void;
    prepare(sql: string): SqlStatement;
    close(): void;
}

const { DatabaseSync } = require("node:sqlite") as {
    DatabaseSync: new (filename: string) => SqliteDatabase;
};

export type PlayerOutcome = "win" | "shared_solve" | "not_solved";
export type PlayerGameType = "daily" | "practice";

export interface DailyKing {
    day: string;
    player: string;
    score: number;
    announced: number;
    sending: number | null;
    target: string | null;
    applied: number;
}

export interface PlayerGameRecord {
    played_at: string;
    game_type: PlayerGameType;
    outcome: PlayerOutcome;
    end_reason: string;
    guesses: number;
    total_guesses: number;
}

export class PlayerHistory {
    private readonly database: SqliteDatabase;
    private readonly insertRecord: SqlStatement;
    private readonly findRecords: SqlStatement;

    constructor(logger: Logger) {
        const folder = configuration.backup?.folder ?? "./backup";
        fs.mkdirSync(folder, { recursive: true });
        this.database = new DatabaseSync(path.join(folder, "player-history.sqlite"));
        this.database.exec(`
            PRAGMA journal_mode = WAL;
            CREATE TABLE IF NOT EXISTS active_games (
                channel_id TEXT PRIMARY KEY,
                snapshot TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS player_game_results (
                game_id TEXT NOT NULL,
                player_id TEXT NOT NULL,
                played_at TEXT NOT NULL,
                game_type TEXT NOT NULL CHECK (game_type IN ('daily', 'practice')),
                outcome TEXT NOT NULL CHECK (outcome IN ('win', 'shared_solve', 'not_solved')),
                end_reason TEXT NOT NULL,
                guesses INTEGER NOT NULL CHECK (guesses >= 0),
                total_guesses INTEGER NOT NULL CHECK (total_guesses >= 0),
                PRIMARY KEY (game_id, player_id)
            );
            CREATE INDEX IF NOT EXISTS player_game_results_by_player
                ON player_game_results (player_id, played_at);
            CREATE TABLE IF NOT EXISTS excluded_daily_results (
                game_id TEXT NOT NULL,
                player_id TEXT NOT NULL,
                PRIMARY KEY (game_id, player_id)
            );
            CREATE TABLE IF NOT EXISTS disabled_reminders (player TEXT PRIMARY KEY);
            CREATE TABLE IF NOT EXISTS daily_threads (
                player TEXT PRIMARY KEY, thread TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS daily_kings (
                day TEXT NOT NULL,
                player TEXT NOT NULL,
                score INTEGER NOT NULL,
                announced INTEGER NOT NULL DEFAULT 0,
                sending INTEGER,
                target TEXT,
                applied INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, player)
            );
        `);
        // Move both shared and per-player snapshots without resetting their timers.
        this.database.prepare(`
            UPDATE active_games
            SET channel_id = ? || ':' || json_extract(snapshot, '$.owner'),
                snapshot = json_set(snapshot, '$.channelId', ?)
            WHERE json_extract(snapshot, '$.channelId') = '1578773030585507941'
               OR channel_id = ?
        `).run(PRACTICE_CHANNEL_ID, PRACTICE_CHANNEL_ID, PRACTICE_CHANNEL_ID);
        const columns = this.database.prepare("PRAGMA table_info(player_game_results)").all();
        if (!columns.some(column => column.name === "puzzle_date")) {
            this.database.exec("ALTER TABLE player_game_results ADD COLUMN puzzle_date TEXT");
        }
        this.insertRecord = this.database.prepare(`
            INSERT OR IGNORE INTO player_game_results
                (game_id, player_id, played_at, game_type, outcome, end_reason, guesses, total_guesses, puzzle_date)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        this.findRecords = this.database.prepare(`
            SELECT played_at, game_type, outcome, end_reason, guesses, total_guesses
            FROM player_game_results AS r
            WHERE player_id = ?
              AND NOT EXISTS (SELECT 1 FROM excluded_daily_results e
                  WHERE e.game_id = r.game_id AND e.player_id = r.player_id)
            ORDER BY played_at ASC
        `);
        logger.info("Player history database ready");
    }

    // The pre-NLT seed for this date was さんする. Finished games store
    // puzzle_date, not the answer. Never repeat this migration on replays.
    resetSansuru(folder: string): string[] {
        const db = this.database;
        const day = "2026-12-19";
        const stats = path.join(folder, "daily-distribution.json");
        function write(file: string, value: unknown) {
            fs.writeFileSync(file + ".tmp", JSON.stringify(value, null, 2));
            fs.renameSync(file + ".tmp", file);
        }
        db.exec("BEGIN IMMEDIATE");
        try {
            db.exec("CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY)");
            if (db.prepare("SELECT 1 FROM migrations WHERE name = 'sansuru-20261219'").get()) {
                db.exec("COMMIT");
                return [];
            }
            const distribution = fs.existsSync(stats) ? JSON.parse(fs.readFileSync(stats, "utf8")) : {};
            const completed: string[] = distribution[day]?.completedUserIds ?? [];
            if (this.activeGames().some(g => g.dailyDate === day && g.word.word !== "さんする")) {
                throw new Error("Unexpected December 19 puzzle, refusing mixed reset");
            }
            // Older deployments did not persist puzzle_date. Only associate
            // undated rows with a confirmed completion, excluding midnight timeouts.
            const identify = db.prepare(`
                UPDATE player_game_results SET puzzle_date = ?
                WHERE game_type = 'daily' AND puzzle_date IS NULL AND player_id = ?
                  AND date(played_at, '+9 hours') = ? AND end_reason <> 'タイムアウト'
            `);
            for (const player of completed) identify.run(day, player, day);
            db.exec(`
                DELETE FROM excluded_daily_results WHERE game_id IN (
                    SELECT game_id FROM player_game_results
                    WHERE game_type = 'daily' AND puzzle_date = '2026-12-19'
                );
                DELETE FROM player_game_results WHERE game_type = 'daily' AND puzzle_date = '2026-12-19';
                DELETE FROM active_games WHERE json_extract(snapshot, '$.dailyDate') = '2026-12-19'
                    AND json_extract(snapshot, '$.word.word') = 'さんする';
                DELETE FROM daily_kings WHERE day = '2026-12-19';
                INSERT INTO migrations VALUES ('sansuru-20261219');
            `);
            if (distribution[day]) {
                delete distribution[day];
                write(stats, distribution);
            }
            db.exec("COMMIT");
            return completed;
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    saveActive(game: SavedGame): void {
        this.database.prepare(
            "INSERT OR REPLACE INTO active_games (channel_id, snapshot) VALUES (?, ?)",
        ).run(gameKey(game.channelId, game.owner), JSON.stringify(game));
    }

    activeGames(): SavedGame[] {
        return this.database.prepare("SELECT snapshot FROM active_games").all()
            .map(row => JSON.parse(String(row.snapshot)) as SavedGame);
    }

    removeActive(channel: string): void {
        this.database.prepare("DELETE FROM active_games WHERE channel_id = ?").run(channel);
    }

    recordGame(
        playerIds: string[],
        winnerId: string | undefined,
        gameType: PlayerGameType,
        endReason: string,
        guessCounts: Map<string, number>,
        totalGuesses: number,
        channelId?: string,
        puzzleDate?: string,
    ): void {
        const gameId = randomUUID();
        const playedAt = new Date().toISOString();
        this.database.exec("BEGIN");
        try {
            for (const playerId of new Set(playerIds)) {
                const outcome: PlayerOutcome =
                    winnerId === playerId
                        ? "win"
                        : winnerId
                          ? "shared_solve"
                          : "not_solved";
                this.insertRecord.run(
                    gameId,
                    playerId,
                    playedAt,
                    gameType,
                    outcome,
                    endReason,
                    guessCounts.get(playerId) ?? 0,
                    totalGuesses,
                    puzzleDate ?? null,
                );
            }
            // A completed game must never be restored after a restart.
            if (channelId) this.removeActive(channelId);
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    // Freeze all ties together before making any Discord requests.
    setReminders(player: string, enabled: boolean) {
        this.database.prepare(enabled
            ? "DELETE FROM disabled_reminders WHERE player = ?"
            : "INSERT OR IGNORE INTO disabled_reminders (player) VALUES (?)").run(player);
    }

    remindersDisabled(player: string) {
        return !!this.database.prepare("SELECT 1 FROM disabled_reminders WHERE player = ?").get(player);
    }

    threadFor(player: string): string | undefined {
        return this.database.prepare("SELECT thread FROM daily_threads WHERE player = ?")
            .get(player)?.thread as string | undefined;
    }

    rememberThread(player: string, thread: string): void {
        this.database.prepare("INSERT OR REPLACE INTO daily_threads VALUES (?, ?)").run(player, thread);
    }

    dailyThreads() {
        return this.database.prepare("SELECT * FROM daily_threads").all() as {player: string; thread: string}[];
    }

    kingRoles() {
        return this.database.prepare(`
            SELECT player, MAX(day) = (SELECT MAX(day) FROM daily_kings) AS reigning
            FROM daily_kings GROUP BY player
        `).all() as {player: string; reigning: number}[];
    }

    selectDailyKings(today: string): void {
        this.database.prepare(`
            WITH wins AS (
                SELECT date(played_at, '+9 hours') AS day, player_id, total_guesses AS score
                FROM player_game_results r
                WHERE game_type = 'daily' AND outcome = 'win' AND total_guesses BETWEEN 1 AND 12
                  AND date(played_at, '+9 hours') >= '2026-12-19'
                  AND date(played_at, '+9 hours') < ?
                  AND NOT EXISTS (SELECT 1 FROM excluded_daily_results e
                      WHERE e.player_id = r.player_id AND e.game_id = r.game_id)
            ), ranked AS (
                SELECT *, MIN(score) OVER (PARTITION BY day) AS best FROM wins
            )
            INSERT OR IGNORE INTO daily_kings (day, player, score)
            SELECT day, player_id, score FROM ranked r
            WHERE score = best AND NOT EXISTS (SELECT 1 FROM daily_kings k WHERE k.day = r.day)
        `).run(today);
    }

    dailyPlayStreak(player: string, day: string): number {
        // Older records only have a finish time. Daily timeouts occur after midnight.
        const days = this.database.prepare(`
            SELECT DISTINCT COALESCE(puzzle_date,
                date(played_at, '+9 hours', CASE WHEN end_reason = 'タイムアウト'
                     THEN '-1 day' ELSE '0 days' END)) AS played
            FROM player_game_results r
            WHERE player_id = ? AND game_type = 'daily' AND guesses > 0
              AND NOT EXISTS (SELECT 1 FROM excluded_daily_results e
                  WHERE e.player_id = r.player_id AND e.game_id = r.game_id)
            ORDER BY played DESC
        `).all(player);
        let streak = 0;
        for (const row of days) {
            const played = String(row.played);
            if (played > day) continue;
            if (played !== day) break;
            streak++;
            day = previousDateKey(day);
        }
        return streak;
    }

    dailyRunnersUp(day: string) {
        return this.database.prepare(`
            WITH best AS (
                SELECT player_id AS player, MIN(total_guesses) AS score
                FROM player_game_results r
                WHERE game_type = 'daily' AND outcome = 'win' AND total_guesses BETWEEN 1 AND 12
                  AND date(played_at, '+9 hours') = ?
                  AND NOT EXISTS (SELECT 1 FROM excluded_daily_results e
                      WHERE e.player_id = r.player_id AND e.game_id = r.game_id)
                GROUP BY player_id
            ), ranked AS (
                SELECT *, DENSE_RANK() OVER (ORDER BY score) AS place FROM best
            )
            SELECT * FROM ranked WHERE place IN (2, 3) ORDER BY place, player
        `).all(day) as { player: string; score: number; place: number }[];
    }

    kingStreaks(day: string): { player: string; streak: number; winner: number; prior: number }[] {
        // Start at each winner's latest title on this day or the previous JST day.
        return this.database.prepare(`
            WITH RECURSIVE run(player, last_day, day) AS (
                SELECT player, MAX(day), MAX(day) FROM daily_kings
                WHERE day BETWEEN date(?, '-1 day') AND ? GROUP BY player
                UNION ALL
                SELECT k.player, r.last_day, k.day FROM run r
                JOIN daily_kings k ON k.player = r.player AND k.day = date(r.day, '-1 day')
            )
            SELECT player, COUNT(*) AS streak, last_day = ? AS winner,
                   EXISTS (SELECT 1 FROM daily_kings k
                           WHERE k.player = run.player AND k.day < run.last_day) AS prior
            FROM run GROUP BY player, last_day ORDER BY winner DESC, player
        `).all(day, day, day) as unknown as { player: string; streak: number; winner: number; prior: number }[];
    }

    pendingKings(): DailyKing[] {
        return this.database.prepare(`
            SELECT * FROM daily_kings WHERE announced = 0 OR applied = 0 ORDER BY day, player
        `).all() as unknown as DailyKing[];
    }

    saveKings(kings: DailyKing[]): void {
        const update = this.database.prepare(`
            UPDATE daily_kings SET announced = ?, sending = ?, target = ?, applied = ?
            WHERE day = ? AND player = ?
        `);
        this.database.exec("BEGIN");
        try {
            for (const k of kings) {
                update.run(k.announced, k.sending, k.target, k.applied, k.day, k.player);
            }
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    getPlayerRecords(playerId: string): PlayerGameRecord[] {
        return this.findRecords.all(playerId) as unknown as PlayerGameRecord[];
    }

    dailyCandidates(player: string, date: string | null, restore: boolean) {
        return this.database.prepare(`
            SELECT r.game_id, datetime(r.played_at, '+9 hours') AS jst,
                   r.end_reason, r.guesses
            FROM player_game_results r
            LEFT JOIN excluded_daily_results e USING (game_id, player_id)
            WHERE r.player_id = ? AND r.game_type = 'daily'
              AND (e.game_id IS NOT NULL) = ?
              AND (? IS NULL OR date(r.played_at, '+9 hours') = ?)
            ORDER BY r.played_at DESC LIMIT 5
        `).all(player, Number(restore), date, date) as unknown as {
            game_id: string; jst: string; end_reason: string; guesses: number;
        }[];
    }

    setDailyExcluded(player: string, game: string, excluded: boolean): boolean {
        const sql = excluded
            ? `INSERT OR IGNORE INTO excluded_daily_results (player_id, game_id)
               SELECT player_id, game_id FROM player_game_results
               WHERE player_id = ? AND game_id = ? AND game_type = 'daily'`
            : "DELETE FROM excluded_daily_results WHERE player_id = ? AND game_id = ?";
        const result = this.database.prepare(sql).run(player, game) as { changes: number };
        return result.changes === 1;
    }

    close(): void {
        this.database.close();
    }
}
