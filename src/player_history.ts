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
        `);
        // Move both shared and per-player snapshots without resetting their timers.
        this.database.prepare(`
            UPDATE active_games
            SET channel_id = ? || ':' || json_extract(snapshot, '$.owner'),
                snapshot = json_set(snapshot, '$.channelId', ?)
            WHERE json_extract(snapshot, '$.channelId') = '1578773030585507941'
               OR channel_id = ?
        `).run(PRACTICE_CHANNEL_ID, PRACTICE_CHANNEL_ID, PRACTICE_CHANNEL_ID);
        this.insertRecord = this.database.prepare(`
            INSERT OR IGNORE INTO player_game_results
                (game_id, player_id, played_at, game_type, outcome, end_reason, guesses, total_guesses)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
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
