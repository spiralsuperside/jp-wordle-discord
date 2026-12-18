import {
    Snowflake,
    TextBasedChannel,
    TextChannel,
    ThreadChannel,
} from "discord.js";
import { Logger } from "tslog";

import { CommandParser } from "./commands";
import { CharResult, Result, State } from "./interfaces";
import {
    LengthRange,
    ListIdentifier,
    ListManager,
    WordWithDetails,
} from "./list_manager.js";
import { Messages, RevealReason } from "./messages";
import { Basic as Renderer } from "./renderer";
import { SettingsDb } from "./settings_db";
import { GameResult, StatsTracker } from "./stats_tracker";
import { evaluateGuess, normalizeKana } from "./kotobade_engine";
import { gameKey, PRACTICE_CHANNEL_ID } from "./channels";
import { millisecondsUntilJapanMidnight, japanDateKey } from "./daily_clock";

const MAX_INACTIVE_TIME = 180000;
export const PRACTICE_IDLE_MINUTES = 30;
export const PRACTICE_TURN_MINUTES = 10;

export enum Mode {
    Turns = "turns",
    Free = "free",
}

/// Serialized type, must not have non-static functions!
export class Options {
    mode = Mode.Free;
    checkWords = true;
    turnTimeout = 60000;
    maxAttempts? = 12;
    language = "jp";
    listIdentifier?: ListIdentifier;
    lengthRange: LengthRange = new LengthRange(4, 4);
    useThreads = false;
    reportStats = true;
}

export interface SavedGame {
    lastMessageId?: Snowflake;
    channelId: Snowflake;
    dailyDate?: string;
    word: WordWithDetails;
    owner: Snowflake;
    originalOwner: boolean;
    players: Snowflake[];
    playerIndex: number;
    mode: Mode;
    participants: Snowflake[];
    counts: [Snowflake, number][];
    rows: CharResult[][];
    attempts: number;
    idleUntil: number;
    turnUntil?: number;
}

export class Game {
    private lastMessageId?: Snowflake;

    acceptMessage(id: Snowflake): boolean {
        if (this.lastMessageId && BigInt(id) <= BigInt(this.lastMessageId)) return false;
        this.lastMessageId = id;
        return true;
    }
    private idleUntil = 0;
    private turnUntil?: number;
    private readonly settingsDb: SettingsDb;
    private readonly listManager: ListManager;
    private readonly commandParser: CommandParser;
    private readonly logger: Logger;
    private readonly channel: TextBasedChannel;
    private readonly messages: Messages;
    private readonly tracker: StatsTracker;

    private options: Options;
    private originalOwner = true;
    private state: State;
    private guessCount = 0;

    private players: Snowflake[];
    private readonly contributors = new Set<Snowflake>();
    private readonly roundParticipants = new Set<Snowflake>();
    private readonly playerGuessCounts = new Map<Snowflake, number>();
    private owner: Snowflake;
    private playerIndex = 0;
    private inactiveTimeout!: ReturnType<typeof setTimeout>;
    private turnTimeout?: ReturnType<typeof setTimeout> = undefined;

    private word?: WordWithDetails = undefined;
    private dailyPuzzleDate?: string;
    private readonly guessRows: CharResult[][] = [];

    constructor(
        logger: Logger,
        player: Snowflake,
        channel: TextBasedChannel,
        commandParser: CommandParser,
        listManager: ListManager,
        renderer: Renderer,
        settingsDb: SettingsDb,
        options: Options,
        tracker: StatsTracker,
        players: Snowflake[] = [player],
        dailyPuzzleDate?: string,
        saved?: SavedGame,
        private readonly releasePractice?: () => void,
    ) {
        this.logger = logger;
        this.state = State.Setup;
        this.channel = channel;
        this.dailyPuzzleDate = dailyPuzzleDate;
        this.commandParser = commandParser;
        this.owner = player;
        this.players = players;

        this.settingsDb = settingsDb;

        this.options = options;
        // Keep the Japanese rules fixed even when settings from an older bot build exist.
        this.options.language = "jp";
        this.options.listIdentifier = new ListIdentifier("jp", "Kotobade");
        this.options.lengthRange = new LengthRange(4, 4);
        this.options.maxAttempts = 12;
        this.options.checkWords = true;
        this.options.reportStats = true;
        this.tracker = tracker;

        this.listManager = listManager;
        if (undefined === this.options.listIdentifier) {
            this.options.listIdentifier =
                this.listManager.getDefaultListForLanguage(
                    this.options.language,
                );
        }

        this.messages = new Messages(
            renderer,
            channel,
            this.logger.getChildLogger(),
            undefined !== dailyPuzzleDate,
            channel.id === PRACTICE_CHANNEL_ID ? player : undefined,
        );

        this.setupListeners(commandParser);

        if (saved) {
            this.lastMessageId = saved.lastMessageId;
            this.word = saved.word;
            this.originalOwner = saved.originalOwner;
            this.playerIndex = saved.playerIndex;
            this.guessCount = saved.attempts;
            this.guessRows.push(...saved.rows);
            saved.participants.forEach(id => this.roundParticipants.add(id));
            for (const [id, count] of saved.counts) {
                this.contributors.add(id);
                this.playerGuessCounts.set(id, count);
            }
            this.state = State.Running;
            this.resetInactivityTimer(saved.idleUntil);
            if (saved.mode === Mode.Turns) this.restartRoundTimer(saved.turnUntil);
            return;
        }

        if (channel.id === PRACTICE_CHANNEL_ID) {
            this.start();
            return;

        }

        this.resetInactivityTimer();
    }

    private saveProgress(): void {
        if (this.state !== State.Running || !this.word) return;
        this.tracker.playerHistory.saveActive({
            lastMessageId: this.lastMessageId,
            channelId: this.channel.id, dailyDate: this.dailyPuzzleDate,
            word: this.word, owner: this.owner, originalOwner: this.originalOwner,
            players: this.players, playerIndex: this.playerIndex, mode: this.options.mode,
            participants: [...this.roundParticipants], counts: [...this.playerGuessCounts],
            rows: this.guessRows, attempts: this.guessCount,
            idleUntil: this.idleUntil, turnUntil: this.turnUntil,
        });
    }

    private ifAllowed(
        player: Snowflake,
        states: State[],
        players: Snowflake[],
        then: () => void,
    ) {
        if (
            states.indexOf(this.state) > -1 &&
            (players.length === 0 || players.indexOf(player) > -1)
        ) {
            // it's important if unintuitive to reset the timer beforehand,
            // as then() might actually cause the session to end..
            this.resetInactivityTimer();
            then();
            this.saveProgress();
            return true;
        }
        return false;
    }

    private setupListeners(commandParser: CommandParser): void {
        const key = gameKey(this.channel.id, this.owner);
        commandParser.registerChannelListener(
            key,
            /!join|さんか/,
            (player) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Setup],
                    [],
                    () => this.join(player),
                ),
        );

        commandParser.registerChannelListener(
            key,
            /!leave|ぬける/,
            (player) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Setup, State.Running],
                    [],
                    () => this.leave(player),
                ),
        );

        commandParser.registerChannelListener(
            key,
            /!reveal|こたえ/,
            (player) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Running],
                    [this.owner],
                    () => this.reveal(),
                ),
        );

        commandParser.registerChannelListener(
            key,
            /!start|かいし/,
            (player) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Setup],
                    [this.owner],
                    () => this.start(),
                ),
        );

        commandParser.registerChannelListener(
            key,
            /(?<guess>\S+)/,
            (player, input) =>
                this.ifAllowed(
                    player,
                    [State.Running],
                    Mode.Turns === this.options.mode
                        ? [this.players[this.playerIndex]]
                        : [],
                    () =>
                        this.makeGuess(
                            player,
                            normalizeKana(input.guess.toLowerCase()),
                        ),
                ),
        );

        commandParser.registerChannelListener(
            key,
            /!list/,
            (player) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Setup],
                    [this.owner],
                    () => this.printCurrentListInfo(),
                ),
        );

        if (this.channel.id !== PRACTICE_CHANNEL_ID) {
            commandParser.registerChannelListener(
                key,
                /!threads|すれっど/,
                (player) =>
                    this.ifAllowed(
                        //
                        player,
                        [State.Setup],
                        [this.owner],
                        () => this.switchUseThreads(),
                    ),
            );
        }

        commandParser.registerChannelListener(
            key,
            /!mode (?<mode>turns|free)|(?<turns>じゅんばん)|(?<free>じゆう)/,
            (player, input) =>
                this.ifAllowed(
                    //
                    player,
                    [State.Setup],
                    [this.owner],
                    () =>
                        this.setMode(
                            input.mode ?? (input.turns ? Mode.Turns : Mode.Free),
                        ),
                ),
        );

    }

    private setMaxGuesses(guesses?: number) {
        const previousGuessCount = this.options.maxAttempts;
        this.options.maxAttempts = guesses;
        this.messages.maxGuessesChanged(guesses);
        if (previousGuessCount !== guesses) {
            this.storeSettings();
        }
    }

    private setMode(modeAsString: string) {
        const prevMode = this.options.mode;
        let newMode = prevMode;
        switch (modeAsString) {
            case Mode.Turns:
                newMode = Mode.Turns;
                break;
            case Mode.Free:
                newMode = Mode.Free;
                break;
            default:
                this.logger.error(
                    "User managed to enter unknown mode string:",
                    modeAsString,
                );
                break;
        }

        if (prevMode !== newMode) {
            this.options.mode = newMode;
            this.messages.modeChanged(newMode);
            this.storeSettings();
        }
    }

    private setWordLength(min: number, max: number) {
        if (undefined !== this.options.listIdentifier) {
            if (min > max) {
                // fancy trick to swap the values without temporary
                max = [min, (min = max)][0];
            }
            const wordsLength = new LengthRange(min, max);
            if (
                undefined !==
                this.listManager.randomWord(
                    this.options.listIdentifier,
                    wordsLength,
                )
            ) {
                this.options.lengthRange = wordsLength;
                this.storeSettings();
                this.messages.wordSourceChanged(
                    wordsLength,
                    this.options.listIdentifier,
                );
            } else {
                this.messages.wordSourceChangeFailed(
                    this.options.listIdentifier,
                    this.options.lengthRange,
                );
            }
        } else {
            this.messages.noList();
        }
    }

    private switchToList(language: string, list: string): void {
        // First, check if there actually is at least a single word for this list by querying it..
        const listIdent = new ListIdentifier(language, list);
        if (
            undefined !==
            this.listManager.randomWord(listIdent, this.options.lengthRange)
        ) {
            this.options.listIdentifier = listIdent;
            this.options.language = listIdent.language;
            this.storeSettings();
            this.messages.wordSourceChanged(
                this.options.lengthRange,
                listIdent,
            );
        } else {
            this.messages.wordSourceChangeFailed(
                listIdent,
                this.options.lengthRange,
            );
        }
    }

    private async switchUseThreads() {
        this.options.useThreads = !this.options.useThreads;
        this.storeSettings();
        if (this.options.useThreads && this.channel.type === "GUILD_TEXT") {
            const textChannel = this.channel as TextChannel;
            try {
                let gameTitle = "今日のことば";
                const user = textChannel.members.get(this.owner);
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
                this.players.forEach(async (player) => {
                    await thread.members.add(player);
                });

                new Game(
                    this.logger.getChildLogger(),
                    this.owner,
                    thread,
                    this.commandParser,
                    this.listManager,
                    this.messages.getRenderer(),
                    this.settingsDb,
                    this.options,
                    this.tracker,
                    this.players,
                );
                await this.messages.spawnedThread(gameTitle);
                this.cleanUp();
            } catch (e) {
                this.logger.warn(
                    "Could not create thread for channel",
                    textChannel.name,
                    ", skipping escalation",
                    e,
                );
                this.messages.couldNotUseThreads();
            }
        } else {
            this.messages.useThreadsChanged(this.options.useThreads);
        }
    }

    private reveal() {
        this.recordGameEnded("revealed");
        if (undefined !== this.word) {
            this.messages.reveal(this.word, RevealReason.Aborted).then(() => {
                return this.finishRound();
            });
        } else {
            this.finishRound();
        }
    }

    startDailyPuzzle(word: WordWithDetails): void {
        this.word = word;
        this.roundParticipants.add(this.owner);
        this.state = State.Running;
        this.saveProgress();
        this.messages.gameStarted(word.word.length, {
            guessCount: 0,
            maxGuessCount: 12,
        });
    }

    private storeSettings(): void {
        if (this.originalOwner) {
            this.settingsDb.update(this.owner, this.options);
        }
    }

    private printCurrentListInfo(): void {
        this.messages.listInfo(
            this.listManager,
            this.options.listIdentifier,
            this.options.lengthRange,
        );
    }

    showPracticeStatus(): void {
        this.resetInactivityTimer();
        this.saveProgress();
        void this.messages.practiceStatus(12 - this.guessCount);
    }

    getState(): State {
        return this.state;
    }

    join(player: Snowflake): void {
        if (this.players.indexOf(player) < 0) {
            this.players.push(player);
            this.messages.joined(player);
        }
    }

    async leave(player: Snowflake): Promise<void> {
        const index = this.players.indexOf(player);
        if (-1 !== index) {
            this.players.splice(index, 1);
            if (this.players.length === 0) {
                this.recordGameEnded("left");
                await this.messages.noPlayersLeft();
                this.cleanUp();
            } else {
                if (this.owner === player) {
                    this.owner = this.players[0];
                    this.messages.ownerChanged(player, this.owner);
                    this.originalOwner = false;
                }

                if (
                    State.Running === this.state &&
                    Mode.Turns === this.options.mode
                ) {
                    if (index === this.playerIndex) {
                        // because we already removed the player,
                        // this.playerIndex is already pointing to the next player
                        this.playerIndex %= this.players.length;
                        this.messages.promptPlayerTurn(
                            this.players[this.playerIndex],
                        );
                        this.restartRoundTimer();
                    } else if (index < this.playerIndex) {
                        // to maintain the current player
                        this.playerIndex--;
                    }
                } else {
                    this.playerIndex %= this.players.length;
                }
            }
        }
    }

    start() {
        if (undefined === this.options.listIdentifier) {
            this.options.listIdentifier = new ListIdentifier("jp", "Kotobade");
        }
        if (undefined === this.options.listIdentifier) {
            this.logger.error(
                "Could not get default list for language",
                this.options.language,
                "!",
            );
        } else {
            this.word = this.listManager.randomWord(
                this.options.listIdentifier,
                this.options.lengthRange,
            );

            if (undefined !== this.word) {
                this.logger.debug(
                    "New game has started in channel",
                    this.channel.id,
                    ", word to be guessed is",
                    this.word,
                );

                this.players.forEach((player) => this.roundParticipants.add(player));
                this.state = State.Running;
                this.resetInactivityTimer();

                if (Mode.Turns === this.options.mode) {
                    this.messages.gameStarted(this.word.word.length, {
                        nextPlayer: this.players[this.playerIndex],
                        guessCount: this.guessCount,
                        maxGuessCount: this.options.maxAttempts,
                    });

                    this.restartRoundTimer();
                } else {
                    this.messages.gameStarted(this.word.word.length, {
                        guessCount: this.guessCount,
                        maxGuessCount: this.options.maxAttempts,
                    });
                }
                this.saveProgress();
            } else {
                this.logger.error(
                    "Could not get word with length",
                    this.options.lengthRange,
                    "from list",
                    ListIdentifier.getUserString(this.options.listIdentifier),
                );
            }
        }
    }

    nextGuessExpectedFrom(): Snowflake {
        return this.players[this.playerIndex];
    }

    makeGuess(player: Snowflake, guess: string): void {
        if (
            undefined !== this.dailyPuzzleDate &&
            this.dailyPuzzleDate !== japanDateKey()
        ) {
            this.recordGameEnded("timeout");
            this.messages.dailyExpired().then(() => this.cleanUp());
            return;
        }

        if (undefined !== this.word) {
            if (guess.length !== this.word.word.length) {
                // For now, do nothing here.
            } else if (
                this.options.checkWords &&
                !this.listManager.checkLocal(
                    new ListIdentifier("jp", "Kotobade"),
                    guess,
                ) &&
                !this.listManager.checkLocal(
                    new ListIdentifier("jp", "Kotobade_valid"),
                    guess,
                )
            ) {
                this.messages.unknownWord(guess);
            } else {
                this.contributors.add(player);
                this.playerGuessCounts.set(
                    player,
                    (this.playerGuessCounts.get(player) ?? 0) + 1,
                );
                this.guessCount++;
                const result = generateResult(this.word.word, guess);
                this.guessRows.push(result);
                if (
                    result.every(
                        (charResult) => Result.Correct === charResult.result,
                    )
                ) {
                    this.recordGameEnded(this.guessCount, player);
                    this.messages.guessedCorrectly(result, player, this.word).then(() => {
                        this.finishRound();
                    });
                } else {
                    if (!this.guessesExhausted()) {
                        if (Mode.Turns === this.options.mode) {
                            this.advancePlayerIndex();
                            if (this.players.length > 1) {
                                this.messages.feedback(player, result, {
                                    nextPlayer: this.players[this.playerIndex],
                                    guessCount: this.guessCount,
                                    maxGuessCount: this.options.maxAttempts,
                                });
                            } else {
                                this.messages.feedback(player, result, {
                                    guessCount: this.guessCount,
                                    maxGuessCount: this.options.maxAttempts,
                                });
                            }
                            this.restartRoundTimer();
                        } else if (Mode.Free === this.options.mode) {
                            this.messages.feedback(player, result, {
                                guessCount: this.guessCount,
                                maxGuessCount: this.options.maxAttempts,
                            });
                        }
                    } else {
                        this.recordGameEnded("guessesExhausted");
                        this.messages
                            .feedback(player, result, {
                                guessCount: this.guessCount,
                                maxGuessCount: this.options.maxAttempts,
                            })
                            .then(() => this.revealAfterLastGuess());
                    }
                }
            }
        }
    }

    private outOfGuesses(): void {
        this.recordGameEnded("guessesExhausted");
        this.revealAfterLastGuess();
    }

    private revealAfterLastGuess(): void {
        if (undefined !== this.word) {
            this.messages
                .reveal(this.word, RevealReason.GuessesExhausted)
                .then(() => this.finishRound());
        } else {
            this.finishRound();
        }
    }

    private guessesExhausted(): boolean {
        return (
            undefined !== this.options.maxAttempts &&
            0 >= this.options.maxAttempts - this.guessCount
        );
    }

    private returnToLobby(): void {
        // this.playerIndex is purposefully not reset.
        if (undefined !== this.turnTimeout) {
            clearTimeout(this.turnTimeout);
            this.turnTimeout = undefined;
        }
        this.guessCount = 0;
        this.word = undefined;
        this.contributors.clear();
        this.roundParticipants.clear();
        this.playerGuessCounts.clear();
        this.guessRows.length = 0;
        this.state = State.Setup;
        this.resetInactivityTimer();

    }

    private finishRound(): void {
        if (this.channel.id === PRACTICE_CHANNEL_ID) return;
        if (undefined !== this.dailyPuzzleDate) {
            void this.cleanUp();
        } else {
            this.returnToLobby();
        }
    }

    private advancePlayerIndex() {
        this.playerIndex = (this.playerIndex + 1) % this.players.length;
    }

    private resetInactivityTimer(savedDeadline?: number) {
        clearTimeout(this.inactiveTimeout);

        const activePractice =
            this.channel.id === PRACTICE_CHANNEL_ID && this.state === State.Running;
        const idleLimit = activePractice ? PRACTICE_IDLE_MINUTES * 60_000 : MAX_INACTIVE_TIME;
        this.idleUntil = this.dailyPuzzleDate
            ? Date.now() + millisecondsUntilJapanMidnight()
            : savedDeadline ?? Date.now() + idleLimit;
        this.inactiveTimeout = setTimeout(
            () => this.cancelDueToInactivity(), Math.max(1, this.idleUntil - Date.now()),
        );
    }

    private async cancelDueToInactivity() {
        if (this.state === State.Running) {
            this.recordGameEnded("timeout");
        }
        if (
            undefined !== this.dailyPuzzleDate &&
            this.dailyPuzzleDate !== japanDateKey()
        ) {
            await this.messages.dailyExpired();
        } else {
            await this.messages.timeout();
        }
        this.cleanUp();
    }

    private recordGameEnded(result: GameResult, winner?: Snowflake): void {
        clearTimeout(this.inactiveTimeout);
        if (this.turnTimeout) clearTimeout(this.turnTimeout);
        this.turnUntil = undefined;
        this.state = State.Ended;
        if (this.channel.id === PRACTICE_CHANNEL_ID) {
            this.commandParser.removeAllForChannel(gameKey(this.channel.id, this.owner));
            this.releasePractice?.();
        }
        this.tracker.gameEnded(
            result,
            Array.from(this.contributors),
            winner,
            this.dailyPuzzleDate,
            this.guessRows,
            this.word,
            Array.from(new Set([...this.roundParticipants, ...this.contributors])),
            this.playerGuessCounts,
            this.guessCount,
            gameKey(this.channel.id, this.owner),
        );
    }

    private restartRoundTimer(savedDeadline?: number) {
        if (this.turnTimeout !== undefined) {
            clearTimeout(this.turnTimeout);
        }

        const practice = this.channel.id === PRACTICE_CHANNEL_ID;
        this.turnUntil = undefined;
        if (practice && this.players.length < 2) return;
        this.turnUntil = savedDeadline ?? Date.now() +
            (practice ? PRACTICE_TURN_MINUTES * 60_000 : this.options.turnTimeout);
        this.turnTimeout = setTimeout(
            () => this.playerTimedOut(),
            Math.max(1, this.turnUntil - Date.now()),
        );
    }

    private async cleanUp() {
        clearTimeout(this.inactiveTimeout);
        if (this.turnTimeout !== undefined) {
            clearTimeout(this.turnTimeout);
        }
        this.state = State.Ended;
        if (this.channel.id !== PRACTICE_CHANNEL_ID) {
            this.commandParser.removeAllForChannel(this.channel.id);
        }
        if (this.channel.isThread()) {
            const threadChannel = this.channel as ThreadChannel;
            try {
                await threadChannel.setArchived();
            } catch (e) {
                this.logger.warn("Could not archive ended thread", e);
            }
        }
    }

    private playerTimedOut() {
        if (this.state !== State.Running) return;
        if (this.channel.id === PRACTICE_CHANNEL_ID && this.players.length < 2) return;
        // in theory, this method should not be triggered while in Mode.Free,
        // but just to make sure
        if (Mode.Turns === this.options.mode) {
            const currentPlayer = this.players[this.playerIndex];
            this.guessCount++;
            if (!this.guessesExhausted()) {
                this.advancePlayerIndex();
                if (this.players.length > 1) {
                    this.messages.turnTimeout(currentPlayer, {
                        nextPlayer: this.players[this.playerIndex],
                        guessCount: this.guessCount,
                        maxGuessCount: this.options.maxAttempts,
                    });
                } else {
                    this.messages.turnTimeout(currentPlayer, {
                        guessCount: this.guessCount,
                        maxGuessCount: this.options.maxAttempts,
                    });
                }
                this.restartRoundTimer();
                this.saveProgress();
            } else {
                this.outOfGuesses();
            }
        }
    }
}

export function generateResult(word: string, guess: string): CharResult[] {
    return evaluateGuess(word, guess);
}
