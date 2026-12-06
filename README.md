# Flight Radar

Live map of aircraft around you or any place you search.

## Run it

```
python server.py
```

Then open http://localhost:8000. Stop it with Ctrl+C.

No installs needed, only Python 3.

## Put it online (Render, free)

1. Push this folder to a GitHub repository.
2. On https://render.com, sign in with GitHub, then choose **New → Blueprint** and pick the repository.
   Render reads `render.yaml` and sets everything up.
3. After a couple of minutes you get an `https://….onrender.com` address.

Every push to GitHub redeploys the site automatically.
On the free plan the site sleeps after 15 minutes without visitors, so the next first visit takes about a minute to load.

## How it works

```
Browser (public/)  ──►  server.py  ──►  adsb.fi      live planes (backup: adsb.lol)
                                    ──►  adsbdb.com   flight route (from → to)
                                    ──►  Nominatim    place search
```

- `server.py`: tiny Python server. It serves the page and passes requests on to the free APIs, with caching and rate limits.
- `public/index.html`: page layout
- `public/style.css`: look and feel
- `public/app.js`: map, list, details card, auto-refresh every 10 s, and smooth plane movement between refreshes

## Limits of free data

- Coverage depends on volunteer receivers, so some regions show fewer planes.
- Routes come from a community database. Private, cargo and military flights often show "Route unknown".
- adsb.fi allows about 1 request per second. The server keeps to that.
