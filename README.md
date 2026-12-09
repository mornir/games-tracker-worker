# Games Tracker API

This Cloudflare Worker provides a small REST API for the Android game-tracking
app. It keeps Twitch credentials and IGDB communication on the server; clients
cannot send arbitrary IGDB queries.

## Configure and run

The local `.dev.vars` file should contain the provided credentials:

```dotenv
TWITCH_CLIENT_ID="your-client-id"
TWITCH_CLIENT_SECRET="your-client-secret"
IGDB_MCP_CLIENT_ID="your-igdb-mcp-client-id"
IGDB_MCP_CLIENT_SECRET="your-igdb-mcp-client-secret"
OPENAI_API_KEY="your-openai-api-key"
```

Keep `.dev.vars` private; it is ignored by Git. For a deployed Worker, set the
credentials as Cloudflare secrets:

```powershell
pnpm exec wrangler secret put TWITCH_CLIENT_ID
pnpm exec wrangler secret put TWITCH_CLIENT_SECRET
pnpm exec wrangler secret put IGDB_MCP_CLIENT_ID
pnpm exec wrangler secret put IGDB_MCP_CLIENT_SECRET
pnpm exec wrangler secret put OPENAI_API_KEY
pnpm run deploy
```

Start the local Worker with `pnpm run dev`.

## Endpoints

- `GET /health` returns `{ "status": "ok" }`.
- `GET /games/search?q=zelda` searches by IGDB relevance and game-name prefix,
  with exact title matches first, returning `{ "games": [...] }`. Duplicate
  games are removed by ID, and results from any successful search are returned
  if another search fails.
- `GET /games/123` returns `{ "game": {...} }` with detailed game information,
  including a `time_to_beat` object with `hastily`, `normally`, and
  `completely` estimates in seconds and a submission `count`. The property is
  `null` when IGDB has no estimate or its Time to Beat request fails. The
  endpoint returns a JSON `404` error if the game does not exist.
- `POST /discover` accepts a GamePlaylist library export JSON body with a
  non-empty `games` array. It uses the library's ratings and game details to
  ask for ten recommendations and returns all eligible recommendations the AI
  provides, even if there are fewer than ten. Recommendations similar to
  disliked games are omitted. If none are available, it returns
  `{ "recommendations": [] }`; the Android app can display “No recommendation
  could be found.”

  ```json
  {
    "recommendations": [
      {
        "name": "Example Game",
        "gameId": 12345,
        "reason": "You rated several choice-driven RPGs highly, and this is known for its branching story."
      }
    ]
  }
  ```

  The model searches IGDB for each recommendation; `gameId` is `null` when it
  cannot confidently identify a match. Configure `OPENAI_API_KEY`,
  `IGDB_MCP_CLIENT_ID`, and `IGDB_MCP_CLIENT_SECRET` as local `.dev.vars`
  values or Cloudflare secrets. The Worker fetches and caches MCP access tokens.
  Invalid request bodies return `400`; missing credentials return `500`; OAuth,
  OpenAI, MCP, or invalid-recommendation errors return `502`.
  Personalized responses are not cached.

Successful game responses are cached for up to five minutes at the edge and one
minute in clients. Errors are returned as JSON and are not cached. Other paths,
including the former generic `/v4/...` proxy, return `404`.
