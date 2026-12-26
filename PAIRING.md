# Link WhatsApp to Wabot

## On the deployed service

1. Open **Render → Wabot → Environment** and copy the value of `PAIRING_TOKEN`. Only enter it on your own HTTPS service.
2. On a computer or second device, open https://wabot-cuf9.onrender.com/ and paste the token. Select **Continue**. The same form is available at `/pair`.
3. On the phone registered to `BOT_NUMBER`, open WhatsApp. Go to **Linked devices → Link a device** and scan the QR on the other screen. To use one phone, choose **Use a phone code instead** on the page and **Link with phone number instead** in WhatsApp.
4. Wait for **WhatsApp connected** and the confirmation that the login was saved in encrypted PostgreSQL storage. Lock the page or close the tab. You can reopen it to check the connection. A saved login reconnects at startup without opening the page.

Keep the token, QR and phone code private. The public page contains only instructions and the unlock form. The browser holds the pairing token in memory during pairing, drops it on lock or completion, and locks after five minutes. The server generates the QR locally. No session export is available.

## Configuration

- Keep `DATABASE_URL`, `SESSION_DATA`, `SESSION_NAME` (default `main`) and `BOT_NUMBER` consistent across deployments. `SESSION_DATA` is the encryption key for your login. **Never enter it on the website.** Keep a private backup. Use a different WhatsApp account for `OWNER_NUMBER`.
- For a new install, generate a separate random 64-character hexadecimal `PAIRING_TOKEN` with the offline key generator. Never reuse another secret. If this token is exposed, rotate just the pairing token in Render. Without it, the website is disabled and the legacy phone-code flow uses private logs.
- Keep `link.html`, `link.js` and `pairing.mjs` beside `bot.mjs`. Run one instance on Node 24 with build command `npm run build:render`, start command `npm start` and process health check `/ping`.
- The server waits for an authenticated start request when the account is unpaired. QR rotation and page refreshes do not request phone codes. After QR expiry, wait for **Get a new QR code**. Phone requests are limited to three per process with at least one minute between requests. Respect WhatsApp rate limits.
- If WhatsApp logs the device out, check Linked devices on the phone. To deliberately pair again, choose a new unused `SESSION_NAME` and set `SESSION_IMPORT_LOCAL=off`. The previous database records stay in place. A database connection error alone does not require a new session.
- Persistence requires a running database. Free Render databases expire and free web services can sleep. A saved session cannot guarantee uninterrupted uptime or prevent WhatsApp from revoking a link.

Run `npm ci` and `npm test` locally. For database tests, use a separate disposable PostgreSQL instance with trusted TLS as `TEST_DATABASE_URL`.
