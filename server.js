const express = require('express');
const { initDB, mwos, gsb, betpawa, hotgames, bwinners } = require('./accounts');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(express.json({ limit: '2mb' }));

// Shared CORS for all pools.
app.use((req, res, next) => {
    res.header('Access-Control-Allow-Origin', '*');
    res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept');
    res.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.sendStatus(200);
    next();
});

// Each pool module registers its own routes under its base path.
const registerMwosGsb = require('./poolmwosgsb');
const registerBwinners = require('./poolbwinner');
const registerHotgames = require('./poolhotgames');
const registerBetpawa = require('./poolbetpawa');

const SITES = [
    { name: 'Mwos',     path: '/mwos',     color: '#3b82f6', store: mwos },
    { name: 'GSB',      path: '/gsb',      color: '#8b5cf6', store: gsb },
    { name: 'Betpawa',  path: '/betpawa',  color: '#10b981', store: betpawa },
    { name: 'HOTGAMES', path: '/hotgames', color: '#f59e0b', store: hotgames },
    { name: 'BWINNERS', path: '/bwinners', color: '#ef4444', store: bwinners }
];

// Combined view: every number from every pool, with totals.
app.get('/all', async (req, res) => {
    try {
        const perPool = [];
        const phoneMap = new Map(); // phone -> [{ pool, color }]  (same number across pools = one entry)

        for (const s of SITES) {
            let accts = [];
            try { accts = await s.store.getAccounts(); } catch (e) { accts = []; }
            perPool.push({ name: s.name, color: s.color, count: accts.length });
            accts.forEach(a => {
                if (!phoneMap.has(a.phone)) phoneMap.set(a.phone, []);
                phoneMap.get(a.phone).push({ pool: s.name, color: s.color });
            });
        }

        const grand = phoneMap.size; // unique numbers only

        const breakdown = perPool.map(p =>
            `<div class="bd"><span class="dot" style="background:${p.color}"></span>${p.name}<span class="bc">${p.count}</span></div>`
        ).join('');

        const uniquePhones = Array.from(phoneMap.keys()).sort((a, b) => String(a).localeCompare(String(b)));

        const rows = uniquePhones.map((phone, i) => {
            const pools = phoneMap.get(phone);
            const badges = pools.map(p => `<span style="color:${p.color}">${p.pool}</span>`).join(' ');
            const key = phone + ' ' + pools.map(p => p.pool.toLowerCase()).join(' ');
            return `<div class="row" data-k="${key}">
                <div class="rn">${i + 1}.</div>
                <div class="rp">${phone}</div>
                <div class="rpool">${badges}</div>
             </div>`;
        }).join('') || '<div class="empty">No numbers yet</div>';

        res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>All Numbers - Every Pool</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#04060a;color:#e6edf3;font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:20px;max-width:560px;margin:0 auto}
.back{display:inline-block;background:#161b22;border:1px solid #30363d;color:#8b949e;padding:6px 12px;border-radius:8px;font-size:12px;text-decoration:none;margin-bottom:16px}
.tot{background:#0d1117;border:1px solid #21262d;border-radius:16px;padding:22px;text-align:center;margin-bottom:14px}
.tl{font-size:12px;color:#8b949e;letter-spacing:1px;text-transform:uppercase}
.tn{font-size:52px;font-weight:800;margin:4px 0}
.ts{font-size:12px;color:#4b5563}
.bds{display:flex;flex-wrap:wrap;gap:8px;justify-content:center;margin-top:14px}
.bd{display:flex;align-items:center;gap:6px;background:#161b22;border:1px solid #21262d;border-radius:20px;padding:5px 12px;font-size:12px;color:#c9d1d9}
.dot{width:9px;height:9px;border-radius:50%}
.bc{font-weight:700;color:#fff}
.sw{margin:4px 0 12px}
.si{width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:11px 14px;border-radius:10px;font-size:14px;outline:none}
.list{background:#0d1117;border:1px solid #21262d;border-radius:14px;overflow:hidden}
.row{display:flex;align-items:center;gap:10px;padding:11px 16px;border-bottom:1px solid #161b22}
.row:last-child{border-bottom:none}
.rn{font-size:11px;color:#4b5563;width:34px}
.rp{flex:1;font-size:15px;font-weight:500}
.rpool{font-size:11px;font-weight:700;display:flex;flex-wrap:wrap;gap:6px;justify-content:flex-end;text-align:right}
.empty{padding:40px;text-align:center;color:#4b5563}
.hidden{display:none}
</style>
</head>
<body>
<a class="back" href="/">&#8592; Pools</a>
<div class="tot">
    <div class="tl">&#931; All Numbers</div>
    <div class="tn">${grand}</div>
    <div class="ts">Across all 5 pools</div>
    <div class="bds">${breakdown}</div>
</div>
<div class="sw"><input class="si" placeholder="Search number or pool..." oninput="f(this.value)"></div>
<div class="list" id="list">${rows}</div>
<script>
function f(q){
    q = (q||'').toLowerCase().trim();
    document.querySelectorAll('.row').forEach(function(r){
        r.classList.toggle('hidden', q !== '' && r.dataset.k.indexOf(q) === -1);
    });
}
</script>
</body>
</html>`);
    } catch (e) {
        console.error('all-numbers error:', e);
        res.status(500).send('Error');
    }
});

// Landing page: links to every pool dashboard.
app.get('/', (req, res) => {
    const cards = SITES.map(s =>
        `<a class="card" href="${s.path}/" style="border-left:5px solid ${s.color}">
            <div class="cn">${s.name}</div>
            <div class="cp">${s.path}</div>
         </a>`
    ).join('');

    res.send(`<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>All Sites - Pool Manager</title>
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0d1117;color:#e6edf3;font-family:-apple-system,Segoe UI,Roboto,sans-serif;padding:24px;max-width:640px;margin:0 auto}
h1{font-size:22px;margin-bottom:4px}
p.sub{color:#8b949e;font-size:13px;margin-bottom:22px}
.card{display:flex;justify-content:space-between;align-items:center;background:#161b22;border:1px solid #30363d;border-radius:12px;padding:16px 18px;margin-bottom:12px;text-decoration:none;color:#e6edf3}
.card:hover{background:#1c2230}
.cn{font-size:16px;font-weight:700}
.cp{font-size:12px;color:#8b949e}
</style>
</head>
<body>
<h1>&#127919; Pool Manager</h1>
<p class="sub">All sites on one server. Pick a pool:</p>
<a class="card" href="/all" style="border-left:5px solid #e6edf3;background:#11161d">
    <div class="cn">&#931; All Numbers</div>
    <div class="cp">every pool combined</div>
</a>
${cards}
</body>
</html>`);
});

initDB().then(async function() {
    await registerMwosGsb(app);
    await registerBwinners(app);
    await registerHotgames(app);
    await registerBetpawa(app);

    app.listen(PORT, () => {
        console.log('Unified Pool Manager active on port ' + PORT + ' -- pools: /mwos /gsb /betpawa /hotgames /bwinners -- Africa/Lusaka');
    });
}).catch(function(err) {
    console.error('Failed to initialize DB:', err);
    process.exit(1);
});
