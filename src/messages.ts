import {
    bold,
    codeBlock,
    inlineCode,
    underscore,
    userMention,
} from "@discordjs/builders";
import {
    ColorResolvable,
    EmbedFooterData,
    Message,
    MessageActionRow,
    MessageAttachment,
    MessageEmbed,
    Snowflake,
    TextBasedChannel,
    ThreadChannel,
} from "discord.js";
import { Logger } from "tslog";

import { version } from "../package.json";
import { Mode, Options, generateResult } from "./game";
import { CharResult, Result } from "./interfaces";
import {
    LengthRange,
    ListIdentifier,
    ListManager,
    WordWithDetails,
} from "./list_manager";
import { Basic as Renderer } from "./renderer";
import { createTitleLogo } from "./renderer";
import { lookupAnswerInfo } from "./jisho";
import { embedColorForChannel, PRACTICE_CHANNEL_ID } from "./channels";

export enum RevealReason {
    Aborted,
    GuessesExhausted,
}

export interface FeedbackExtras {
    guessCount: number;
    maxGuessCount?: number;
    nextPlayer?: Snowflake;
}

export enum MessageType {
    normal,
    warning,
    success,
}
export class Messages {
    private static readonly hintLegend =
        "🟩 かな・位置が正解 · 🟨 同じかなが別の位置 · 🟪 同じ位置で濁点/小書き違い · 🟧 同じ位置で子音一致 · 🟦 同じ位置で母音一致 · ⬛ ヒントなし";

    private readonly renderer: Renderer;
    private readonly channel: TextBasedChannel;
    private readonly logo: MessageAttachment;
    private readonly logger: Logger;
    private readonly dailyPuzzle: boolean;

    constructor(
        renderer: Renderer,
        channel: TextBasedChannel,
        logger: Logger,
        dailyPuzzle = false,
    ) {
        this.renderer = renderer;
        this.channel = channel;
        this.logo = createTitleLogo(renderer);
        this.logger = logger;
        this.dailyPuzzle = dailyPuzzle;
    }

    getRenderer(): Renderer {
        return this.renderer;
    }

    userStatisticsToggled(reportStats: boolean) {
        this.sendMessage(
            MessageType.success,
            "利用統計",
            reportStats
                ? "ゲームの改善に統計情報を利用する設定にしました。ありがとうございます！"
                : "今後、利用状況の統計は記録されません。",
        );
    }

    spawnedThread(threadName: string) {
        return this.sendMessage(
            MessageType.success,
            "スレッドを作成しました",
            `作成したスレッド「${threadName}」でゲームを続けてください。`,
        );
    }

    couldNotUseThreads() {
        return this.sendMessage(
            MessageType.warning,
            "スレッドを作成できませんでした",
            "ボットに必要な権限がない可能性があります。サーバー管理者にスレッド作成権限を確認してもらい、もう一度お試しください。",
        );
    }

    maxGuessesChanged(guesses?: number): Promise<Message> {
        return this.sendMessage(
            MessageType.success,
            "推測回数",
            undefined !== guesses
                ? `正解を表示するまでの推測回数を${inlineCode(
                      "" + guesses,
                  )}回にしました。`
                : "推測回数を無制限にしました。",
        );
    }

    noList(): Promise<Message> {
        return this.sendMessage(
            MessageType.warning,
            "単語リスト未選択",
            "単語リストが選択されていません。先にリストを選んでください。",
        );
    }

    modeChanged(mode: Mode): Promise<Message> {
        const label = mode === Mode.Turns ? "順番制" : "自由参加";
        const message = `モードを${label}に変更しました。${this.modeExplanation(mode)}`;
        return this.sendMessage(MessageType.success, "モード", message);
    }

    private modeExplanation(mode: Mode) {
        switch (mode) {
            case Mode.Turns:
                return `ゲーム開始前に「さんか」と入力して参加してください。参加者が順番に推測し、各ターンに制限時間があります。`;
            case Mode.Free:
                return `チャンネルにいる誰でも自由に推測できます。同じ答えをみんなで協力して当てます。`;
            default:
                return "";
        }
    }

    wordSourceChanged(
        wordsLength: LengthRange,
        listIdentifier: ListIdentifier,
    ): Promise<Message> {
        return this.sendMessage(
            MessageType.success,
            "単語リストを変更しました",
            `${inlineCode(
                LengthRange.toString(wordsLength),
            )}かなの単語に、リスト ${inlineCode(
                ListIdentifier.getUserString(listIdentifier),
            )}を使用します。`,
        );
    }

    useThreadsChanged(newValue: boolean): Promise<Message> {
        return this.sendMessage(
            MessageType.success,
            "スレッド設定",
            newValue
                ? `ゲームごとに新しいスレッドを作成します。${bold(
                      "すでにスレッド内にいる場合、この設定は現在のゲームには反映されません。",
                  )}`
                : "このチャンネル内でゲームを開始します。既存のスレッド内のゲームは終了まで続きます。",
        );
    }

    async reveal(word: WordWithDetails, reason: RevealReason): Promise<Message> {
        const answerInfo = await lookupAnswerInfo(word);
        const answerName =
            answerInfo.displayWord === answerInfo.reading
                ? answerInfo.reading
                : `${answerInfo.displayWord}（${answerInfo.reading}）`;
        const answerDescription = `正解は ${underscore(answerName)} です。${
            this.dailyPuzzle
                ? ""
                : `\n意味: ${answerInfo.meaningJa ?? "日本語の意味を取得できませんでした。"}`
        }`;
        switch (reason) {
            case RevealReason.Aborted:
                return this.feedbackInternal(
                    generateResult(word.word, word.word),
                    `ゲームを終了しました。${answerDescription}`,
                );
            case RevealReason.GuessesExhausted:
                return this.feedbackInternal(
                    generateResult(word.word, word.word),
                    `推測回数を使い切りました。${answerDescription}`,
                );
        }
    }

    async guessedCorrectly(
        result: CharResult[],
        player: Snowflake,
        word?: WordWithDetails,
    ): Promise<Message> {
        const answerInfo = word ? await lookupAnswerInfo(word) : undefined;
        return this.feedbackInternal(
            result,
            `${userMention(player)} さんが正解しました！${
                answerInfo
                    ? `\n答え: ${answerInfo.displayWord}${
                          answerInfo.displayWord === answerInfo.reading
                              ? ""
                              : `（${answerInfo.reading}）`
                      }${
                          this.dailyPuzzle
                              ? ""
                              : `\n意味: ${answerInfo.meaningJa ?? "日本語の意味を取得できませんでした。"}`
                      }`
                    : ""
            }`,
        );
    }

    wordSourceChangeFailed(
        listIdent: ListIdentifier,
        wordsLength: LengthRange,
    ) {
        this.sendMessage(
            MessageType.warning,
            "リストを変更できませんでした",
            `${inlineCode(
                ListIdentifier.getUserString(listIdent),
            )}は登録されていないか、${inlineCode(
                LengthRange.toString(wordsLength),
            )}かなの単語がありません。`,
        );
    }

    listInfo(
        listManager: ListManager,
        listIdentifier: ListIdentifier | undefined,
        wordsLength: LengthRange,
    ) {
        const message = `答えには、Kotobade Asobou の${inlineCode(
            LengthRange.toString(wordsLength),
        )}かなリスト ${inlineCode(
            listIdentifier ? ListIdentifier.getUserString(listIdentifier) : "jp/Kotobade",
        )}を使用します。推測は有効な単語リストでも確認します。`;

        this.sendEmbed(
            new MessageEmbed()
                .setColor(this.channelEmbedColor())
                .setTitle("単語について")
                .setDescription(message)
                .addField(
                    "ルール",
                    "各ゲームの推測回数は12回です。入力はひらがなに変換して判定するため、カタカナでも入力できます。",
                )
                .addField(
                    "ヒントの色",
                    "緑＝かなと位置が正解、黄＝同じかなが別の位置、紫＝濁点・小書きの違い、橙＝同じ子音、青＝同じ母音、灰＝該当なし。",
                )
                .addField("利用できるリスト", Messages.listsToString(listManager), true)
                .setFooter({
                    text: "ゲームでは jp/Kotobade と jp/Kotobade_valid を使用します。",
                }),
        );
    }

    private static listsToString(listManager: ListManager): string {
        let message = "";
        listManager.getLanguages().forEach((language) => {
            message += `\n${language}/`;
            listManager.getListsWithDetails(language).forEach((details) => {
                message += `\n\t${details.list.list}（${Array.from(
                    details.listStats.wordsPerLength.values(),
                ).reduce((sum, number) => sum + number)}語）`;
            });
        });
        return codeBlock(message);
    }

    promptPlayerTurn(player: Snowflake) {
        this.sendMessage(
            MessageType.normal,
            "あなたの番です",
            `${userMention(player)} さんの番です。`,
        );
    }

    gameStarted(length: number, extras: FeedbackExtras) {
        const emptyArray = new Array(length).fill({
            character: " ",
            result: Result.Wrong,
        });
        if (undefined !== extras.nextPlayer) {
            this.feedbackInternal(
                emptyArray,
                `言葉を当てられるでしょうか？最初の推測は${userMention(
                    extras.nextPlayer,
                )} さんです。`,
                this.createAttemptsLeftFooter(
                    extras.guessCount,
                    extras.maxGuessCount,
                ),
            );
        } else {
            this.feedbackInternal(
                emptyArray,
                "みんなで言葉を当てましょう！",
                this.createAttemptsLeftFooter(
                    extras.guessCount,
                    extras.maxGuessCount,
                ),
            );
        }
    }

    ownerChanged(previousOwner: Snowflake, newOwner: Snowflake) {
        this.sendMessage(
            MessageType.normal,
            "オーナー変更",
            `${userMention(
                previousOwner,
            )} さんがロビーを退出したため、${userMention(
                newOwner,
            )} さんが新しいオーナーになりました。`,
        );
    }

    noPlayersLeft(): Promise<Message> {
        return this.sendMessage(
            MessageType.warning,
            "ゲーム終了",
            "参加者がいなくなったため、ゲームを終了しました。",
        );
    }

    turnTimeout(
        previousPlayer: Snowflake,
        extras: FeedbackExtras,
    ): Promise<Message> {
        if (undefined !== extras.nextPlayer) {
            return this.sendEmbed(
                this.createBasicMessage(
                    MessageType.warning,
                    "時間切れ",
                    `${userMention(previousPlayer)} さんの時間切れです。次は${userMention(extras.nextPlayer)} さんの番です。`,
                ).setFooter(
                    this.createAttemptsLeftFooter(
                        extras.guessCount,
                        extras.maxGuessCount,
                    ),
                ),
            );
        } else {
            return this.sendEmbed(
                this.createBasicMessage(
                    MessageType.warning,
                    "時間切れ",
                    `${userMention(previousPlayer)} さんは時間切れです。推測回数を1回消費しました。`,
                ).setFooter(
                    this.createAttemptsLeftFooter(
                        extras.guessCount,
                        extras.maxGuessCount,
                    ),
                ),
            );
        }
    }

    timeout(): Promise<Message> {
        return this.sendMessage(
            MessageType.warning,
            "タイムアウト",
            `操作がなかったためゲームを終了しました。新しいゲームは「ことば」と入力して始められます。`,
        );
    }

    dailyExpired(): Promise<Message> {
        return this.sendMessage(
            MessageType.warning,
            "本日の問題終了",
            "日本時間（JST）で日付が変わったため、本日のパズルを終了しました。答えを結果チャンネルに共有しました。",
        );
    }

    unknownWord(guess: string) {
        this.sendMessage(
            MessageType.warning,
            "未登録のことば",
            `「${guess}」は単語リストにありません。別の4かなのことばを入力してください。`,
        );
    }

    joined(player: Snowflake): Promise<Message> {
        return this.sendMessage(
            MessageType.normal,
            "参加しました",
            `${userMention(player)} さんがゲームに参加しました。`,
        );
    }

    private sendMessage(
        type: MessageType,
        title: string,
        message: string,
    ): Promise<Message> {
        return this.sendEmbed(this.createBasicMessage(type, title, message));
    }

    private createBasicMessage(
        type: MessageType,
        title: string,
        message: string,
    ): MessageEmbed {
        return new MessageEmbed()
            .setColor(this.channelEmbedColor())
            .setTitle(title)
            .setDescription(message);
    }

    private sendEmbed(
        embed: MessageEmbed,
        attachment?: MessageAttachment,
        components?: MessageActionRow[],
    ): Promise<Message> {
        embed.setThumbnail("attachment://logo.jpg");
        const payload = {
            embeds: [embed],
            files: undefined !== attachment ? [this.logo, attachment] : [this.logo],
            ...(undefined !== components ? { components } : {}),
        };
        return this.channel
            .send(payload)
            .catch((e) => {
                this.logger.warn(
                    "Could not create message in channel with id",
                    this.channel.id,
                );
                return e;
            });
    }

    sendEmbedWithComponents(
        embed: MessageEmbed,
        components: MessageActionRow[],
    ): Promise<Message> {
        return this.sendEmbed(embed, undefined, components);
    }

    async editEmbedWithComponents(
        message: Message,
        embed: MessageEmbed,
        components: MessageActionRow[],
    ): Promise<Message> {
        embed.setThumbnail("attachment://logo.jpg");
        return message.edit({
            embeds: [embed],
            files: [this.logo],
            components,
        });
    }

    private channelEmbedColor(): ColorResolvable {
        const channelId = this.channel.isThread()
            ? (this.channel as ThreadChannel).parentId ?? this.channel.id
            : this.channel.id;
        return embedColorForChannel(channelId);
    }

    private feedbackInternal(
        result: CharResult[],
        text: string,
        footer?: EmbedFooterData,
    ): Promise<Message> {
        const attachment = this.renderer.render(result, "result.png");
        const embed = new MessageEmbed()
            .setColor(this.channelEmbedColor())
            .setAuthor({ name: "今日のことば" })
            .setDescription(`${text}\n\n${Messages.hintLegend}`)
            .setImage("attachment://result.png");
        if (undefined !== footer) {
            embed.setFooter(footer);
        }

        return this.sendEmbed(embed, attachment);
    }

    feedback(
        player: Snowflake,
        result: CharResult[],
        extras?: FeedbackExtras,
    ): Promise<Message> {
        let text = `${userMention(player)} さん、まだ正解ではありません。`;
        if (undefined !== extras && undefined !== extras.nextPlayer) {
            text += `次は${userMention(extras.nextPlayer)} さんの番です。`;
        } else {
            text += "続けて推測してください。";
        }

        if (undefined !== extras) {
            return this.feedbackInternal(
                result,
                text,
                this.createAttemptsLeftFooter(
                    extras.guessCount,
                    extras.maxGuessCount,
                ),
            );
        } else {
            return this.feedbackInternal(result, text);
        }
    }

    dailyPracticeLobby(date: string): Promise<Message> {
        const embed = new MessageEmbed()
            .setColor(this.channelEmbedColor())
            .setTitle("今日のことば・練習ロビー")
            .setDescription(
                "ここは練習用チャンネルです。毎日の共通パズルとは別に、何度でも遊べます。",
            )
            .addField(
                "始め方",
                "「ことば」と入力するとロビーが表示されます。「かいし」でゲームを始めます。",
            )
            .addField(
                "遊び方",
                "4かなの言葉を12回以内に当ててください。推測と答えはこのチャンネルの全員に共有されます。",
            )
            .addField(
                "コマンド",
                "順番制で遊ぶときは開始前に「さんか」。答えを見るときは「こたえ」、途中で抜けるときは「ぬける」。",
            )
            .addField(
                "個人の成績",
                "「せいせき」と入力すると、これまでの記録を確認できます。",
            )
            .setFooter({ text: `${date} · 日本時間` });
        return this.sendEmbed(embed);
    }

    lobbyText(
        owner: Snowflake,
        options: Options,
        threadsAvailable = true,
    ): Promise<Message | undefined> {
        if (this.channel.id !== PRACTICE_CHANNEL_ID) {
            return Promise.resolve(undefined);
        }
        const embed = new MessageEmbed()
                .setColor(this.channelEmbedColor())
                .setTitle("ロビー")
                .setDescription(
                    `ようこそ！新しいゲームは「ことば」と入力して始めます。このゲームのオーナーは${userMention(
                        owner,
                    )}です。「かいし」と入力するとゲームを始めます。`,
                )
                .addField(
                    "モード",
                    `現在は${options.mode === Mode.Turns ? "順番制" : "自由参加"}です。${this.modeExplanation(
                        options.mode,
                    )}\n切り替え: 「じゅんばん」または「じゆう」`,
                )
                .addField(
                    "参加",
                    `順番制では、ゲーム開始前に「さんか」と入力してください。`,
                )
                .addField(
                    "退出",
                    `いつでも「ぬける」と入力してゲームから抜けられます。`,
                )
                .addField(
                    "遊び方",
                    "4かなの言葉を12回以内に当ててください。答えはこのチャンネルの全員で共有します。",
                )
                .addField(
                    "答えを見る",
                    "ゲーム中、オーナーが「こたえ」と入力すると答えを表示して終了します。勝者なしとして記録されます。",
                )
                .addField(
                    "個人の成績",
                    "「せいせき」と入力すると、これまでのプレイ数・正解率・連勝数を確認できます。",
                )
                ;

        if (threadsAvailable) {
            embed.addField(
                "スレッド",
                `新しいゲームは${
                    options.useThreads
                        ? "専用スレッドで始まります"
                        : "このチャンネルで始まります"
                }。「すれっど」と入力すると切り替えられます。`,
            );
        }
        return this.sendEmbed(embed);
    }

    private createAttemptsLeftFooter(
        guessCount: number,
        maxAttempts?: number,
    ): EmbedFooterData {
        if (undefined !== maxAttempts) {
            return {
                text: `${
                    maxAttempts - guessCount
                } 回残っています。${
                    this.dailyPuzzle
                        ? "「こたえ」で当日の挑戦を終了できます。"
                        : "「ぬける」で退出、「こたえ」で答えを表示できます。"
                }`,
            };
        } else {
            return {
                text: `現在${guessCount}回推測しました。${
                    this.dailyPuzzle
                        ? "「こたえ」で当日の挑戦を終了できます。"
                        : "「ぬける」で退出、「こたえ」で答えを表示できます。"
                }`,
            };
        }
    }
}
