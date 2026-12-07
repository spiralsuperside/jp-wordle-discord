# Data use

## Game inputs and reports

The bot processes guesses in memory to validate them, score the tiles, and send the result to Discord. It does not write the guessed words to a local database or keep a guess history after the game ends. Discord messages remain subject to the server's normal message history and retention settings.

When `statsChannel` is configured, the bot posts a report to that Discord channel at the end of each game. Reports include the outcome, game options, the Discord user IDs of players who submitted valid guesses, and the winner's ID when there is one. The channel message mentions those players. Daily puzzle reports also include a Wordle-style color grid, but no raw guess text. If the round ends by reveal, timeout, exhausting guesses, or leaving without a winner, the report identifies no winner.

Daily puzzle starts, completed-player IDs, and grouped result counts are stored in `./backup/daily-distribution.json` so the day-end percentages and results-channel access survive a bot restart. Daily dates and resets use Japan Standard Time (JST, Asia/Tokyo). The results channel is hidden from the default server role; the bot grants each player access after their daily game ends and revokes it at the next Japan-time reset. Discord administrators can still see the channel.

Per-player history is stored in `./backup/player-history.sqlite` (or under the configured backup folder). Each row stores a Discord ID, game date, daily/practice mode, outcome, valid guess count for that player, and total guesses in the game. It does not store the answer or the actual guess words. Records are retained until the database is deleted. Players can view their own summary by typing `せいせき` or `きろく`; the summary is posted in the channel where they run the command.

`./backup/practice-lobby-post.json` stores only the current Japan-time date and message ID of the daily practice lobby embed, to prevent duplicate posts after restarts.

The bot clears old game-result and daily-distribution messages from the results channel once after this update. This does not delete the SQLite player-history database.

`./backup/results-history-cleared.json` marks that one-time channel cleanup as complete.

When a game ends, the answer is sent to Jisho.org's word-search API to look up its kanji spelling and English gloss. The gloss is translated to Japanese for the result report and private reveal. If a Japanese definition is available in the local list, it is used instead. No answer words or definitions are saved to SQLite.

## Saved settings

The bot saves a user's Discord ID, last-use timestamp, and game settings to JSON files under the configured backup folder (`./backup` by default). It does not use SQLite. Settings are retained for three months by default and written periodically and at shutdown.

## Runtime state

While a game is active, the bot holds player IDs, channel ID, guess count, contributors, and the answer in memory. This session state is cleared when the game ends. The contributors and winner IDs are included in the configured stats-channel report.

The bot does not persist message contents or raw guesses locally.
