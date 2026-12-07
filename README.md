# Japanese Wordle Discord Bot

A Japanese four-kana word guessing game for Discord, built on the Discord session and Canvas image-rendering flow from [`Piturnah/jp-wordle-bot`](https://github.com/Piturnah/jp-wordle-bot).

The bot uses the solution and valid-guess lists and kana hint rules from [`taximanli/kotobade-asobou`](https://github.com/taximanli/kotobade-asobou). A game allows 12 guesses. Words are normalized to hiragana, so guesses typed in katakana are accepted too.

## Run it

1. Install Node.js 22.5 or newer (the bot uses Node's built-in SQLite support).
2. Run `npm install`.
3. Copy `config_template.json` to `config.json`, then set `token` to your Discord bot token.
4. Run `npm start`.

The bot needs permission to read and send messages and attach files. Enable the **Message Content Intent** for the application in the Discord Developer Portal. The daily channel also needs permission to create private threads, manage threads, send messages in threads, and pin the permanent puzzle post. The results channel needs **Manage Channels**. The bot also needs **Manage Roles**, and role `1578719955044532294` must be below the bot's highest role in the role list. That role grants read access to the results channel after a player completes the daily puzzle; it is reconciled at each round end and reset at Japan-time midnight. Server administrators can still view the channel. Set `font` in `config.json` to a Japanese-capable `.otf` font path if the system default cannot render kana. `npm run build` compiles the TypeScript; `npm run dev` watches source files.

## Play

The bot uses three configured channels:

- **Daily puzzle** (`1578771778715648160`): on startup, the bot creates and pins a permanent embed with a button. Each user gets one attempt per Japan calendar day in a private personal-history thread. The bot reopens the same thread on later days and adds a dated section, so the player can scroll back through prior guesses. Everyone gets the same answer, but their guesses stay private.
- **Results and stats** (`1578769534096244940`): hidden from `@everyone`; players receive role `1578719955044532294` after completing the daily puzzle and can read the result posts, including each guess and its hint tiles. The role is reset at Japan-time midnight. Practice results are not posted here. SQLite player-history records are kept.
- **Practice** (`1578773030585507941`): a practice lobby embed is posted once each Japan-time day. Type `ことば` to open the shared game, then `かいし` to begin. Everyone in the channel sees guesses and shares the answer and 12-guess pool. Thread toggling is disabled here.

The daily puzzle changes at midnight Japan time (JST). In either game, `こたえ` reveals the answer and its meaning; `ぬける` exits. Practice mode also supports `さんか`, `じゅんばん`, and `じゆう`.

Type `せいせき` or `きろく` to post your personal historical summary in the current channel. It includes play and win totals, win rate, streaks, and guess-count ranges.

The default solution list contains 8,273 four-kana entries; the accepted-guess list contains 36,021 entries. Both are in `lists/jp/` and can be edited in the same JSON format as the included lists.

## Sources and licenses

- The Discord bot skeleton originated in `jp-wordle-bot` by Piturnah and jreppnow, originally under the ISC license. The original notice is retained in `LICENSE.jp-wordle-bot`.
- The adapted Japanese scoring rules and word lists originated in Kotobade Asobou by taximanli, under GPL-3.0-or-later. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.

This combined project is marked GPL-3.0-or-later. Review the license terms before sharing or distributing it.
