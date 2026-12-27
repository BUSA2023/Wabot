# WA RadioBot 2.3 · Keep your WhatsApp login on Render

For the private QR and phone code update, follow [PAIRING.md](PAIRING.md) first.

Start here if you already use the standalone bot. The previous `.play`, `.listen`, `.save` and `.import` commands are unchanged. This update saves WhatsApp credentials and changing device keys in an encrypted PostgreSQL database. The bot reloads them when a new instance starts.

## Set up once on Render

1. **Create a PostgreSQL database.** Use a private database that will remain available. For example, create a project at [Neon](https://console.neon.tech/), click **Connect** and copy the full PostgreSQL connection string. The default pooled connection works. The database role needs permission to create tables in the public schema. Avoid a trial database that expires. [Render Free Postgres expires after 30 days](https://render.com/docs/free).
2. **Create one private key.** Extract the ZIP on your phone or PC. Open `session-key.html` from the extracted folder in a browser. Tap **Generate key** and **Copy key**. Save it in your password manager. This offline page makes a random 64-character key and sends nothing over the network. It has no access to your WhatsApp account. If a browser blocks copying, select the text and copy it manually.
3. **Set two values.** In the [Render Dashboard](https://dashboard.render.com/), select your bot → **Environment** → **Edit** → **Add variable**. Keep your current `OWNER_NUMBER` and `BOT_NUMBER` values. Add the following and choose **Save only** while updating the code.

| Variable | Private value |
| --- | --- |
| `DATABASE_URL` | The full PostgreSQL connection string copied from Connect |
| `SESSION_DATA` | The private key from the offline page. Keep it unchanged |

4. **Update your GitHub project.** For the previous standalone v2.2, replace `bot.mjs`, `package.json` and `package-lock.json` and add `session.mjs`, `pairing.mjs`, `link.html` and `link.js` in the same folder. For v2.0 or v2.1, upload the complete extracted project into the repository root. Keep your actual `.env`, music and authentication files private. The offline key page does not have to be uploaded.
5. **Deploy one instance.** Use Node 24, **Build Command** `npm run build:render`, **Start Command** `npm start` and health path `/ping`. Deploy the latest commit if auto-deploy is off. If your previous database is accessible, see the migration instructions below before starting.
6. **Pair once if requested.** Set a separate random 64-hex `PAIRING_TOKEN` in Render. Open your HTTPS homepage, enter this token and scan the QR using WhatsApp → Linked devices → Link a device. The phone code option is available on demand. Wait for confirmation that the encrypted login was saved. See [PAIRING.md](PAIRING.md) for details.
7. **Verify recovery.** Restart the service once. Look for “Saved PostgreSQL session restored. Connecting to WhatsApp.” followed by “WhatsApp connected.” Test `.play` from your owner account. You can change the code or redeploy without generating another key.

### Existing session and recovery

- **Your previous file is still available.** Stop the old bot first. If you have the original `DATA_DIR/session.sqlite` and its companion files on a private machine or persistent volume, point `DATA_DIR` there and set `SESSION_IMPORT_LOCAL=on` together with the two variables. The bot imports a paired SQLite login only into an empty database slot, checks the bot number and verifies the key IDs. Wait for “Previous SQLite login imported into PostgreSQL.” Set `SESSION_IMPORT_LOCAL=off` after migration. An existing cloud login always wins. Run one instance at a time. Do not upload a SQLite file to GitHub.
- **Render already erased your local session.** Leave `SESSION_IMPORT_LOCAL=off` and pair once. The old session cannot be reconstructed from a phone number or a pairing code. The old bot does not expose a `/backup` page.
- **What to keep.** `SESSION_DATA` is an encryption key. The database contains the up-to-date login. You need both. Never share either value or the pairing code in chats, screenshots or public files. No secrets come in this ZIP. The program does not serve a public backup URL. The key generator is for initial setup only.
- **If the database is unreachable or the key is wrong**, the bot stops without replacing your login. Check the original key, database, role, network and `BOT_NUMBER`. Do not generate another key to fix a connection error. If only one variable is set, the bot refuses to start a temporary login.
- **If WhatsApp revokes the login**, or you remove the linked device, pair again. Use a new `SESSION_NAME` such as `main2` with `SESSION_IMPORT_LOCAL=off`. Keep the current key. If the key itself was lost, first revoke the old linked device on the bot phone, then use a new key and new session name. Old slots stay in your private database until you remove them.
- **Storage scope.** The database protects your login only. It does not store MP3s, provide continuous hosting, or prevent WhatsApp from signing a device out. Render Free can sleep and lose local uploads. Keep copies of your songs. If you have a persistent disk, you can instead leave both new variables blank and keep the original SQLite behavior with `DATA_DIR` on that disk.

## Send an MP3 document

Send **`.play Connecting Rainbows`** from the owner account in the chat that should receive the file. The standalone bot sends a named MP3 document. `.mp3` is an alias. The bot checks your saved MP3s first and then verified CC0 tracks. Use `.search freepd` followed by `.play #1` in the same chat within five minutes. If the file is unavailable, the bot tells you. Use `.listen` for listening links. A pasted YouTube link can match an MP3 you supplied by its video ID.

## Getting an audio reply

- **One song** — in a private chat with the bot, attach your shareable MP3 as a **Document** with the caption `.save OM Special Duty`. Once saved, `.play OM SPECIAL DUTY` sends the audio in the chat where you type it.
- **Several songs** — send `.import on` in the owner’s private chat. Within ten minutes, send named MP3 files as **Documents** with empty captions. The filenames become song titles. Wait for each save confirmation and send `.import off`. Type `.songs` privately to check them. Each file must be at most 16 MiB.
- **Associate a YouTube link** — save your own MP3 with the caption `.save OM Special Duty [8MDmdvlh3VU]`. The command `.play https://youtu.be/8MDmdvlh3VU` will send that saved MP3. With no matching file, it reports that the MP3 is unavailable. The ID in brackets is case sensitive.
- **Only listening links** — use `.listen OM SPECIAL DUTY` to skip the MP3 search, or `.listen` followed by a YouTube URL to clean the link.

The Node package `ytdl-core` reads YouTube IDs locally. For title searches, `yt-dlp` reads public search results in metadata-only mode. It compares titles and channels and returns a watch link when a match is available. If lookup fails, you get a YouTube Music search link. The bot also checks Apple Music India for a matching title and artist. Results vary with provider availability. It does not download or convert YouTube or Apple Music audio. There is no guarantee of an MP3 or exact match for every song.

## While a service is busy

| Command | How to use it |
| --- | --- |
| `.search freepd` | Browse the first five backup titles without making a network request |
| `.search freepd 2` | Browse a different page. Pages 1–10 cover 49 recordings |
| `.play #1` | Send the first result in the same chat within five minutes |
| `.play Connecting Rainbows` | Download that exact title from Internet Archive the first time |
| `.search cached` | See up to five recent downloads still in memory |
| `.songs` | List private MP3s in a direct chat |

Automatic online MP3 search covers recordings marked CC0. The backup catalog contains selected FreePD recordings from the [Internet Archive collection](https://archive.org/details/abook-music-freepd-cc0). The bot checks each download for file size, MP3 format and expected duration.

**Audio catalog wait times.** When an audio provider returns HTTP 429 or 503, the bot respects its Retry-After value. It retries a short wait of up to six seconds once. A longer wait is shown in the chat. Without a usable value, the bot starts at 30 seconds and increases the wait after repeated limits up to 15 minutes. During a pause, new requests to that provider are held back. Other providers remain independent. A first-time download still requires the relevant provider to be online.

**Storage.** The bot keeps up to 32 MiB or 64 checked online tracks in memory for up to 24 hours. Older entries may be evicted sooner. It reuses search results for 30 minutes and empty results for two minutes. A restart or redeploy clears the cache. No tracks from previous versions are recovered. Private songs saved with `.save` or `.import on` use the configured storage directory.

**Privacy.** When needed, the bot sends normalized titles to Wikimedia Commons. On a catalog miss or error, and for `.listen`, it can send the title to Apple Music India and the title and artist to YouTube. Avoid personal information in titles. Set `LISTEN_LINKS=off` to turn off listening links. Set `YOUTUBE_SEARCH=off` to skip direct video searches and keep the YouTube Music search link. Exact matches in the backup list use a fixed Internet Archive file address. The public project URL in the User-Agent identifies the bot to providers. It defaults to the GitHub URL from the Render logs. Set `WIKIMEDIA_CONTACT` to another public HTTPS project URL if appropriate. The bot does not attach account numbers, session details or WhatsApp chat IDs to searches. Use `ONLINE_SEARCH=off` for local MP3s only.

## WhatsApp commands

| Owner command | Chat | Result |
| --- | --- | --- |
| `.play Emotional Piano` | Private or group | Sends the best matching audio file automatically |
| `.search piano` | Private or group | Lists up to five online results with durations |
| `.play #2` | Same chat | Sends the second result from your last search within five minutes |
| `.play മഴ` | Private or group | Searches for a Malayalam title |
| `.songs` or `.songs sky` | Private | Lists up to 10 saved tracks, optionally filtered |
| `.save Morning Sky` | Private | Saves an MP3 that you attach or reply to |

An exact local title wins, followed by a unique partial local match. For a different version, use `.search` followed by the title and pick its number. For a normal play request, a previously downloaded full title or an exact FreePD title is tried before Wikimedia. A failed or paused search uses matching cached or FreePD titles where available. The app limits files to 16 MiB each. Wikimedia recordings must be at least ten seconds long and have a [CC0 dedication](https://creativecommons.org/publicdomain/zero/1.0/).

## Choose one way to connect

- **Existing Baileys bot** — use A only to add the song commands to a separate project. That project keeps its own session handling. The Render session setup above uses the included standalone bot.
- **Only have the HTML page** — use B. It starts a separate, owner-only WhatsApp bot with the commands above. The original HTML simulates a chat in a browser.

### A · Add the handler to your Node.js bot

1. Copy `play.mjs`, `commons.mjs` and `youtube.mjs` beside your bot’s entry file. Keep your own package files, login and socket. Install `ytdl-core@4.11.5` and, if necessary, `baileys@7.3.1` with npm. For direct video searches, run the Python setup command below in the same directory as `youtube.mjs`.
2. Set `OWNER_NUMBER` to the owner's WhatsApp number with country code and digits only. Make sure the environment is loaded before creating the handler. You can also pass the number using `createSongHandler({ ownerNumber: yourExistingOwnerNumber })`.
3. Create one handler at startup. In an ES module, add these lines.

```js
import { createSongHandler } from './play.mjs'
const handleSong = createSongHandler()
```

For CommonJS, place the next two lines inside the existing async startup function before registering your message listener.

```js
const { createSongHandler } = await import('./play.mjs')
const handleSong = createSongHandler()
```

4. Inside your existing `messages.upsert` listener, check incoming messages before filtering on the old `!` prefix, parsing your queue or limiting the listener to DMs. Pass the full raw message. The important line is `if (await handleSong(sock, msg)) continue`. Adapt the variable names to your code. Here is the placement for a bot that processes new messages in a loop.

```js
sock.ev.on('messages.upsert', async event => {
  for (const msg of event.messages) {
    if (event.type === 'notify' && event.requestId == null) {
      try {
        if (await handleSong(sock, msg)) continue
      } catch (error) {
        console.error('Song request failed', error.name)
        continue
      }
    }
    // Keep your existing code for other messages here.
  }
})
```

If your handler processes one message per function, use `return` in place of `continue`. Use just one listener for this feature. Keep your existing entry file, dependencies and session. Restart and try `.play Connecting Rainbows` from the owner account.

### B · Start the standalone version

Use Node.js 24 and two different WhatsApp accounts. On Windows, extract the ZIP, open the folder containing `package.json` and open PowerShell there.

1. Make a local settings file with `Copy-Item .env.example .env` in PowerShell or `cp .env.example .env` in Linux. Open `.env` in a text editor. Fill in both numbers with the country code and digits only, with no spaces or plus signs. For India, use 91 followed by the 10-digit number.

| Setting | What to enter |
| --- | --- |
| OWNER_NUMBER | Your personal WhatsApp account that types the commands |
| BOT_NUMBER | Your separate WhatsApp account that sends the audio |
| DATABASE_URL | Private PostgreSQL URL. Leave blank with SESSION_DATA to use SQLite |
| SESSION_DATA | 64 hexadecimal characters from the offline key generator |
| SESSION_NAME | Optional database slot. Defaults to main |
| SESSION_IMPORT_LOCAL | Leave off unless importing a previous accessible SQLite login |
| DATA_DIR | Writable folder for uploaded tracks and local SQLite mode. Defaults to ./data |
| SONGS_DIR | Folder of existing MP3s. Defaults to ./songs |
| ONLINE_SEARCH | Enabled by default. Set to off for local files only |
| LISTEN_LINKS | Enabled by default. Set to off to disable listening links |
| YOUTUBE_SEARCH | Enabled by default. Set to off to disable direct video search |

2. Run these commands from the extracted project folder. For direct YouTube title searches, install the optional helper between `npm ci` and `npm start`. Use `npm run setup:youtube` on Linux. The equivalent Python command on Windows is `python -m pip install --disable-pip-version-check --only-binary=:all: --no-deps --upgrade --target .yt-meta yt-dlp==2026.12.12`. Use `python3` in place of `python` for Linux. Without the helper, pasted links, saved MP3s, CC0 search, Apple Music links and YouTube Music search links still work.

```sh
npm ci
npm test
npm start
```

3. On the **bot phone**, go to WhatsApp → Linked devices → Link a device → Link with phone number instead. Enter the code shown in your private terminal. Never forward the code or share the session database. If the code expires, restart the program to request a new one.
4. Wait for “WhatsApp connected”. Keep the process running. Send `.play Connecting Rainbows` from the **owner phone** to test automatic delivery. If you change settings, restart the process. You can add music while the bot runs.

### Optional · Add a private song

If the catalog lacks a title, you can add your own MP3 that you have permission to share.

1. In a private chat with the bot, attach your MP3 as a **Document**. Add the caption `.save Morning Sky` and send. Wait for “Saved”. If the app doesn't offer a caption, send the MP3 first and reply to that same file with `.save Morning Sky` within ten minutes. The bot needs to see both messages while running.
2. Go to the private chat or group that should receive it. Send `.play Morning Sky`. Open the returned MP3 document to play it. WhatsApp controls playback on each phone.
3. You can also put `Morning Sky.mp3` directly into the server's private `songs` folder. The bot scans this folder and the uploads folder for each request.

Only the owner can run these commands. The bot sends the MP3 without re-encoding it. It does not change your existing `!play` queue or start a voice chat.

### Render setup for the standalone version

Use the folder containing `package.json` as the root of a Node web service. Keep the source private. Set Node to 24, build command to `npm run build:render`, start command to `npm start`, and health path to `/ping`. Set `OWNER_NUMBER` and `BOT_NUMBER` in Environment. Render provides the port. Restrict log access. Without `PAIRING_TOKEN`, the pairing code appears in server logs. Run one instance.

For lasting local storage of uploaded MP3s and optional SQLite sessions, mount a persistent disk, for example at `/var/data`, and set `DATA_DIR=/var/data/wa-radio`. PostgreSQL mode keeps the session in the database. SQLite mode keeps it on this disk. Keep the session private. No public route serves these files. The `/ping` response confirms the web process is running. Check the connection message in the logs for WhatsApp status.

[Render Free web services](https://render.com/docs/free) can sleep after 15 idle minutes and lose local changes on spin-down, restart or deploy. They do not support persistent disks. To keep your songs and session, use a host with persistent storage or run on your PC.

### Optional preview in your pasted HTML

Copy `studio-play.js` beside the HTML file. After the original closing script tag, immediately before the closing body tag, add this line.

```html
<script src="./studio-play.js"></script>
```

Open **Live Simulator & Player**, choose **Select MP3s**, select your own files, and send `.play` followed by a title. The browser shows a local player. This preview uses only the files you select in the current tab. It does not upload MP3s to the bot, contact WhatsApp or send messages. Other simulator commands still use the page's original code.

### Checks

- If you only get YouTube Music search pages, check that the build ran the Python setup step successfully. A blocked provider, a timeout or a weak match can also cause the search link to appear. If Python is unavailable, use `npm ci` as the build command to run without the optional helper.

- If the bot ignores you, confirm the two numbers, the owner account and the bot's group membership. Test in a DM first. If WhatsApp provides only an unmapped private identifier, the command is ignored until the owner can be verified.
- To check online access separately, run `npm run check:online` after `npm ci` in this ZIP. This tests the [CC0 Emotional Piano sample](https://commons.wikimedia.org/wiki/File:Emotional_piano.wav) from Wikimedia. Use `npm run check:online -- --backup` for FreePD. Wait for any active cooldown to end before testing the affected provider. Neither command uses your WhatsApp login.
- If a saved song is missing, type `.songs` privately. Use the exact saved title or send the MP3 again. A file renamed from another format to .mp3 must be converted to MP3 first.
- Keep `.env`, `data/`, personal music and database files out of public repositories. In local SQLite mode, if logged out, stop the bot and move only the old session database and its companion files to a private backup before pairing again. Keep the uploads folder.
- `npm test` uses silent MP3s, test search results and a mock upload. No test command sends a WhatsApp message. No credentials are bundled. Database integration tests run only if you set `TEST_DATABASE_URL` to a separate disposable PostgreSQL database with trusted TLS. They use temporary sessions and create the two test tables if absent.

[Baileys pairing guide](https://baileys.wiki/authentication/pairing-code) · [Media messages](https://baileys.wiki/messaging/media-messages) · [Render disks](https://render.com/docs/disks) · [Render environment variables](https://render.com/docs/configure-environment-variables) · [Neon connection guide](https://neon.com/docs/connect/connect-from-any-app)
