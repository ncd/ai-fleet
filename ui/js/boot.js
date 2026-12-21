// Chooses MOCK or LIVE mode. LIVE only when served by a Hub (it answers /app/config.json).
// In LIVE mode the mock data and the simulator are never imported.
const res = await fetch('./config.json', { cache: 'no-store' }).catch(() => null);
const cfg = res && res.ok ? await res.json().catch(() => null) : null;
if (cfg?.mode === 'live') await import('./live/app.js');
else await import('./main.js');
