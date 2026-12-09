const express = require('express');
const { initDB } = require('./accounts');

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
const registerMwosGsb = require('./pool-mwosgsb');
const registerBwinners = require('./pool-bwinners');
const registerHotgames = require('./pool-hotgames');
const registerBetpawa = require('./pool-betpawa');

const SITES = [
    { name: 'Mwos',     path: '/mwos',     color: '#3b82f6' },
    { name: 'GSB',      path: '/gsb',      color: '#8b5cf6' },
    { name: 'Betpawa',  path: '/betpawa',  color: '#10b981' },
    { name: 'HOTGAMES', path: '/hotgames', color: '#f59e0b' },
    { name: 'BWINNERS', path: '/bwinners', color: '#ef4444' }
];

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
