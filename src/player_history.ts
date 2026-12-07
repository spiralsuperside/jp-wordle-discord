import { randomUUID } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { Logger } from "tslog";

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
        `);
        this.insertRecord = this.database.prepare(`
            INSERT OR IGNORE INTO player_game_results
                (game_id, player_id, played_at, game_type, outcome, end_reason, guesses, total_guesses)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        this.findRecords = this.database.prepare(`
            SELECT played_at, game_type, outcome, end_reason, guesses, total_guesses
            FROM player_game_results
            WHERE player_id = ?
            ORDER BY played_at ASC
        `);
        logger.info("Player history database ready");
    }

    recordGame(
        playerIds: string[],
        winnerId: string | undefined,
        gameType: PlayerGameType,
        endReason: string,
        guessCounts: Map<string, number>,
        totalGuesses: number,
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
            this.database.exec("COMMIT");
        } catch (error) {
            this.database.exec("ROLLBACK");
            throw error;
        }
    }

    getPlayerRecords(playerId: string): PlayerGameRecord[] {
        return this.findRecords.all(playerId) as unknown as PlayerGameRecord[];
    }

    close(): void {
        this.database.close();
    }
}
