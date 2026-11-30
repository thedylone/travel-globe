# Planner sync server

A small [Cloudflare Worker](https://developers.cloudflare.com/workers/) that lets several phones share a plan
in the trip planner and change it together. It runs on Cloudflare's free plan. There are no accounts:
**Share** in the planner makes a random 16-character code that is the share link, and the Worker keeps only a
hash of it. Anyone with the link can see and change that plan, and nobody else can.

Each shared plan lives in its own [Durable Object](https://developers.cloudflare.com/durable-objects/), which
handles one request at a time. A phone's save says which version it was based on; if someone else saved first,
the save is turned away with the newest version, and the phone merges the two (`src/planner/merge.ts`) and
sends that. So two people editing at once never overwrite each other's changes.

The planner works without it. Until `sync:` is set in `site.yaml`, there's no Share button and plans stay on
each phone.

## One-time setup

You need a free Cloudflare account and Node.js. Run these from the `worker/` folder of a clone of this repo.

1. **Sign in to Cloudflare**

   ```sh
   npx wrangler@4 login
   ```

2. **Check the allowed origins** in `wrangler.toml`. `ALLOWED_ORIGINS` must list your site's address exactly,
   with no path or trailing slash (`https://travel.thedylone.com`, or `https://<you>.github.io`).
   `http://localhost:5173` is there for `npm run dev`.

3. **Deploy**

   ```sh
   npx wrangler@4 deploy
   ```

   It prints the Worker's address, like `https://planner-sync.<your-subdomain>.workers.dev`. The Durable
   Object needs no setup of its own: the deploy makes it.

4. **Check it's up**

   ```sh
   curl -i https://planner-sync.<your-subdomain>.workers.dev/plans/00000000-0000-0000-0000-000000000000
   ```

   A `401` with `missing or bad token` means it's working.

5. **Point the site at it**: add `sync: https://plan.thedylone.com` (its own domain, see below; or
   `https://planner-sync.<your-subdomain>.workers.dev`) to your data repo's `site.yaml` and push. Once the site has rebuilt, plans in the planner have a **Share** button.

## API

```
GET /shared                    -> { version, plan, picture? }
PUT /shared  { version, plan } -> { version, plan, picture? }; 409 with the newest if `version` isn't it
PUT /shared/picture  (JPEG/PNG) -> { picture }: the trip's link-preview picture
DELETE /shared                 -> { deleted: true }: the plan and its picture, gone for everyone
GET /<code>                    -> the share link's page (below)
GET /<code>/picture            -> the trip's picture
POST /mcp                      -> the connector for AI agents (below)
GET /flight?number=SQ636&date=2026-12-20 -> { flights: [...] }: a flight's airports and times (below)
```

The API takes `Authorization: Bearer <code>`. A `PUT` with version 0 makes the plan. Plans shared before codes
use `/plans/<id>` and `/plans/<id>/picture` with their 64-character secret instead, and their links are
`/p/<id>.<secret>`; they work the same way.

## Share links and link previews

A share link is `https://<the Worker's address>/<code>`, e.g. `https://plan.thedylone.com/Xk3f9QmT2aLp7RvB`. Chat apps don't run scripts, so
to show a preview they read the page's tags: the Worker answers with the plan's name, dates and first few places,
and its picture, then sends the browser on to `PLANNER_URL#join=<code>`. The picture (title, dates and the route
through the trip's places) is drawn by a phone in the planner when the trip is shared and whenever what it shows
changes, and kept with the plan; until there is one, the planner's own (`planner/preview.png`, made with the
site) is used. The plan only shows for the right code, and the page is never cached or indexed. Whoever gets the
link (and the chat app making its preview) can see the plan anyway.

`PLANNER_URL` in `wrangler.toml` is where the planner is. Links from before previews (`/planner/#join=…`) still work,
just without the trip's own preview.

### Its own domain

`routes` in `wrangler.toml` gives the Worker an address of its own (`plan.thedylone.com`), which keeps share
links short. The deploy makes the domain and its DNS record, as long as the domain's DNS is on Cloudflare; for
another domain, change the pattern. The workers.dev address stays on too (`workers_dev = true`), so links made
with it keep working. Once it's deployed, point `sync:` in `site.yaml` at the new address. Remove `routes` to do
without.

## Planning with an AI agent

`/mcp` is a connector ([MCP server](https://modelcontextprotocol.io)) that lets an AI assistant like Claude read
and change shared trips, so it can plan one with you. Add it once, then give the assistant a trip's share link and
ask: "plan three days in Kyoto on this trip", "move the temples to day 2", "add a rest day after Osaka".

- **Claude (web, desktop or phone)**: Settings → Connectors → Add custom connector, with the URL
  `https://plan.thedylone.com/mcp`. It has no sign-in.
- **Claude Code**: `claude mcp add --transport http trip-planner https://plan.thedylone.com/mcp`
- **Other assistants**: any that take a "Streamable HTTP" MCP server, at the same address.

Its tools: `get_trip`, `create_trip`, `update_trip` (title, dates, countries), `add_places`, `update_place`,
`move_place`, `remove_place`, `add_day`, `remove_day`, `move_day` and `search_places`. Every tool but
`create_trip` and `search_places` takes the share link, which is the key to the trip just as it is for a phone:
the connector has no access to anything without one, and there's no list of trips. `create_trip` makes a new
shared trip and gives its link; opening that on a phone adds it to the planner there.

The assistant's changes are saved like a phone's, so they show on every phone with the trip open within about 15
seconds, and merge with what someone changes at the same time. Places it adds without a location are looked up
on the map (Photon, as the planner's search does), near the place before them; it's told what was found, to fix
if it's the wrong one. Trips can't be deleted through it. The trip's link-preview picture is drawn by a phone,
so it catches up with the assistant's changes the next time a phone has the trip open.

## Looking up flights

In the planner, typing a flight's number and date into **Flights & hotels** fills in where it leaves from and
lands, and when. The Worker asks [AeroDataBox](https://aerodatabox.com) through RapidAPI, so the key stays on
the Worker and the site never sees it. Only pages from `ALLOWED_ORIGINS` can use it.

RapidAPI's free **Basic** plan has 400 units a month (a look-up costs 2, so about 200 flights), at most one a
second, and has schedules up to a year ahead. Each answer is cached for a day (a flight that isn't found, for
six hours), so the same flight asked again, on any phone, is free. Far ahead, AeroDataBox's schedules have gaps (in
November 2026 it had SQ 636 for May 2027 but SQ 635 only to late April), so a flight more than about four months
off that it doesn't have is filled in from the same weekday's flight on the latest week it has
(trying up to three weeks, a look-up each, once), and the planner says whose times they are. When there's no key, the free look-ups run
out, or it doesn't answer, the planner says so and the flight can be typed in by hand.

To turn it on:

1. Sign up at [rapid.aerodatabox.com](https://rapid.aerodatabox.com), subscribe to the free **Basic** plan, and
   copy your `X-RapidAPI-Key`.
2. From `worker/`, save it on the Worker (it asks for the key) and deploy:

   ```sh
   npx wrangler@4 secret put FLIGHTS_KEY
   npx wrangler@4 deploy
   ```

## Deleting shared plans

Deleting a shared plan in the planner asks whether to delete it for everyone with the link too. That deletes it
from the server, and the link stops working; other phones keep their copy, no longer shared, and say so. There's
no list of plans to delete from on Cloudflare: each plan's room is named after a hash of its code.

## Limits

The free plan allows 100,000 requests and 100,000 rows written a day. A phone syncs a shared plan every 15
seconds while it's open on screen (a read, not a write) and a moment after each change, so two people planning
for hours stay far below that. Past a limit, syncing stops until midnight UTC, and the planner says it couldn't
sync; nothing is charged.

## Changing the code

The Worker is `src/index.ts` (started from `src/main.ts`), and the connector for AI agents `src/mcp.ts`; their tests (`src/index.test.ts`) run with `npm test` from the repo root, along with
the planner's sync and merge tests (`src/planner/sync.test.ts`). Run `npx wrangler@4 deploy` again after
changing it.
