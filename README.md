# WA RadioBot 2.1 · Automatic MP3 search

**If the old bot replies “The catalog is rate-limiting requests”, update the two files below.** Version 2.1 reports the affected provider, search or download step, and the wait before a new request. You can use cached tracks, a separate FreePD catalog, and private MP3s while Wikimedia is busy.

## Upgrade on Render

1. In the GitHub repository used by Render, replace `commons.mjs` and `play.mjs` together in the same folder as `bot.mjs`. Commit both in one change. Keep your existing environment variables, local music and private login data. There are no new dependencies. The two-file update keeps the old version number in the npm startup banner.
2. If Render auto-deploy is enabled, wait for that deploy. Otherwise, use **Manual Deploy → Deploy latest commit** once. On a free service, a deploy can erase session data and uploaded MP3s. Keep copies of your music and be ready to pair the bot phone again.
3. When the logs show “WhatsApp connected”, send `.play Connecting Rainbows` from the owner account. This track uses the FreePD catalog, independent of Wikimedia. Then try `.search cached` and `.play #1` in the same chat to check replay from memory.

For a new installation, follow the standalone setup below. No music API key is required.

## While a service is busy

| Command | How to use it |
| --- | --- |
| `.search freepd` | Browse the first five backup titles without making a network request |
| `.search freepd 2` | Browse a different page. Pages 1–10 cover 49 recordings |
| `.play #1` | Send the first result in the same chat within five minutes |
| `.play Connecting Rainbows` | Download that exact title from Internet Archive the first time |
| `.search cached` | See up to five recent downloads still in memory |
| `.songs` | List private MP3s in a direct chat |

The bot only offers matching titles. If a requested song is unavailable, pick another title or send an MP3 that you have permission to share. Automatic online search covers recordings marked CC0. The backup catalog contains selected FreePD recordings from the [Internet Archive collection](https://archive.org/details/abook-music-freepd-cc0). The bot checks each download for file size, MP3 format and expected duration.

**Wait times.** When a provider returns HTTP 429 or 503, the bot respects its Retry-After value. It retries a short wait of up to six seconds once. A longer wait is shown in the chat. Without a usable value, the bot starts at 30 seconds and increases the wait after repeated limits up to 15 minutes. During a pause, new requests to that provider are held back. Other providers remain independent. A first-time download still requires the relevant provider to be online.

**Storage.** The bot keeps up to 32 MiB or 64 checked online tracks in memory for up to 24 hours. Older entries may be evicted sooner. It reuses search results for 30 minutes and empty results for two minutes. A restart or redeploy clears the cache. No tracks from previous versions are recovered. Private songs saved with `.save` use the configured storage directory.

**Privacy.** The bot sends normalized titles to Wikimedia Commons when an online lookup is needed. Exact matches in the backup list use a fixed Internet Archive file address. The public project URL in the User-Agent identifies the bot to providers. It defaults to the GitHub URL from the Render logs. Set `WIKIMEDIA_CONTACT` to another public HTTPS project URL if appropriate. No phone numbers, session details or WhatsApp chat IDs are included in search requests. Use `ONLINE_SEARCH=off` for local MP3s only.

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

- **Existing Baileys bot** — use A to keep your other commands, queue and login.
- **Only have the HTML page** — use B. It starts a separate, owner-only WhatsApp bot with the commands above. The original HTML simulates a chat in a browser.

### A · Add the handler to your Node.js bot

1. Copy both `play.mjs` and `commons.mjs` beside your bot's entry file. In the bot project, run `npm install --save-exact baileys@7.3.1` if you do not already have that version under the name `baileys`. This helper uses Baileys for audio inspection and message downloads. It reuses your existing socket. Keep your own login code.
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
| DATA_DIR | Writable folder for the private session and uploaded tracks. Defaults to ./data |
| SONGS_DIR | Folder of existing MP3s. Defaults to ./songs |
| ONLINE_SEARCH | Enabled by default. Set to off for local files only |

2. Run these commands from the extracted project folder.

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
2. Go to the private chat or group that should receive it. Send `.play Morning Sky`. Tap the play button on the returned audio. WhatsApp controls playback on each phone.
3. You can also put `Morning Sky.mp3` directly into the server's private `songs` folder. The bot scans this folder and the uploads folder for each request.

Only the owner can run these commands. The bot sends the MP3 without re-encoding it. It does not change your existing `!play` queue or start a voice chat.

### Render setup for the standalone version

Use the folder containing `package.json` as the root of a Node web service. Keep the source private. Set Node to 24, build command to `npm ci`, start command to `npm start`, and health path to `/ping`. Set `OWNER_NUMBER` and `BOT_NUMBER` in Environment. Render provides the port. The pairing code appears in server logs, so restrict log access. Run one instance.

For lasting storage, mount a persistent disk, for example at `/var/data`, and set `DATA_DIR=/var/data/wa-radio`. That directory contains both your linked-device session and MP3s added over WhatsApp. Keep the session private. No public route serves these files. The `/ping` response confirms the web process is running. Check the connection message in the logs for WhatsApp status.

[Render Free web services](https://render.com/docs/free) can sleep after 15 idle minutes and lose local changes on spin-down, restart or deploy. They do not support persistent disks. To keep your songs and session, use a host with persistent storage or run on your PC.

### Optional preview in your pasted HTML

Copy `studio-play.js` beside the HTML file. After the original closing script tag, immediately before the closing body tag, add this line.

```html
<script src="./studio-play.js"></script>
```

Open **Live Simulator & Player**, choose **Select MP3s**, select your own files, and send `.play` followed by a title. The browser shows a local player. This preview uses only the files you select in the current tab. It does not upload MP3s to the bot, contact WhatsApp or send messages. Other simulator commands still use the page's original code.

### Checks

- If the bot ignores you, confirm the two numbers, the owner account and the bot's group membership. Test in a DM first. If WhatsApp provides only an unmapped private identifier, the command is ignored until the owner can be verified.
- To check online access separately, run `npm run check:online` after `npm ci` in this ZIP. This tests the [CC0 Emotional Piano sample](https://commons.wikimedia.org/wiki/File:Emotional_piano.wav) from Wikimedia. Use `npm run check:online -- --backup` for FreePD. Wait for any active cooldown to end before testing the affected provider. Neither command uses your WhatsApp login.
- If a saved song is missing, type `.songs` privately. Use the exact saved title or send the MP3 again. A file renamed from another format to .mp3 must be converted to MP3 first.
- Keep `.env`, `data/`, personal music and database files out of public repositories. If logged out, stop the bot and move only the old session database and its companion files to a private backup before pairing again. Keep the uploads folder.
- `npm test` uses silent MP3s, test search results and a mock upload. No test command sends a WhatsApp message. No credentials are bundled.

[Baileys pairing guide](https://baileys.wiki/authentication/pairing-code) · [Media messages](https://baileys.wiki/messaging/media-messages) · [Render disks](https://render.com/docs/disks)
