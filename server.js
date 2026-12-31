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
const GO_ZIP = 'https://assets.metrolinx.com/raw/upload/Documents/Metrolinx/Open%20Data/GO-GTFS.zip';
const KEY = process.env.GO_API_KEY;
const parts = {};
// Rough Hamilton outline, leaving out Burlington
const inHamilton = (lat, lon) => lon > -80.25 && lat > 43.05 && lat < 43.47 && lon < (lat < 43.29 ? -79.62 : -79.87);
// Hamilton GO Centre stands in for "downtown"
const km = (lat, lon) => Math.hypot((lat - 43.2526) * 111, (lon + 79.8687) * 81);
function nearest(pts, lon, lat) {
  let best = 0, d = Infinity;
  pts.forEach((p, i) => { const x = (p[1] - lon) ** 2 + ((p[2] - lat) * 1.37) ** 2; if (x < d) { d = x; best = i; } });
  return best;
}
// "in" = still heading to downtown, "out" = leaving it
function direction(shape, lon, lat) {
  if (!shape) return '';
  if (shape.hub >= 0) return nearest(shape.pts, lon, lat) < shape.hub ? 'in' : 'out';
  return shape.toward;
}
async function loadAgency(agency) {
  const go = agency === 'go', pre = go ? 'go:' : '';
  const zip = new Zip(await get(go ? GO_ZIP : BASE + 'GTFS-Static/google_transit.zip'));
  const read = n => csv(zip.readAsText(n));
  const rows = zip.readAsText('stop_times.txt').replace(/^\uFEFF/, '').split(/\r?\n/);
  const head = rows[0].replace(/"/g, '').split(',').map(x => x.trim());
  const ti = head.indexOf('trip_id'), si = head.indexOf('stop_id');
  const cells = i => rows[i].split(',').map(x => x.replace(/"/g, ''));
  const allStops = read('stops.txt'), allTrips = read('trips.txt');
  let keep = null;
  if (go) {
    const local = new Set(allStops.filter(s => inHamilton(+s.stop_lat, +s.stop_lon)).map(s => s.stop_id));
    keep = new Set();
    for (let i = 1; i < rows.length; i++) { const c = cells(i); if (local.has(c[si])) keep.add(c[ti]); }
  }
  const routes = {}, shapes = {}, used = {}, mine = {}, serves = {};
  for (const t of allTrips) {
    if (keep && !keep.has(t.trip_id)) continue;
    mine[t.trip_id] = { route: pre + t.route_id, to: t.trip_headsign, shape: t.shape_id };
    if (t.shape_id) used[t.shape_id] = pre + t.route_id;
  }
  const wantedRoutes = new Set(Object.values(mine).map(t => t.route));
  for (const r of read('routes.txt')) if (wantedRoutes.has(pre + r.route_id))
    routes[pre + r.route_id] = { agency, n: r.route_short_name, name: r.route_long_name,
      color: '#' + (r.route_color || (go ? '00853f' : 'f2b705')) };
  for (const p of read('shapes.txt')) if (used[p.shape_id])
    (shapes[p.shape_id] ||= []).push([+p.shape_pt_sequence, +p.shape_pt_lon, +p.shape_pt_lat]);
  const info = {}, lines = [];
  for (const [id, pts] of Object.entries(shapes)) {
    pts.sort((a, b) => a[0] - b[0]);
    const dist = pts.map(p => km(p[2], p[1])), min = dist.reduce((m, d) => Math.min(m, d));
    const hub = min < 0.7 ? dist.indexOf(min) : -1;
    info[id] = { pts, hub, toward: dist[dist.length - 1] < dist[0] ? 'in' : 'out' };
    const cut = hub >= 0 ? [['in', pts.slice(0, hub + 1)], ['out', pts.slice(hub)]] : [[info[id].toward, pts]];
    for (const [dir, seg] of cut) if (seg.length > 1) lines.push({ type: 'Feature',
      properties: { agency, dir, route: used[id], color: routes[used[id]]?.color, n: routes[used[id]]?.n },
      geometry: { type: 'LineString', coordinates: seg.map(p => [p[1], p[2]]) } });
  }
  const where = Object.fromEntries(allStops.map(s => [s.stop_id, s])), dirs = {}, done = new Set();
  for (let i = 1; i < rows.length; i++) {
    const c = cells(i), t = mine[c[ti]], at = where[c[si]];
    if (!t || !at) continue;
    (serves[c[si]] ||= new Map()).set(routes[t.route]?.n + ' to ' + t.to, t.route);
    const key = t.shape + '|' + c[si];
    if (done.has(key)) continue;
    done.add(key);
    (dirs[c[si]] ||= new Set()).add(direction(info[t.shape], +at.stop_lon, +at.stop_lat));
  }
  const stops = allStops.filter(s => serves[s.stop_id]).map(s => ({ type: 'Feature',
    properties: { agency, id: pre + s.stop_id, name: s.stop_name, dirs: [...(dirs[s.stop_id] || [])],
      serves: [...serves[s.stop_id].keys()].join('\n'), routes: [...new Set(serves[s.stop_id].values())] },
    geometry: { type: 'Point', coordinates: [+s.stop_lon, +s.stop_lat] } }));
  parts[agency] = { routes, lines, stops, trips: mine, shapes: info };
}
async function loadStatic() {
  await Promise.all(['hsr', 'go'].map(a => loadAgency(a).catch(e => console.error(a, 'schedule failed:', e.message))));
  const all = Object.values(parts);
  if (!parts.hsr) throw new Error('HSR schedule unavailable');
  net = { routes: Object.assign({}, ...all.map(p => p.routes)),
    lines: all.flatMap(p => p.lines), stops: all.flatMap(p => p.stops) };
  trips = parts;
}
async function feed(agency, name) {
  const key = agency + name, c = cache[key];
  if (c && Date.now() - c.at < 5000) return c.data;
  const url = agency === 'go'
    ? 'https://api.openmetrolinx.com/OpenDataAPI/api/V1/Gtfs.proto/Feed/' + name.replace(/s$/, '') + '?key=' + KEY
    : BASE + 'GTFS-RT/GTFS_' + name + '.pb';
  let data;
  try { data = rt.FeedMessage.decode(await get(url)); }
  catch (e) { throw new Error(agency + ' ' + name + ' feed failed: ' + String(e.message).replace(KEY, '***')); }
  cache[key] = { at: Date.now(), data };
  return data;
}
async function vehiclesFor(agency) {
  const pre = agency === 'go' ? 'go:' : '', p = trips[agency];
  if (!p) return [];
  return (await feed(agency, 'VehiclePositions')).entity.filter(e => e.vehicle?.position).map(e => {
    const v = e.vehicle, t = p.trips[v.trip?.tripId] || {};
    return { id: pre + (v.vehicle?.id || e.id), label: v.vehicle?.label || '',
      route: t.route || pre + v.trip?.routeId, to: t.to || '', time: Number(v.timestamp || 0),
      dir: direction(p.shapes[t.shape], v.position.longitude, v.position.latitude),
      bearing: v.position.bearing || 0, lon: v.position.longitude, lat: v.position.latitude };
  }).filter(v => agency === 'hsr' || p.routes[v.route]);
}
async function vehicles() {
  const jobs = [vehiclesFor('hsr')];
  if (KEY) jobs.push(vehiclesFor('go'));
  const results = await Promise.allSettled(jobs);
  results.forEach(r => r.reason && console.error(r.reason.message));
  if (results.every(r => r.status === 'rejected')) throw new Error('No live feeds');
  return results.flatMap(r => r.value || []);
}
async function arrivals(stop) {
  const go = stop.startsWith('go:'), agency = go ? 'go' : 'hsr', id = stop.replace('go:', '');
  if (go && !KEY) return [];
  const now = Date.now() / 1000, out = [];
  for (const e of (await feed(agency, 'TripUpdates')).entity) {
    const u = e.tripUpdate; if (!u) continue;
    for (const s of u.stopTimeUpdate) {
      const time = Number(s.arrival?.time || s.departure?.time || 0);
      if (s.stopId === id && time > now) {
        const t = trips[agency].trips[u.trip.tripId] || {};
        out.push({ route: t.route || (go ? 'go:' : '') + u.trip.routeId, to: t.to || '', min: Math.round((time - now) / 60) });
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
