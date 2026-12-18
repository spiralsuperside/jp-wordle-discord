# Third-party notices

## Kotobade Asobou

The four-kana solution and valid-guess lists in `lists/jp/Kotobade*.json`, and the Japanese phonetic hint groupings and adapted scoring behavior in `src/kotobade_engine.ts`, are based on Kotobade Asobou by taximanli:

<https://github.com/taximanli/kotobade-asobou>

Copyright (C) 2023 taximanli. Licensed under GNU GPL version 3 or (at your option) any later version. The applicable license notice is in `LICENSE`; the full license text is at <https://www.gnu.org/licenses/gpl-3.0.txt>.

## jp-wordle-bot

The Discord event handling, session state, command handling, and image-rendering pipeline are based on jp-wordle-bot by Piturnah and jreppnow:

<https://github.com/Piturnah/jp-wordle-bot>

Copyright 2022 Piturnah and jreppnow. Licensed under the ISC license; the original notice is in `LICENSE.jp-wordle-bot`.

## Jisho word search

At game end, the bot queries Jisho.org's public word-search API for the answer's kanji spelling and English gloss. The API usage was informed by the supplied `unofficial-jisho-api` 2.3.5 documentation archive (<https://github.com/mistval/unofficial-jisho-api>). That library is MIT-licensed; its source code is not bundled in this project. English glosses are translated to Japanese through Google Translate's public web endpoint; the endpoint is unofficial and may be unavailable or rate-limited.

## NLT 1.40

The educational game uses a deduplicated set of kana readings selected using 赤瀬川 史朗（2021）『NLT 1.40頻度リスト』 (https://tsukubawebcorpus.jp). The source workbook is for research and education only and prohibits redistribution. It is not included.
