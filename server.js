const http = require('http'), fs = require('fs'), path = require('path');
const Zip = require('adm-zip');
const { transit_realtime: rt } = require('gtfs-realtime-bindings');
const BASE = 'https://opendata.hamilton.ca/';
let net = { routes: {}, lines: [], stops: [] }, trips = {}, cache = {};

function csv(text) {
  const rows = []; let row = [], v = '', q = false;
  text = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) { if (c !== '"') v += c; else if (text[i+1] === '"') v += text[++i]; else q = false; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(v); v = ''; }
    else if (c === '\n') { row.push(v); rows.push(row); row = []; v = ''; }
    else if (c !== '\r') v += c;
  }
  if (v || row.length) rows.push([...row, v]);
  const head = rows.shift().map(h => h.trim());
  return rows.map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}
async function get(url) {
  const r = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error(r.status + ' ' + url);
  return Buffer.from(await r.arrayBuffer());
}
async function loadStatic() {
  const zip = new Zip(await get(BASE + 'GTFS-Static/google_transit.zip'));
  const read = n => csv(zip.readAsText(n));
  const routes = {}, shapes = {}, used = {};
  for (const r of read('routes.txt'))
    routes[r.route_id] = { n: r.route_short_name, name: r.route_long_name, color: '#' + (r.route_color || 'f2b705') };
  trips = {};
  for (const t of read('trips.txt')) {
    trips[t.trip_id] = { route: t.route_id, to: t.trip_headsign };
    if (t.shape_id) used[t.shape_id] = t.route_id;
  }
  for (const p of read('shapes.txt'))
    (shapes[p.shape_id] ||= []).push([+p.shape_pt_sequence, +p.shape_pt_lon, +p.shape_pt_lat]);
  const lines = Object.entries(used).filter(([id]) => shapes[id]).map(([id, route]) => ({
    type: 'Feature', properties: { route, color: routes[route]?.color, n: routes[route]?.n },
    geometry: { type: 'LineString', coordinates: shapes[id].sort((a, b) => a[0] - b[0]).map(p => [p[1], p[2]]) }
  }));
  const rows = zip.readAsText('stop_times.txt').replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = rows[0].replace(/"/g, '').split(',').map(x => x.trim());
  const ti = head.indexOf('trip_id'), si = head.indexOf('stop_id'), serves = {};
  for (let i = 1; i < rows.length; i++) {
    const c = rows[i].split(',').map(x => x.replace(/"/g, '')), t = trips[c[ti]];
    if (t) (serves[c[si]] ||= new Map()).set(routes[t.route]?.n + ' to ' + t.to, t.route);
  }
  const stops = read('stops.txt').map(s => {
    const m = serves[s.stop_id] || new Map();
    return { type: 'Feature', properties: { id: s.stop_id, name: s.stop_name,
        serves: [...m.keys()].join('\n'), routes: [...new Set(m.values())] },
      geometry: { type: 'Point', coordinates: [+s.stop_lon, +s.stop_lat] } };
  });
  net = { routes, lines, stops };
}
async function feed(name) {
  const c = cache[name];
  if (c && Date.now() - c.at < 5000) return c.data;
  const data = rt.FeedMessage.decode(await get(BASE + 'GTFS-RT/GTFS_' + name + '.pb'));
  cache[name] = { at: Date.now(), data };
  return data;
}
async function vehicles() {
  return (await feed('VehiclePositions')).entity.filter(e => e.vehicle?.position).map(e => {
    const v = e.vehicle, t = trips[v.trip?.tripId] || {};
    return { id: v.vehicle?.id || e.id, label: v.vehicle?.label || '', route: v.trip?.routeId || t.route,
      to: t.to || '', time: Number(v.timestamp || 0), lon: v.position.longitude, lat: v.position.latitude };
  });
}
async function arrivals(stop) {
  const now = Date.now() / 1000, out = [];
  for (const e of (await feed('TripUpdates')).entity) {
    const u = e.tripUpdate; if (!u) continue;
    for (const s of u.stopTimeUpdate) {
      const time = Number(s.arrival?.time || s.departure?.time || 0);
      if (s.stopId === stop && time > now) {
        const t = trips[u.trip.tripId] || {};
        out.push({ route: u.trip.routeId || t.route, to: t.to || '', min: Math.round((time - now) / 60) });
      }
    }
  }
  return out.sort((a, b) => a.min - b.min).slice(0, 6);
}
loadStatic().then(() => {
  setInterval(() => loadStatic().catch(console.error), 864e5);
  const port = process.env.PORT || 3000;
  http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    try {
      let body;
      if (url.pathname === '/api/network') body = net;
      else if (url.pathname === '/api/vehicles') body = await vehicles();
      else if (url.pathname === '/api/arrivals') body = await arrivals(url.searchParams.get('stop'));
      else if (url.pathname === '/') {
        res.setHeader('content-type', 'text/html; charset=utf-8');
        return res.end(fs.readFileSync(path.join(__dirname, 'public/index.html')));
      } else { res.statusCode = 404; return res.end(); }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(body));
    } catch (e) { console.error(e.message); res.statusCode = 502; res.end('{}'); }
  }).listen(port, () => console.log('Open http://localhost:' + port));
}).catch(e => { console.error('Could not load HSR schedule:', e.message); process.exit(1); });
