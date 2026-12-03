// Citi Bike proxy for bikelanes.nyc.
//
// The upstream GBFS feeds are ~0.8 MB (station_information) and ~1 MB
// (station_status), served uncompressed. This Worker slims them into two
// compact, edge-cached JSON endpoints:
//
//   GET /api/citibike/stations  {v, s: [[lon, lat, name], ...]}   cached 1h
//   GET /api/citibike/status    {v, t, s: [[classic, ebikes, docks, state], ...]}  cached 60s
//
// `status.s[i]` lines up with `stations.s[i]`. `v` identifies the station list;
// when the client sees a different `v` in status it refetches stations.
// state: 1 = renting, 0 = installed but not renting, -1 = not installed / no status.

const GBFS = "https://gbfs.lyft.com/gbfs/2.3/bkn/en/";
const STATIONS_TTL = 3600;
const STATUS_TTL = 60;

async function upstream(feed, ttl) {
  const res = await fetch(GBFS + feed, { cf: { cacheTtl: ttl, cacheEverything: true } });
  if (!res.ok) throw new Error(`${feed}: HTTP ${res.status}`);
  return (await res.json()).data.stations;
}

// Stable station order + a short version hash of that order (FNV-1a).
async function stationList() {
  const info = await upstream("station_information.json", STATIONS_TTL);
  info.sort((a, b) => (a.station_id < b.station_id ? -1 : a.station_id > b.station_id ? 1 : 0));
  let h = 0x811c9dc5;
  for (const s of info) {
    for (let i = 0; i < s.station_id.length; i++) {
      h ^= s.station_id.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
  }
  return { info, v: (h >>> 0).toString(36) };
}

const round5 = (n) => Math.round(n * 1e5) / 1e5;

async function buildStations() {
  const { info, v } = await stationList();
  return { v, s: info.map((s) => [round5(s.lon), round5(s.lat), s.name]) };
}

async function buildStatus() {
  const [{ info, v }, status] = await Promise.all([
    stationList(),
    upstream("station_status.json", STATUS_TTL),
  ]);
  const byId = new Map(status.map((s) => [s.station_id, s]));
  const s = info.map((i) => {
    const st = byId.get(i.station_id);
    if (!st || !st.is_installed) return [0, 0, 0, -1];
    const ebikes = st.num_ebikes_available || 0;
    const classic = Math.max(0, (st.num_bikes_available || 0) - ebikes);
    return [classic, ebikes, st.num_docks_available || 0, st.is_renting ? 1 : 0];
  });
  return { v, t: Math.floor(Date.now() / 1000), s };
}

const ROUTES = {
  "/api/citibike/stations": [buildStations, STATIONS_TTL],
  "/api/citibike/status": [buildStatus, STATUS_TTL],
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const route = ROUTES[url.pathname];
    if (!route || request.method !== "GET") {
      return new Response("Not found", { status: 404 });
    }
    const [build, ttl] = route;

    // Cache the built response at the edge, keyed on path only (ignore query).
    const cache = caches.default;
    const key = new Request(url.origin + url.pathname);
    let res = await cache.match(key);
    if (res) return res;

    try {
      const body = JSON.stringify(await build());
      res = new Response(body, {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          // Browser holds it briefly; the edge copy (s-maxage) serves everyone else.
          "Cache-Control": `public, max-age=${Math.min(ttl, 300) / 2}, s-maxage=${ttl}`,
          "Access-Control-Allow-Origin": "*",
        },
      });
      ctx.waitUntil(cache.put(key, res.clone()));
      return res;
    } catch (err) {
      return new Response(JSON.stringify({ error: String(err.message || err) }), {
        status: 502,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
      });
    }
  },
};
