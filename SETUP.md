# Wabot · Official YouTube search

The bot uses the YouTube Data API for public track searches. The encrypted WhatsApp login is managed separately. See [the pairing guide](PAIRING.md) for device setup.

## Install on Render

1. Open [YouTube Data API v3 in Google Cloud](https://console.cloud.google.com/apis/library/youtube.googleapis.com). Select or create a project and click **Enable**.
2. In [Credentials](https://console.cloud.google.com/apis/credentials), choose **Create credentials → API key**. Edit that key and restrict its API access to **YouTube Data API v3**. Keep the key private. Public searches use a project key, so there is no need to sign the bot into your YouTube account.
3. In the [Render dashboard](https://dashboard.render.com/) select your service. Choose **Environment → Edit → Add variable** and set `YOUTUBE_API_KEY`. Keep your existing WhatsApp and database variables. Never paste a key into GitHub or WhatsApp.
4. Use Node 24 with `npm run build:render` and `npm start`. No Python dependency is required.
5. Deploy the updated configuration and wait for the service to go live. If a deploy is already in progress, check that it includes your latest changes.
6. From the owner account, try `.yt OM SPECIAL DUTY`. A close match gives a YouTube watch link. Otherwise you get a YouTube Music search link. The bot replies where you typed the command. Check the Render logs if every result is a search page.
7. After verifying the new version, remove an old YouTube cookie secret from Render if you added one just for this bot and no other code needs it. The two replacement modules never read that file. The YouTube API does not supply MP3 audio.

## Commands

| Command | What the bot does |
| --- | --- |
| `.yt OM SPECIAL DUTY` | Searches YouTube directly by title. Add an artist for a more specific query |
| `.yt മഴ പാട്ട്` | Searches using Malayalam text |
| `.listen OM SPECIAL DUTY` | Checks Apple Music India for title and artist information and offers listening links |
| `.play OM SPECIAL DUTY` | Tries your saved MP3s, then matching CC0 audio. Otherwise it sends listening links |
| `.mp3 My Song` | Sends a matching saved or CC0 MP3 as a named document. This command does not return a streaming link |
| `.save My Song` | Saves your shareable MP3 in the owner’s private chat. Use the command as a document caption or in reply to the recent file |
| `.songs` | Shows your saved titles privately |

## Configuration and limits

- Public title search uses the [YouTube Data API v3 search endpoint](https://developers.google.com/youtube/v3/docs/search/list). It sends title text and optionally an artist and country code to Google. WhatsApp message IDs, phone numbers and session credentials are excluded. Do not put personal information in a query.
- `YOUTUBE_REGION` defaults to `IN` for India. `ONLINE_SEARCH`, `LISTEN_LINKS` and `YOUTUBE_SEARCH` default to `on`. Set `ONLINE_SEARCH=off` for local-only operation. The earlier downloader setting `YTDLP_DOWNLOAD` has no effect in this update.
- Missing API key, no close match, timeouts, temporary throttling or quota exhaustion cause a search-page fallback. If you see HTTP 403, check API enablement, restrictions and quota in Google Cloud. For HTTP 429, allow the cooldown to finish. Repeating the request does not increase your quota.
- The in-memory cache keeps successful matches for one hour and misses for five minutes. Concurrent copies of a request share one lookup. The bot limits YouTube requests to ten per minute and respects Retry-After. No cookie or sign-in token is involved.
- The existing encrypted WhatsApp session continues using your database and key. If WhatsApp revokes a linked device, re-pair it. Do not rotate `SESSION_DATA` just to update YouTube.
- This update changes the YouTube part of `.play` to public listening links. The audio sources are your own uploaded files and eligible CC0 recordings. There is no YouTube audio extraction or cookie renewal.

## Verify locally

Use Node.js 24. Run `npm ci` and `node --test test/youtube-api.test.mjs`. The tests use mock responses and simulated WhatsApp messages. No API key or linked WhatsApp device is needed to run these tests.

[Google API setup](https://developers.google.com/youtube/v3/getting-started) · [API key safety](https://cloud.google.com/docs/authentication/api-keys-best-practices) · [Render environment settings](https://render.com/docs/configure-environment-variables)
