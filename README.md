# FlipIt

## Run locally

The room-code feature needs the included Node.js server; opening `index.html` directly will not connect devices.

1. Install Node.js 18 or newer.
2. From this folder, run `node server.js`.
3. Open `http://localhost:3000`.
4. To play from another device on the same network, open the server computer's LAN address on port 3000 (for example, `http://192.168.1.20:3000`).

Create a room on one device and enter its six-character code on the other. Both players get separate boards for the same hidden word; the first correct answer wins. The server validates guesses and never sends the hidden word before the round ends.

## Play across the internet

Deploy this folder to a Node.js host that supports long-running HTTP servers and set its `PORT` environment variable if required by the host. Both players must be able to reach that server over HTTPS. If the game page is hosted separately, enter the server's base URL (without a path) in the Friend room settings on each device. Set `ALLOWED_ORIGIN` to the exact game-site origin when deploying separately, such as `https://flipit.example.com`.

Rooms are held in memory and expire after one hour without activity. Restarting the server clears active rooms. This lightweight server is intended for casual private games, not as a hardened public matchmaking service.

Completed online room duels are recorded in the cloud leaderboard. By default, the server writes `flipit-leaderboard.json` beside `server.js`; set `LEADERBOARD_FILE` to a writable persistent-volume path when deploying to a host with an ephemeral filesystem. Scores are recorded by the game server, not accepted from browser submissions. Guest profiles are stored per browser and are not accounts, so they do not sync across devices.

## Admin dashboard

Set an administrator password of at least 12 characters before starting the server:

```sh
ADMIN_PASSWORD="use-a-long-unique-secret-here" node server.js
```

Open `/admin` on the Node server to view in-memory room, player, round, and guess statistics. The dashboard can close an individual room or remove all finished rooms. Metrics reset when the server restarts, and the dashboard does not display room answers. Admin sign-in is rate-limited and uses an in-memory, 30-minute HttpOnly/SameSite session; access is unavailable until a 12-character `ADMIN_PASSWORD` is configured.

On GitHub Pages, open `/admin` and choose **Connect JSONBin** instead. Enter the bin ID and Master Key when prompted; the key is held in browser memory only and cleared on sign-out or tab close. This static mode can toggle Christmas mode and publish updates, but cannot provide server statistics or room controls. The player pages use the configured public bin ID to check Christmas mode, redirect `index.html` to `christmas.html` when it is on, and display new announcements. The bin must allow public reads for visitors; otherwise the pages cannot check the mode or load updates. Never put the Master Key in a player link or public file.

To use the holiday switch and player announcements, create a JSONBin containing an object such as:

```json
{
  "christmasMode": false,
  "updates": []
}
```

Configure its bin ID and master key on the server:

```sh
JSONBIN_BIN_ID="your-bin-id" \
JSONBIN_API_KEY="your-jsonbin-master-key" \
ADMIN_PASSWORD="use-a-long-unique-secret-here" \
node server.js
```

The admin switch updates `christmasMode` and the update editor appends published announcements to `updates`, preserving all other JSONBin fields. New announcements appear in a welcome modal on both `index.html` and `/christmas.html`; each browser sees an announcement once, and the Christmas page’s Updates button opens the latest ten. When Christmas mode is enabled, `index.html` redirects to the Christmas page. Keep the JSONBin key server-side; it is never sent to browsers. Without both JSONBin settings, the admin page still works but displays that JSONBin is not configured. Use HTTPS for admin access outside localhost. If TLS terminates at a trusted reverse proxy, set `TRUST_PROXY=true` so the admin session cookie receives the `Secure` attribute. Only enable that option when the server is actually behind a trusted proxy.
