import { MessageAttachment } from "discord.js";

export interface CharResult {
    character: string;
    result: Result;
}

export enum Result {
    Wrong,
    Moved,
    Correct,
    Vowel,
    Consonant,
    Close,
}

export enum State {
    Setup,
    Running,
    Ended,
}

export interface Colors {
    wrong: string;
    right: string;
    wrongPosition: string;
    vowel: string;
    consonant: string;
    close: string;
}

export interface RenderDimensions {
    fontSize: number;
    borderSize: number;
}

export class Small implements RenderDimensions {
    fontSize = 60;
    borderSize = 1;
}
export class Default implements RenderDimensions {
    fontSize = 120;
    borderSize = 2;
}

export class DefaultColors implements Colors {
    wrong = "#787C7E";
    right = "#538D4E";
    wrongPosition = "#B59F3B";
    vowel = "#4A90D9";
    consonant = "#E58B36";
    close = "#A66BBE";
}

export class RenderParameters {
    colors: Colors = new DefaultColors();
    dimensions: RenderDimensions = new Default();
}

export function resolve(result: Result, colors: Colors): string {
    switch (result) {
        case Result.Correct:
            return colors.right;
        case Result.Moved:
            return colors.wrongPosition;
        case Result.Vowel:
            return colors.vowel;
        case Result.Consonant:
            return colors.consonant;
        case Result.Close:
            return colors.close;
        case Result.Wrong:
        default:
            return colors.wrong;
    }
}

export interface Renderer {
    render(
        guessResult: CharResult[],
        fileName?: string,
        parameters?: RenderParameters,
    ): MessageAttachment;
}
