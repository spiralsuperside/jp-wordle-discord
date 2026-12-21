# Japanese Wordle Discord Bot

A Japanese four-kana word guessing game for Discord, built on the Discord session and Canvas image-rendering flow from [`Piturnah/jp-wordle-bot`](https://github.com/Piturnah/jp-wordle-bot).

The bot uses the valid-guess list and kana hint rules from [`taximanli/kotobade-asobou`](https://github.com/taximanli/kotobade-asobou). A game allows 12 guesses. Words are normalized to hiragana, so guesses typed in katakana are accepted too.

## Run it

1. Install Node.js 22.5 or newer (the bot uses Node's built-in SQLite support).
2. Run `npm install`.
3. Copy `config_template.json` to `config.json`, then set `token` to your Discord bot token.
4. Run `npm start`.

The bot needs permission to read and send messages and attach files. Enable the **Message Content Intent** for the application in the Discord Developer Portal. The daily channel also needs permission to create private threads, manage threads, send messages in threads, and pin the permanent puzzle post. The results channel needs **Manage Channels**. The bot also needs **Manage Roles**, and both `1578719955044532294` and `1583862545230467232` must be below the bot's highest role. Server administrators can still view the channel. Set `font` in `config.json` to a Japanese-capable `.otf` font path if the system default cannot render kana. `npm run build` compiles the TypeScript; `npm run dev` watches source files.

## Deploy to Ubuntu EC2 from GitHub

These commands assume Ubuntu 24.04 on an x86_64 EC2 instance and a GitHub repository at `spiralsuperside/jp-wordle-discord`. Keep inbound security-group access limited to SSH (port 22) from your IP; the bot connects to Discord over outbound traffic.

### Install system packages and Node.js

```bash
sudo apt update
sudo apt install -y git curl build-essential pkg-config libcairo2-dev \
  libpango1.0-dev libjpeg-dev libgif-dev librsvg2-dev fonts-noto-cjk

curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.3/install.sh | bash
source ~/.bashrc
nvm install 24
nvm alias default 24
node --version
npm --version
```

The project requires Node.js 22.5 or newer. Canvas has native code; the system packages above support source builds if a prebuilt binary is unavailable.

### Clone the GitHub repository

For a public repository, clone over HTTPS:

```bash
git clone https://github.com/spiralsuperside/jp-wordle-discord.git ~/jp-wordle-discord
```

For a private repository, create a read-only deploy key on EC2 and add its public key under the repository's **Settings > Deploy keys** on GitHub:

```bash
ssh-keygen -t ed25519 -C "jp-wordle-ec2" -f ~/.ssh/jp-wordle-deploy
cat ~/.ssh/jp-wordle-deploy.pub
printf '%s\n' 'Host github-jpwordle' '  HostName github.com' '  User git' '  IdentityFile ~/.ssh/jp-wordle-deploy' '  IdentitiesOnly yes' >> ~/.ssh/config
chmod 600 ~/.ssh/config ~/.ssh/jp-wordle-deploy
git clone git@github-jpwordle:spiralsuperside/jp-wordle-discord.git ~/jp-wordle-discord
```

Run the `printf` command only once; it appends the SSH host configuration.

### Configure and start the bot

```bash
cd ~/jp-wordle-discord
npm ci
cp config_template.json config.json
nano config.json
```

Set `token` to your Discord bot token and `statsChannel` to `1578769534096244940`. Save the file, then build and start the bot under PM2:

```bash
npm run build
npx pm2 start dist/src/bot.js --name jp-wordle-discord
npx pm2 startup
```

PM2 prints a `sudo env PATH=...` command. Run that exact command to enable startup after a reboot, then save the process list:

```bash
npx pm2 save
npx pm2 status
npx pm2 logs jp-wordle-discord
```

### Update after pushing new code to GitHub

From Windows, commit and push your changes. Then, on EC2, run:

```bash
cd ~/jp-wordle-discord
npx pm2 stop jp-wordle-discord
git pull --ff-only
npm ci
npm run build
npx pm2 restart jp-wordle-discord
npx pm2 save
```

`config.json` and `backup/` are excluded from Git, so updates leave the token and saved player data on the instance. A brand-new EC2 clone does not include those files; create `config.json` as shown above, and copy `backup/` from the old server first if you need its player history.

## Play

The bot uses three configured channels:

- **Daily puzzle** (`1578771778715648160`): on startup, the bot creates and pins a permanent embed with a button. Each user gets one attempt per Japan calendar day in a private personal-history thread. The bot reopens the same thread on later days and adds a dated section, so the player can scroll back through prior guesses. Everyone gets the same answer, but their guesses stay private.
- **Results and stats** (`1578769534096244940`): private to the bot and administrators. The daily thread role no longer grants access. Detailed guesses, answers and distribution reports stay here.
- **Daily thread role** (`1578719955044532294`) is granted once to existing and new players with a private puzzle thread. Role changes do not affect reminders. At 22:00 JST the bot mentions unfinished players in their own threads and includes a start button only for those who have not started. Inactive players get reminders on days 1, 2, 4, 8, 16, 32 and every 32 days thereafter. Starting a daily game resets the schedule. Unfinished games always qualify. With no recorded start, the first reminder counts as day 1. The bot catches up during the final two hours after downtime.
- **King role** (`1583862545230467232`) follows all tied winners of the latest day with a winner. The announcement includes that day’s answer.

- **Practice** (`1583404014207242320`): Type `かいし` or `ことば` to start your own random puzzle here. Everyone can see the messages, but only your inputs affect your 12 guesses. Starting again during a round shows remaining attempts. Each game expires after 30 minutes of individual inactivity. Every practice reply includes a short guide. There is no scheduled practice post.

The daily puzzle changes at midnight Japan time (JST). In either game, `こたえ` reveals the answer and its meaning; `ぬける` exits.

Type `せいせき` or `きろく` to post your personal daily puzzle summary in the current channel. Practice games are excluded from all statistics and recent results. It includes play and win totals, win rate, streaks, and guess-count ranges.

Daily and practice games use 5,221 distinct four-kana readings in `lists/jp/NLT.json`. A reading qualifies if at least one lemma has 2,000 or more occurrences in NLT 1.40. Katakana is converted to hiragana. The 36,021 Kotobade valid guesses plus all solutions give 36,197 accepted guesses. The original solution list is retained for historical reports before December 19, 2026 JST. Jisho still supplies answer details.

## Sources and licenses

- The Discord bot skeleton originated in `jp-wordle-bot` by Piturnah and jreppnow, originally under the ISC license. The original notice is retained in `LICENSE.jp-wordle-bot`.
- The adapted Japanese scoring rules and word lists originated in Kotobade Asobou by taximanli, under GPL-3.0-or-later. See `LICENSE` and `THIRD_PARTY_NOTICES.md`.

This combined project is marked GPL-3.0-or-later. Review the license terms before sharing or distributing it.

### Manage daily reminders

Only Discord administrators can use these commands in the private results channel (`1578769534096244940`). Replace `USER_ID` with a Discord user ID or mention.

| Command | Effect |
| --- | --- |
| `!reminderoff USER_ID` | Stop all daily reminders for this player, including unfinished games. |
| `!reminderon USER_ID` | Resume the normal reminder schedule for this player. |

Reminders are on by default. The setting survives restarts and thread changes. It does not affect roles, puzzle access or scores.

### Adjust daily statistics

In the results channel (1578769534096244940), Discord administrators can use
`!removegame USER_ID [YYYY-MM-DD]` or `!restoregame USER_ID [YYYY-MM-DD]`.
A mention also works. The optional date is the finish date in Japan.
The bot shows up to five matching records. Only the requesting administrator
can apply a change by clicking the matching button within 60 seconds.
This affects personal statistics only. Original records, Discord posts,
daily distributions, and replay eligibility stay unchanged.

### Daily ことばの王様 awards

Starting with the December 19, 2026 puzzle, the bot announces the lowest
successful daily guess count and tags every tied winner in channel
`1336760265013723146` just after midnight Japan time. The first announcement
is due on December 20 at 00:00 JST. Practice games, excluded results and
unsolved attempts do not qualify. Days without a solve have no announcement.
The bot catches up on missed dates at startup. Adjustments after winners are
selected do not retroactively change awards.

Announcements distinguish first titles (初戴冠), returning champions (王座奪還)
and consecutive title days, including ties. Winners with seven or more
consecutive daily puzzles also get a gameplay streak (連続挑戦). Each JST
puzzle counts once with at least one valid guess, even without a solve.
Practice and excluded results do not count. Earlier gameplay can count
toward participation even before the first title date.
A day without a win breaks the streak. Previous-day winners who lost the title
are mentioned once in a separate applause line. Streaks are independent of
the lifetime star count.

Each winner gets one server nickname star. For example, `花 📸 7 ★` becomes
`花 🈂️1★ 📸7★`. Existing 🈂️ counts increment in place. New badges go before
📸, otherwise before ♨, otherwise at the end. The bot needs Manage Nicknames
and a higher role than the winner. If a name is too long or Discord rejects
the change, the bot logs the failure and retries every 15 minutes. Check
`npx pm2 logs jp-wordle-discord` for pending nickname updates. Award progress
is stored in the `daily_kings` table of the player history database.
