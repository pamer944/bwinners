const {
    pool, initDB, mwos, gsb, getAccounts, getAccountByTabId,
    claimFreeAccount, reLoginForTab, updateAccount,
    addAccount, removeAccount, resetAllAccounts, deleteAllAccounts,
    getBadPasswordAccounts, addBadPasswordAccount, removeBadPasswordAccount,
    getZambiaTime, TWENTY_FOUR_HOURS_MS, FREE_ACCOUNT_LOCK_THRESHOLD,
    LOCK_HOUR, LOCK_MINUTE, UNLOCK_HOUR, UNLOCK_MINUTE,
    REMOVE_PASSWORD, HEARTBEAT_TIMEOUT_MS, TIMEZONE,
} = require('./accounts');
const express = require('express');

module.exports = async function register(app) {

function pad(n) {
    return String(n).padStart(2, '0');
}

function checkLockStatus(hour, minute, freeCount, lockHour) {
    const t = hour * 60 + minute;

    const inWindow = (start, end) =>
        start <= end ? (t >= start && t < end) : (t >= start || t < end);

    const lockStart = (lockHour != null ? lockHour : LOCK_HOUR) * 60 + LOCK_MINUTE;
    const lockEnd = UNLOCK_HOUR * 60 + UNLOCK_MINUTE;
    const isTimeLocked = inWindow(lockStart, lockEnd);

    return {
        shouldLock: isTimeLocked,
        isWorkingHours: !isTimeLocked,
        isLowAccounts: false
    };
}

const HEARTBEAT_SILENCE_TIMEOUT_MS = 3 * 60 * 60 * 1000;

function registerAddAccount(path) {
    app.post(path, async (req, res) => {
        try {
            let { phone, password } = req.body;

            if (!phone || !password) {
                return res.json({
                    success: false,
                    error: 'Phone and password required.'
                });
            }

            phone = String(phone).trim().replace(/\s+/g, '');
            if (phone.startsWith('0')) phone = phone.substring(1);
            if (!/^\d{9}$/.test(phone)) {
                return res.json({
                    success: false,
                    error: 'Phone must be 9 digits, e.g. 975232003.'
                });
            }

            const inMwos = (await mwos.getAccounts()).some(a => a.phone === phone);
            const inGsb = (await gsb.getAccounts()).some(a => a.phone === phone);

            if (inMwos && inGsb) {
                return res.json({
                    success: false,
                    error: 'Account already exists.'
                });
            }

            if (!inMwos) await mwos.addAccount(phone, password);
            if (!inGsb) await gsb.addAccount(phone, password);

            res.json({ success: true });

        } catch (e) {
            res.status(500).json({
                success: false,
                error: e.message
            });
        }
    });
}

registerAddAccount('/mwos/add-account');
registerAddAccount('/gsb/add-account');

app.post('/mwos/migrate-password', async (req, res) => {
    try {
        const { pin } = req.body || {};

        if (pin !== REMOVE_PASSWORD) {
            return res.json({
                success: false,
                error: 'Incorrect password.'
            });
        }

        const result = await pool.query(
            `UPDATE accounts SET password = $1 WHERE password = $2`,
            ['pamer03', '12345QAZ']
        );

        res.json({
            success: true,
            updated: result.rowCount
        });

    } catch (e) {
        res.status(500).json({
            success: false,
            error: e.message
        });
    }
});

app.get('/mwos/migrate-password-now', async (req, res) => {
    try {
        const { pin } = req.query;

        if (pin !== REMOVE_PASSWORD) {
            return res.status(403).send('Incorrect password.');
        }

        const result = await pool.query(
            `UPDATE accounts SET password = $1 WHERE password = $2`,
            ['pamer03', '12345QAZ']
        );

        res.send(`Updated ${result.rowCount} account(s) to the new password.`);

    } catch (e) {
        res.status(500).send('Error: ' + e.message);
    }
});

async function setupPool(name, base, store, alertsTable) {
    let poolLocked = false;
    let poolLockedReason = '';
    let manualLock = false;
    let manualOpen = false; // manual unlock that overrides the time-lock window
    let timeLocked = false;

    // Per-pool lock start: Mwos locks at 23:00, others at the shared LOCK_HOUR.
    const lockStartHour = (name === 'Mwos') ? 0 : LOCK_HOUR;

    function applyLockState(isTimeLocked) {
        timeLocked = isTimeLocked;

        // Manual override only matters during a time-lock window.
        // Once the window passes, clear it so the next schedule still locks.
        if (!isTimeLocked) manualOpen = false;

        // Manual lock always locks. Otherwise a manual unlock (manualOpen)
        // forces the pool open even inside the 00:00-04:00 window.
        const shouldLock = manualLock || (isTimeLocked && !manualOpen);

        if (shouldLock) {
            const reason = isTimeLocked
                ? ('Locked at ' + pad(lockStartHour) + ':00. Unlocks at ' + pad(UNLOCK_HOUR) + ':00.')
                : 'Locked manually.';

            if (!poolLocked || poolLockedReason !== reason) {
                poolLocked = true;
                poolLockedReason = reason;
                console.log('[' + name + '] Pool locked:', reason);
            }
        } else if (poolLocked) {
            poolLocked = false;
            poolLockedReason = '';
            console.log('[' + name + '] Pool unlocked.');
        }
    }

    setInterval(async () => {
        try {
            const accounts = await store.getAccounts();
            const now = Date.now();

            for (const acc of accounts) {
                if (
                    acc.status === 'IN-USE' &&
                    acc.logoutTime &&
                    (now - acc.logoutTime >= TWENTY_FOUR_HOURS_MS)
                ) {
                    await store.updateAccount(acc.phone, {
                        status: 'FREE',
                        logoutTime: null,
                        logoutTimeStr: null,
                        lastHeartbeat: null,
                        inUseSince: null,
                        tabId: null,
                        freedAt: now
                    });
                }
            }
        } catch (e) {
            console.error('auto-free error:', e);
        }
    }, 60 * 1000);

    setInterval(async () => {
        try {
            const accounts = await store.getAccounts();
            const now = Date.now();

            for (const acc of accounts) {
                if (
                    acc.status === 'IN-USE' &&
                    !acc.logoutTime &&
                    acc.lastHeartbeat &&
                    acc.inUseSince
                ) {
                    if (
                        acc.lastHeartbeat > acc.inUseSince &&
                        now - acc.lastHeartbeat > HEARTBEAT_TIMEOUT_MS
                    ) {
                        const { hour, minute } = getZambiaTime();

                        await store.updateAccount(acc.phone, {
                            logoutTime: Date.now(),
                            logoutTimeStr: pad(hour) + ':' + pad(minute) + ' (tab closed)',
                            inUseSince: null,
                            tabId: null
                        });
                    }
                }
            }
        } catch (e) {
            console.error('heartbeat-check error:', e);
        }
    }, 10 * 1000);

    setInterval(async () => {
        try {
            const accounts = await store.getAccounts();
            const now = Date.now();

            for (const acc of accounts) {
                if (acc.status === 'IN-USE' && !acc.logoutTime) {
                    if (
                        acc.lastHeartbeat &&
                        now - acc.lastHeartbeat > HEARTBEAT_SILENCE_TIMEOUT_MS
                    ) {
                        const { hour, minute } = getZambiaTime();
                        const timeStr = pad(hour) + ':' + pad(minute);

                        await store.updateAccount(acc.phone, {
                            logoutTime: Date.now(),
                            logoutTimeStr: timeStr + ' (3h no heartbeat)',
                            inUseSince: null,
                            tabId: null
                        });
                    }
                }
            }
        } catch (e) {
            console.error('timeout-check error:', e);
        }
    }, 60 * 1000);

    setInterval(async () => {
        try {
            const { hour, minute } = getZambiaTime();
            const { shouldLock } = checkLockStatus(hour, minute, 0, lockStartHour);
            applyLockState(shouldLock);
        } catch (e) {
            console.error('lock-check error:', e);
        }
    }, 10 * 1000);

    let lastSweepDate = null;

    setInterval(async () => {
        try {
            const { hour } = getZambiaTime();
            if (hour !== 21) return;

            const todayStr = new Date().toLocaleDateString(
                'en-CA',
                { timeZone: TIMEZONE }
            );

            if (lastSweepDate === todayStr) return;

            const accounts = await store.getAccounts();
            const { hour: h2, minute: m2 } = getZambiaTime();
            const timeStr = pad(h2) + ':' + pad(m2);

            let moved = 0;

            for (const acc of accounts) {
                if (acc.status === 'IN-USE' && !acc.logoutTime) {
                    await store.updateAccount(acc.phone, {
                        logoutTime: Date.now(),
                        logoutTimeStr: timeStr + ' (21:00 sweep)',
                        lastHeartbeat: null,
                        inUseSince: null,
                        tabId: null
                    });

                    moved++;
                }
            }

            lastSweepDate = todayStr;
            console.log('21:00 sweep: moved ' + moved + ' account(s) to Waiting.');

        } catch (e) {
            console.error('sweep error:', e);
        }
    }, 30 * 1000);

    // API ENDPOINTS

    app.get(base + '/stats', async (req, res) => {
        try {
            const accounts = await store.getAccounts();
            const badPasswordAccounts = await store.getBadPasswordAccounts();

            res.json({
                free: accounts.filter(a => a.status === 'FREE').length,
                inUse: accounts.filter(a => a.status === 'IN-USE' && !a.logoutTime).length,
                waiting: accounts.filter(a => a.status === 'IN-USE' && a.logoutTime).length,
                badPassword: badPasswordAccounts.length,
                locked: poolLocked,
                reason: poolLockedReason,
                manualLock: manualLock,
                timeLocked: timeLocked
            });

        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get(base + '/inuse-stats', async (req, res) => {
        try {
            const accounts = await store.getAccounts();

            const list = accounts
                .filter(a => a.status === 'IN-USE' && !a.logoutTime)
                .sort((a, b) => {
                    const aNum = a.tabId ? parseInt(a.tabId.replace('TAB-', '')) : 9999;
                    const bNum = b.tabId ? parseInt(b.tabId.replace('TAB-', '')) : 9999;
                    return aNum - bNum;
                })
                .map(a => ({
                    phone: a.phone,
                    lastHeartbeat: a.lastHeartbeat,
                    tabId: a.tabId
                }));

            res.json(list);

        } catch (e) {
            res.status(500).json([]);
        }
    });

    app.post(base + '/heartbeat', async (req, res) => {
        try {
            const { phone } = req.body;
            const accounts = await store.getAccounts();
            const account = accounts.find(a => a.phone === phone);

            if (account && account.status === 'IN-USE') {
                await store.updateAccount(phone, {
                    lastHeartbeat: Date.now()
                });

                return res.json({ success: true });
            }

            res.json({
                success: false,
                error: 'Account not found or not in use.'
            });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/tab-closed', express.text({ type: '*/*' }), async (req, res) => {
        try {
            let phone;

            if (typeof req.body === 'string') {
                phone = JSON.parse(req.body).phone;
            } else if (req.body && req.body.phone) {
                phone = req.body.phone;
            }

            if (!phone) return res.json({ success: false });

            const accounts = await store.getAccounts();
            const account = accounts.find(a => a.phone === phone);

            if (account && account.status === 'IN-USE' && !account.logoutTime) {
                const { hour, minute } = getZambiaTime();

                await store.updateAccount(phone, {
                    logoutTime: Date.now(),
                    logoutTimeStr: pad(hour) + ':' + pad(minute) + ' (tab closed)'
                });
            }

            res.json({ success: true });

        } catch (e) {
            res.json({ success: false });
        }
    });

    app.post(base + '/request-login', async (req, res) => {
        try {
            const { tabId } = req.body;

            if (poolLocked) {
                if (tabId) {
                    const held = await store.getAccountByTabId(tabId);

                    if (held) {
                        const { hour, minute } = getZambiaTime();

                        await store.updateAccount(held.phone, {
                            logoutTime: Date.now(),
                            logoutTimeStr: pad(hour) + ':' + pad(minute) + ' (pool locked)',
                            lastHeartbeat: null,
                            inUseSince: null,
                            tabId: null
                        });
                    }
                }

                return res.json({
                    success: false,
                    error: `Pool locked. ${poolLockedReason}`
                });
            }

            if (!tabId) {
                return res.json({
                    success: false,
                    error: 'Tab ID required.'
                });
            }

            const { hour, minute } = getZambiaTime();

            const claimed = await store.reLoginForTab(
                tabId,
                Date.now(),
                pad(hour) + ':' + pad(minute)
            );

            if (claimed) {
                return res.json({
                    success: true,
                    phone: claimed.phone,
                    password: claimed.password
                });
            }

            return res.json({
                success: false,
                error: 'No free accounts available'
            });

        } catch (e) {
            console.error('request-login error:', e);
            res.json({
                success: false,
                error: 'Server error'
            });
        }
    });

    app.post(base + '/logout', async (req, res) => {
        try {
            const { phone, logoutTime } = req.body;
            const accounts = await store.getAccounts();
            const account = accounts.find(a => a.phone === phone);

            if (account) {
                await store.updateAccount(phone, {
                    logoutTime: Date.now(),
                    logoutTimeStr: logoutTime,
                    lastHeartbeat: null,
                    inUseSince: null,
                    tabId: null
                });

                return res.json({ success: true });
            }

            res.json({
                success: false,
                error: 'Account not found.'
            });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/wrong-password', async (req, res) => {
        try {
            const { phone } = req.body;

            if (!phone) return res.json({ success: false });

            const { hour, minute } = getZambiaTime();
            const accounts = await store.getAccounts();
            const acc = accounts.find(a => a.phone === phone) || {
                phone,
                password: 'unknown'
            };

            await store.removeAccount(phone);

            await store.addBadPasswordAccount(
                acc.phone,
                acc.password,
                pad(hour) + ':' + pad(minute)
            );

            res.json({ success: true });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/remove-account', async (req, res) => {
        try {
            const { phone, pin } = req.body;

            if (pin !== REMOVE_PASSWORD) {
                return res.json({
                    success: false,
                    error: 'Incorrect password.'
                });
            }

            if (!phone) {
                return res.json({
                    success: false,
                    error: 'Phone number required.'
                });
            }

            await store.removeAccount(phone);
            res.json({ success: true });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/remove-bad-password', async (req, res) => {
        try {
            const { phone, pin } = req.body;

            if (pin !== REMOVE_PASSWORD) {
                return res.json({
                    success: false,
                    error: 'Incorrect password.'
                });
            }

            if (!phone) {
                return res.json({
                    success: false,
                    error: 'Phone number required.'
                });
            }

            await store.removeBadPasswordAccount(phone);
            res.json({ success: true });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/cashout', async (req, res) => {
        try {
            const { tabId, amount, timestamp } = req.body;

            if (!tabId || !tabId.startsWith('ID:')) {
                return res.json({
                    ok: false,
                    error: 'Invalid tabId'
                });
            }

            await pool.query(
                'INSERT INTO ' + alertsTable + ' (tab_id, amount, timestamp) VALUES ($1, $2, $3)',
                [tabId, amount || 0, timestamp || Date.now()]
            );

            console.log('[ALERT] Recorded:', tabId);
            res.json({ ok: true });

        } catch (e) {
            console.error('cashout error:', e);
            res.status(500).json({ ok: false });
        }
    });

    app.post(base + '/clear-alerts', async (req, res) => {
        try {
            await pool.query('DELETE FROM ' + alertsTable);
            res.json({ ok: true });

        } catch (e) {
            res.status(500).json({ ok: false });
        }
    });

    // Remove one deposit entry from the list by its tabId.
    app.post(base + '/remove-alert', async (req, res) => {
        try {
            const { tabId } = req.body || {};
            if (!tabId) return res.json({ ok: false, error: 'tabId required' });
            await pool.query('DELETE FROM ' + alertsTable + ' WHERE tab_id = $1', [tabId]);
            res.json({ ok: true });
        } catch (e) {
            res.status(500).json({ ok: false });
        }
    });

    app.get(base + '/alerts', async (req, res) => {
        try {
            const { rows } = await pool.query(
                'SELECT * FROM ' + alertsTable + ' ORDER BY id ASC'
            );

            res.json(rows.map(r => ({
                tabId: r.tab_id,
                amount: parseFloat(r.amount),
                timestamp: parseInt(r.timestamp)
            })));

        } catch (e) {
            res.status(500).json([]);
        }
    });

    app.post(base + '/reset', async (req, res) => {
        try {
            await store.resetAllAccounts();
            poolLocked = false;
            poolLockedReason = '';
            manualLock = false;
            manualOpen = false;

            res.json({ success: true });

        } catch (e) {
            res.status(500).json({ success: false });
        }
    });

    app.post(base + '/toggle-lock', async (req, res) => {
        try {
            const { pin, lock } = req.body || {};

            if (pin !== REMOVE_PASSWORD) {
                return res.json({
                    success: false,
                    error: 'Incorrect PIN.'
                });
            }

            const wantLock = typeof lock === 'boolean' ? lock : !manualLock;
            manualLock = wantLock;
            // Locking clears any open-override; unlocking sets it so the pool
            // opens even during the 00:00-04:00 time-lock window.
            manualOpen = !wantLock;

            const { hour, minute } = getZambiaTime();
            applyLockState(checkLockStatus(hour, minute, 0, lockStartHour).shouldLock);

            res.json({
                success: true,
                manualLock: manualLock,
                locked: poolLocked,
                reason: poolLockedReason
            });

        } catch (e) {
            res.status(500).json({
                success: false,
                error: e.message
            });
        }
    });

    app.post(base + '/wipe-all-accounts', async (req, res) => {
        try {
            const { pin } = req.body || {};

            if (pin !== REMOVE_PASSWORD) {
                return res.json({
                    success: false,
                    error: 'Incorrect password.'
                });
            }

            await store.deleteAllAccounts();
            res.json({ success: true });

        } catch (e) {
            console.error('wipe-all-accounts error:', e);
            res.status(500).json({
                success: false,
                error: e.message
            });
        }
    });

    app.get(base + '/wipe-all-accounts-now', async (req, res) => {
        try {
            const { pin } = req.query;

            if (pin !== REMOVE_PASSWORD) {
                return res.status(403).send('Incorrect password.');
            }

            await store.deleteAllAccounts();
            res.send('All accounts deleted.');

        } catch (e) {
            res.status(500).send('Error: ' + e.message);
        }
    });

    app.post(base + '/change-all-passwords', async (req, res) => {
        try {
            const { pin, newPassword, oldPassword } = req.body || {};

            if (pin !== REMOVE_PASSWORD) {
                return res.json({
                    success: false,
                    error: 'Incorrect PIN.'
                });
            }

            const newPass = (newPassword || '').trim();
            const oldPass = (oldPassword || '').trim();

            if (!newPass) {
                return res.json({
                    success: false,
                    error: 'New password required.'
                });
            }

            const accounts = await store.getAccounts();
            const targets = oldPass
                ? accounts.filter(a => a.password === oldPass)
                : accounts;

            let updated = 0;

            for (const acc of targets) {
                if (acc.password === newPass) continue;
                await store.updateAccount(acc.phone, { password: newPass });
                updated++;
            }

            res.json({ success: true, updated });

        } catch (e) {
            console.error('change-all-passwords error:', e);
            res.status(500).json({
                success: false,
                error: e.message
            });
        }
    });

    // VIEW PAGES

    app.get(base + '/view/free', async (req, res) => {
        try {
            const accounts = await store.getAccounts();

            const list = accounts
                .filter(a => a.status === 'FREE')
                .sort((a, b) => {
                    if (a.freedAt && b.freedAt) return a.freedAt - b.freedAt;
                    if (a.freedAt) return -1;
                    if (b.freedAt) return 1;
                    return 0;
                });

            const rows = list.map((r, i) =>
                `<div class="row" data-phone="${r.phone}">
                    <div class="rn">${i + 1}.</div>
                    <div class="ri">
                        <div class="rp">${r.phone}</div>
                        <div class="rs">${r.password}</div>
                    </div>
                    <button class="rb" onclick="store.removeAccount('${r.phone}')">Remove</button>
                </div>`
            ).join('') || '<div class="empty">No accounts</div>';

            res.send(listPage(
                'Free Accounts',
                list.length + ' ready',
                rows,
                true
            ));

        } catch (e) {
            res.status(500).send('Error');
        }
    });

    app.get(base + '/view/inuse', async (req, res) => {
        try {
            const accounts = await store.getAccounts();

            const list = accounts
                .filter(a => a.status === 'IN-USE' && !a.logoutTime)
                .sort((a, b) => {
                    const an = a.tabId ? parseInt(a.tabId.replace('TAB-', '')) : 9999;
                    const bn = b.tabId ? parseInt(b.tabId.replace('TAB-', '')) : 9999;
                    return an - bn;
                });

            const rows = list.map((r, i) =>
                `<div class="row" data-phone="${r.phone}">
                    <div class="rn">${i + 1}.</div>
                    <div class="ri">
                        <div class="rp">${r.phone}</div>
                        <div class="rs" id="hb-${i}">checking...</div>
                    </div>
                </div>`
            ).join('') || '<div class="empty">No accounts</div>';

            res.send(`<!DOCTYPE html>
<html>
<head>
<title>In Use</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:sans-serif;background:#04060a;padding:20px;min-height:100vh}
.page{background:#0d1117;border-radius:16px;max-width:520px;margin:0 auto;overflow:hidden}
.ph{padding:16px 20px;border-bottom:1px solid #21262d;display:flex;align-items:center;gap:12px}
.back{background:#161b22;border:1px solid #30363d;color:#8b949e;padding:6px 12px;border-radius:8px;font-size:12px;text-decoration:none}
.pt{font-size:15px;font-weight:500;color:#e6edf3}
.ps{font-size:11px;color:#4b5563}
.sw{padding:14px 20px;border-bottom:1px solid #21262d}
.si{width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:10px 14px;border-radius:8px;font-size:13px;outline:none}
.row{display:flex;align-items:center;padding:12px 20px;border-bottom:1px solid #161b22;gap:10px}
.rn{font-size:12px;color:#4b5563;width:26px}
.ri{flex:1}
.rp{font-size:14px;color:#e6edf3;font-weight:500}
.rs{font-size:11px;margin-top:3px}
.alive{color:#3fb950}
.warn{color:#fbbf24}
.dead{color:#f87171}
.empty{padding:40px;text-align:center;color:#4b5563;font-size:13px}
.hidden{display:none}
</style>
</head>
<body>
<div class="page">
<div class="ph">
<a href="${base}/" class="back">&#8592; Back</a>
<div>
<div class="pt">In Use</div>
<div class="ps">${list.length} accounts</div>
</div>
</div>
<div class="sw">
<input class="si" placeholder="Search..." oninput="filterRows(this.value)">
</div>
<div id="list">${rows}</div>
</div>
<script>
function filterRows(q) {
    document.querySelectorAll('.row').forEach(r => {
        r.classList.toggle('hidden', q !== '' && !r.dataset.phone.includes(q));
    });
}

function updateHB() {
    fetch('${base}/inuse-stats')
        .then(r => r.json())
        .then(data => {
            data.forEach((a, i) => {
                const el = document.getElementById('hb-' + i);
                if (!el) return;

                if (!a.lastHeartbeat) {
                    el.className = 'rs warn';
                    el.textContent = 'Waiting for heartbeat' + (a.tabId ? ' - ' + a.tabId : '');
                    return;
                }

                const s = Math.floor((Date.now() - a.lastHeartbeat) / 1000);

                if (s < 5) {
                    el.className = 'rs alive';
                    el.textContent = 'OK - ' + s + 's ago' + (a.tabId ? ' - ' + a.tabId : '');
                } else if (s < 30) {
                    el.className = 'rs warn';
                    el.textContent = 'Slow - ' + s + 's ago' + (a.tabId ? ' - ' + a.tabId : '');
                } else {
                    el.className = 'rs dead';
                    el.textContent = 'No heartbeat - ' + s + 's ago' + (a.tabId ? ' - ' + a.tabId : '');
                }
            });
        })
        .catch(() => {});
}

setInterval(updateHB, 1000);
updateHB();
</script>
</body>
</html>`);

        } catch (e) {
            res.status(500).send('Error');
        }
    });

    // Manually send a waiting (24h) number back to free accounts now.
    app.post(base + '/return-account', async (req, res) => {
        try {
            const { phone } = req.body || {};
            if (!phone) return res.json({ success: false, error: 'Phone required.' });

            const accounts = await store.getAccounts();
            const account = accounts.find(a => a.phone === phone);
            if (!account) return res.json({ success: false, error: 'Account not found.' });

            await store.updateAccount(phone, {
                status: 'FREE',
                logoutTime: null,
                logoutTimeStr: null,
                lastHeartbeat: null,
                inUseSince: null,
                tabId: null,
                freedAt: Date.now()
            });

            return res.json({ success: true });
        } catch (e) {
            console.error('return-account error:', e);
            res.status(500).json({ success: false, error: 'Server error' });
        }
    });

    app.get(base + '/view/waiting', async (req, res) => {
        try {
            const accounts = await store.getAccounts();

            const list = accounts
                .filter(a => a.status === 'IN-USE' && a.logoutTime)
                .map(a => ({
                    phone: a.phone,
                    freeAt: a.logoutTime + TWENTY_FOUR_HOURS_MS,
                    logoutTimeStr: a.logoutTimeStr
                }))
                .sort((a, b) => a.freeAt - b.freeAt);

            const freeAtData = JSON.stringify(
                list.map((r, i) => ({
                    id: i,
                    freeAt: r.freeAt
                }))
            );

            const rows = list.map((r, i) =>
                `<div class="row" data-phone="${r.phone}">
                    <div class="rn">${i + 1}.</div>
                    <div class="ri">
                        <div class="rp">${r.phone}</div>
                        <div class="rs" id="cd-${i}">calculating...</div>
                        ${r.logoutTimeStr ? `<div class="rn2">${r.logoutTimeStr}</div>` : ''}
                    </div>
                    <button class="retbtn" onclick="returnNum('${r.phone}', this)">Return</button>
                </div>`
            ).join('') || '<div class="empty">No accounts</div>';

            res.send(`<!DOCTYPE html>
<html>
<head>
<title>Waiting 24h</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:sans-serif;background:#04060a;padding:20px;min-height:100vh}
.page{background:#0d1117;border-radius:16px;max-width:520px;margin:0 auto;overflow:hidden}
.ph{padding:16px 20px;border-bottom:1px solid #21262d;display:flex;align-items:center;gap:12px}
.back{background:#161b22;border:1px solid #30363d;color:#8b949e;padding:6px 12px;border-radius:8px;font-size:12px;text-decoration:none}
.pt{font-size:15px;font-weight:500;color:#e6edf3}
.ps{font-size:11px;color:#4b5563}
.sw{padding:14px 20px;border-bottom:1px solid #21262d}
.si{width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:10px 14px;border-radius:8px;font-size:13px;outline:none}
.row{display:flex;align-items:center;padding:12px 20px;border-bottom:1px solid #161b22;gap:10px}
.rn{font-size:12px;color:#4b5563;width:26px}
.rn2{font-size:10px;color:#4b5563;margin-top:2px}
.ri{flex:1}
.rp{font-size:14px;color:#e6edf3;font-weight:500}
.rs{font-size:11px;color:#fbbf24;margin-top:3px}
.empty{padding:40px;text-align:center;color:#4b5563;font-size:13px}
.hidden{display:none}
.retbtn{background:#0d2a1a;border:1px solid #1f5c38;color:#3fb950;padding:7px 12px;border-radius:8px;font-size:12px;font-weight:600;cursor:pointer;white-space:nowrap}
.retbtn:disabled{opacity:.5;cursor:default}
</style>
</head>
<body>
<div class="page">
<div class="ph">
<a href="${base}/" class="back">&#8592; Back</a>
<div>
<div class="pt">Waiting 24h</div>
<div class="ps">${list.length} accounts</div>
</div>
</div>
<div class="sw">
<input class="si" placeholder="Search..." oninput="filterRows(this.value)">
</div>
<div id="list">${rows}</div>
</div>
<script>
function pad(n) {
    return String(n).padStart(2, '0');
}

const data = ${freeAtData};

function updateCD() {
    const now = Date.now();

    data.forEach(item => {
        const el = document.getElementById('cd-' + item.id);
        if (!el) return;

        const diff = item.freeAt - now;

        if (diff <= 0) {
            el.textContent = 'Ready';
            el.style.color = '#3fb950';
        } else {
            const h = Math.floor(diff / 3600000);
            const m = Math.floor((diff % 3600000) / 60000);
            const s = Math.floor((diff % 60000) / 1000);

            el.textContent = 'Free in: ' + h + 'h ' + pad(m) + 'm ' + pad(s) + 's';
        }
    });
}

function filterRows(q) {
    document.querySelectorAll('.row').forEach(r => {
        r.classList.toggle('hidden', q !== '' && !r.dataset.phone.includes(q));
    });
}

async function returnNum(phone, btn) {
    if (!confirm('Return ' + phone + ' to free accounts now?')) return;
    btn.disabled = true;
    btn.textContent = 'Returning...';
    try {
        const resp = await fetch('${base}/return-account', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: phone })
        });
        const d = await resp.json();
        if (d.success) {
            const row = btn.closest('.row');
            if (row) row.remove();
        } else {
            btn.disabled = false;
            btn.textContent = 'Return';
            alert(d.error || 'Could not return the number.');
        }
    } catch (e) {
        btn.disabled = false;
        btn.textContent = 'Return';
        alert('Network error.');
    }
}

setInterval(updateCD, 1000);
updateCD();
</script>
</body>
</html>`);

        } catch (e) {
            res.status(500).send('Error');
        }
    });

    // Return a bad-password number to the free pool (and drop it from the invalid list).
    app.post(base + '/return-bad-password', async (req, res) => {
        try {
            const { phone, newPhone } = req.body || {};
            if (!phone) return res.json({ success: false, error: 'Phone required.' });
            const bad = (await store.getBadPasswordAccounts()).find(a => a.phone === phone);
            if (!bad) return res.json({ success: false, error: 'Not found.' });
            const target = (newPhone && /^[0-9]{9}$/.test(newPhone)) ? newPhone : phone;
            try { await store.addAccount(target, bad.password); } catch (e) {}
            await store.removeBadPasswordAccount(phone);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ success: false, error: 'Server error' });
        }
    });

    app.get(base + '/view/bad', async (req, res) => {
        try {
            const list = await store.getBadPasswordAccounts();

            const rows = list.map((r, i) =>
                `<div class="row" data-phone="${r.phone}">
                    <div class="rn">${i + 1}.</div>
                    <div class="ri">
                        <input class="rp rp-edit" value="${r.phone}" inputmode="numeric" style="background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:4px 8px;border-radius:6px;font-size:14px;width:130px;outline:none">
                        <div class="rs">${r.password}</div>
                        ${r.reportedAt ? `<div class="rt">Reported: ${r.reportedAt}</div>` : ''}
                    </div>
                    <button class="rb" style="background:#0d2a1a;border-color:#1f5c38;color:#3fb950;margin-right:6px" onclick="returnBad('${r.phone}')">Return</button>
                    <button class="rb" onclick="store.removeAccount('${r.phone}')">Remove</button>
                </div>`
            ).join('') || '<div class="empty">No accounts</div>';

            res.send(listPage(
                'Bad Password',
                list.length + ' accounts',
                rows,
                true
            ));

        } catch (e) {
            res.status(500).send('Error');
        }
    });

    app.get(base + '/view/all', async (req, res) => {
        try {
            const accounts = await store.getAccounts();

            const list = accounts.slice().sort((a, b) => String(a.phone).localeCompare(String(b.phone)));

            const rows = list.map((r, i) =>
                `<div class="row" data-phone="${r.phone}">
                    <div class="rn">${i + 1}.</div>
                    <div class="ri">
                        <div class="rp">${r.phone}</div>
                        <div class="rs">${r.password}</div>
                    </div>
                    <button class="rb" onclick="store.removeAccount('${r.phone}')">Remove</button>
                </div>`
            ).join('') || '<div class="empty">No accounts</div>';

            res.send(listPage(
                'All Numbers',
                list.length + ' total',
                rows,
                true
            ));

        } catch (e) {
            res.status(500).send('Error');
        }
    });

    // FIXED REMOVE MODAL AND PASSWORD HANDLER

    function listPage(title, subtitle, rows, showRemove) {
        const removeEndpoint = title === 'Bad Password'
            ? 'remove-bad-password'
            : 'remove-account';

        return `<!DOCTYPE html>
<html>
<head>
<title>${title}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">

<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:sans-serif;background:#04060a;padding:20px;min-height:100vh}
.page{background:#0d1117;border-radius:16px;max-width:520px;margin:0 auto;overflow:hidden}
.ph{padding:16px 20px;border-bottom:1px solid #21262d;display:flex;align-items:center;gap:12px}
.back{background:#161b22;border:1px solid #30363d;color:#8b949e;padding:6px 12px;border-radius:8px;font-size:12px;text-decoration:none}
.pt{font-size:15px;font-weight:500;color:#e6edf3}
.ps{font-size:11px;color:#4b5563}
.sw{padding:14px 20px;border-bottom:1px solid #21262d}
.si{width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:10px 14px;border-radius:8px;font-size:13px;outline:none}
.row{display:flex;align-items:center;padding:12px 20px;border-bottom:1px solid #161b22;gap:10px}
.row:last-child{border-bottom:none}
.rn{font-size:12px;color:#4b5563;width:26px}
.ri{flex:1}
.rp{font-size:14px;color:#e6edf3;font-weight:500}
.rs{font-size:11px;color:#4b5563;margin-top:2px}
.rt{font-size:10px;color:#f87171;margin-top:2px}
.rb{background:#2d0a0a;border:1px solid #7f1d1d;color:#f87171;padding:4px 10px;border-radius:6px;font-size:11px;cursor:pointer}
.empty{padding:40px;text-align:center;color:#4b5563;font-size:13px}
.hidden{display:none}
.pm{position:fixed;inset:0;background:rgba(0,0,0,0.85);display:flex;align-items:center;justify-content:center;padding:20px;z-index:100}
.pb{background:#0d1117;border:1.5px solid #21262d;border-radius:16px;padding:28px 24px;width:100%;max-width:320px;text-align:center}
.ptt{font-size:15px;font-weight:500;color:#e6edf3;margin-bottom:6px}
.ps2{font-size:12px;color:#4b5563;margin-bottom:20px}
.pi{width:100%;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:12px;border-radius:8px;font-size:16px;outline:none;text-align:center;letter-spacing:4px;margin-bottom:14px}
.pr{display:flex;gap:10px}
.pc{flex:1;background:#161b22;border:1px solid #30363d;color:#8b949e;padding:10px;border-radius:8px;font-size:13px;cursor:pointer}
.pco{flex:1;background:#7f1d1d;border:none;color:#f87171;padding:10px;border-radius:8px;font-size:13px;cursor:pointer}
.pe{color:#f87171;font-size:12px;margin-top:10px;display:none}
</style>
</head>

<body>
<div class="page">
    <div class="ph">
        <a href="${base}/" class="back">&#8592; Back</a>
        <div>
            <div class="pt">${title}</div>
            <div class="ps">${subtitle}</div>
        </div>
    </div>

    <div class="sw">
        <input class="si" placeholder="Search..." oninput="filterRows(this.value)">
    </div>

    <div id="list">${rows}</div>
</div>

${showRemove ? `
<div class="pm" id="modal" style="display:none">
    <div class="pb">
        <div class="ptt">&#128274; Confirm</div>
        <div class="ps2">Enter password to remove</div>

        <input
            class="pi"
            id="pin"
            type="password"
            maxlength="10"
            placeholder="Enter password"
            autocomplete="off"
        >

        <div class="pr">
            <button class="pc" onclick="closeModal()">Cancel</button>
            <button class="pco" id="remove-confirm" onclick="confirmRemove()">Remove</button>
        </div>

        <div class="pe" id="perr">Incorrect password</div>
    </div>
</div>
` : ''}

<script>
let pending = null;
let removing = false;

window.store = {
    removeAccount: function(phone) {
        pending = phone;

        const modal = document.getElementById('modal');
        const pin = document.getElementById('pin');
        const error = document.getElementById('perr');

        if (!modal || !pin || !error) return;

        pin.value = '';
        error.style.display = 'none';
        modal.style.display = 'flex';

        setTimeout(function() {
            pin.focus();
        }, 50);
    }
};

function closeModal() {
    pending = null;
    removing = false;

    document.getElementById('modal').style.display = 'none';
    document.getElementById('pin').value = '';
}

async function returnBad(phone) {
    var row0 = Array.from(document.querySelectorAll('.row')).find(x => x.dataset.phone === phone);
    var inp0 = row0 ? row0.querySelector('.rp-edit') : null;
    var newPhone = (inp0 ? inp0.value : phone).replace(/[^0-9]/g, '');
    if (newPhone.length !== 9) { alert('Number must be 9 digits.'); return; }
    if (!confirm('Return ' + newPhone + ' to free accounts?')) return;
    try {
        const r = await fetch('${base}/return-bad-password', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ phone: phone, newPhone: newPhone })
        });
        const d = await r.json();
        if (d.success) {
            const row = Array.from(document.querySelectorAll('.row')).find(x => x.dataset.phone === phone);
            if (row) row.remove();
        } else { alert(d.error || 'Could not return.'); }
    } catch (e) { alert('Connection error.'); }
}

async function confirmRemove() {
    if (removing || !pending) return;

    const pin = document.getElementById('pin').value.trim();
    const error = document.getElementById('perr');
    const button = document.getElementById('remove-confirm');

    if (pin !== '1234') {
        error.textContent = 'Incorrect password';
        error.style.display = 'block';

        document.getElementById('pin').value = '';
        document.getElementById('pin').focus();

        return;
    }

    removing = true;
    button.textContent = 'Removing...';

    try {
        const response = await fetch('${base}/${removeEndpoint}', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                phone: pending,
                pin: pin
            })
        });

        const result = await response.json();

        if (result.success) {
            const row = Array.from(document.querySelectorAll('.row'))
                .find(r => r.dataset.phone === pending);

            if (row) row.remove();

            closeModal();

        } else {
            error.textContent = result.error || 'Removal failed';
            error.style.display = 'block';

            removing = false;
            button.textContent = 'Remove';
        }

    } catch (e) {
        error.textContent = 'Connection error. Try again.';
        error.style.display = 'block';

        removing = false;
        button.textContent = 'Remove';
    }
}

document.addEventListener('DOMContentLoaded', function() {
    const pin = document.getElementById('pin');

    if (pin) {
        pin.addEventListener('keydown', function(e) {
            if (e.key === 'Enter') confirmRemove();
            if (e.key === 'Escape') closeModal();
        });
    }
});

function filterRows(q) {
    document.querySelectorAll('.row').forEach(r => {
        r.classList.toggle(
            'hidden',
            q !== '' && !r.dataset.phone.includes(q)
        );
    });
}
</script>

</body>
</html>`;
    }

    // MAIN DASHBOARD

    app.get(base || '/', async (req, res) => {
        try {
            const accounts = await store.getAccounts();
            const freeAccounts = accounts.filter(a => a.status === 'FREE');
            const inUseAccounts = accounts.filter(a => a.status === 'IN-USE' && !a.logoutTime);
            const waitingAccounts = accounts.filter(a => a.status === 'IN-USE' && a.logoutTime);
            const badPasswordAccounts = await store.getBadPasswordAccounts();

            res.send(`<!DOCTYPE html>
<html>
<head>
<title>${name} - Login Pool Manager</title>
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<script src="https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js"></script>

<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:sans-serif;background:#04060a;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:20px}
.db{background:#080b10;border-radius:20px;padding:24px;width:100%;max-width:760px}
.top-bar{display:flex;justify-content:space-between;align-items:center;margin-bottom:16px}
.tabs{display:grid;grid-template-columns:1fr 1fr;background:#161b22;border-radius:12px;padding:4px;margin-bottom:20px}
.tab{text-align:center;padding:11px;border-radius:9px;font-size:13px;font-weight:600;color:#8b949e;text-decoration:none}
.tab-on{background:#1a3a6e;color:#fff}
.db-title{font-size:18px;font-weight:600;color:#fff}
.pill{padding:6px 14px;border-radius:20px;font-size:11px;font-weight:600;display:flex;align-items:center;gap:6px}
.pill-live{background:#0d4429;color:#3fb950}
.pill-locked{background:#4b1111;color:#f87171}
.top-right{display:flex;align-items:center;gap:8px}
.lock-btn{background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:6px 12px;border-radius:20px;font-size:11px;font-weight:600;cursor:pointer}
.lock-btn.on{background:#4b1111;border-color:#7f1d1d;color:#f87171}
.dot{width:7px;height:7px;border-radius:50%;animation:blink 1.2s infinite}
.dot-live{background:#3fb950}
.dot-locked{background:#f87171}
@keyframes blink{0%,100%{opacity:1}50%{opacity:0.15}}
.boxes{display:grid;grid-template-columns:1fr 1fr 1fr;gap:10px;margin-bottom:16px}
.box{border-radius:14px;padding:16px 14px;display:flex;flex-direction:column}
.box-free{background:#0a1a0f;border:1.5px solid #1a4a27}
.box-inuse{background:#080f1f;border:1.5px solid #1a2f55}
.box-waiting{background:#120c22;border:1.5px solid #2e1f55}
.box-bad{background:#1a0f0a;border:1.5px solid #4a1f0a}
.box-free.locked-box{background:#1a0a0a;border-color:#7f1d1d}
.box-total{background:#0d1420;border:1.5px solid #30363d}
.c-total{color:#e6edf3}.d-total{color:#8b949e}
.bl{font-size:9px;font-weight:600;letter-spacing:1px;text-transform:uppercase;margin-bottom:10px}
.c-free{color:#3fb950}.c-inuse{color:#58a6ff}.c-waiting{color:#c4b5fd}.c-bad{color:#fb923c}.c-locked{color:#f87171}
.bn{font-size:48px;font-weight:500;line-height:1;letter-spacing:-2px;margin-bottom:6px}
.bd{font-size:11px;margin-bottom:12px;flex:1}
.d-free{color:#2a6e3a}.d-inuse{color:#1e4a7a}.d-waiting{color:#4a3080}.d-bad{color:#7a3a10}.d-locked{color:#7f2020}
.unlock-t{font-size:14px;font-weight:500;color:#fff;margin-bottom:2px}
.unlock-s{font-size:9px;color:#7f2020;margin-bottom:10px}
.vbtn{width:100%;border-radius:8px;font-size:11px;font-weight:600;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;padding:9px;border:none;background:#92400e;color:#fed7aa;text-decoration:none}
.vcnt{background:#fed7aa;color:#92400e;border-radius:20px;padding:1px 7px;font-size:10px;font-weight:700}
.add-box{background:#0d1117;border:1.5px solid #21262d;border-radius:12px;padding:18px 20px;margin-bottom:16px}
.add-title{font-size:12px;font-weight:600;color:#8b949e;margin-bottom:12px;letter-spacing:0.5px;text-transform:uppercase}
.add-row{display:flex;gap:8px;flex-wrap:wrap}
.add-input{flex:1;min-width:110px;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:10px 12px;border-radius:8px;font-size:13px;outline:none}
.add-input::placeholder{color:#4b5563}
.add-btn{background:#1a3a6e;border:none;color:#a8d0ff;padding:10px 16px;border-radius:8px;font-size:13px;font-weight:500;cursor:pointer}
.msg{font-size:12px;margin-top:8px;padding:7px 10px;border-radius:6px;display:none}
.msg-ok{background:#0d4429;color:#3fb950}.msg-err{background:#4b1111;color:#f87171}
.alerts-area{margin-bottom:16px}
.abtn-row{display:flex;gap:10px;margin-bottom:10px}
.abtn{flex:1;background:#1e293b;color:#fff;border:none;padding:14px 16px;border-radius:12px;font-size:13px;font-weight:700;cursor:pointer}
.abtn-clear{background:#ef4444;color:#fff;border:none;padding:14px 18px;border-radius:12px;font-size:13px;font-weight:700;cursor:pointer}
.apanel{display:none}
.ahide{width:100%;background:#0f172a;color:#fff;border:none;padding:12px;border-radius:10px;font-size:12px;font-weight:700;cursor:pointer;margin-bottom:12px}
.abox{margin-bottom:14px}
.abox-header{background:#0d1117;border-radius:12px 12px 0 0;padding:10px 14px;display:flex;justify-content:space-between;align-items:center}
.abox-title{font-size:11px;font-weight:800;color:#f1f5f9;letter-spacing:2px}
.abox-count{font-size:10px;font-weight:700;background:#1e293b;color:#94a3b8;padding:3px 8px;border-radius:20px}
.abox-count.full{background:#ef4444;color:#fff}
.abox-body{background:#161b22;border-radius:0 0 12px 12px;overflow:hidden}
.arow{display:flex;align-items:center;padding:9px 12px;border-bottom:1px solid #1a1a2e;gap:8px}
.arow:last-child{border-bottom:none}
.achips{display:flex;gap:8px;flex:1}
.achip{background:#0d1117;border-radius:7px;padding:7px 12px}
.achip-id{font-size:13px;font-weight:800;color:#e6edf3}
.achip-ph{font-size:11px;font-weight:600;color:#e6edf3;font-family:monospace}
.anum{font-size:11px;font-weight:800;color:#4b5563;min-width:20px;text-align:right}
.aempty{padding:20px;text-align:center;color:#4b5563;font-size:13px}
.footer{display:flex;justify-content:space-between;align-items:center;margin-top:14px}
.tick{font-size:11px;color:#3fb950;font-family:monospace;opacity:0.7}
.hint{font-size:10px;color:#252b35}
@media(max-width:600px){.boxes{gap:8px}.box{padding:14px 10px}.bn{font-size:32px}}
</style>
</head>

<body>
<div class="db">

<div class="top-bar">
    <div class="db-title">&#128274; ${name} pool</div>
    <div class="top-right">
        <button id="lock-btn" class="lock-btn ${manualLock ? 'on' : ''}">${manualLock ? '&#128275; Unlock' : '&#128274; Lock'}</button>
        <div id="pill" class="pill ${poolLocked ? 'pill-locked' : 'pill-live'}">
            <div class="dot ${poolLocked ? 'dot-locked' : 'dot-live'}"></div>
            <span id="pill-text">${poolLocked ? 'Locked' : 'Live'}</span>
        </div>
    </div>
</div>

<div class="boxes">
    <div class="box ${poolLocked ? 'box-free locked-box' : 'box-free'}" id="free-box">
        <div class="bl ${poolLocked ? 'c-locked' : 'c-free'}" id="free-label">${poolLocked ? '&#128274; Locked' : '&#10003; Free'}</div>
        <div class="bn ${poolLocked ? 'c-locked' : 'c-free'}" id="num-free">${freeAccounts.length}</div>
        <div class="bd ${poolLocked ? 'd-locked' : 'd-free'}" id="free-desc">${poolLocked ? poolLockedReason : 'Accounts ready'}</div>
        <div id="unlock-block" style="display:${timeLocked ? 'block' : 'none'}">
            <div class="unlock-t" id="unlock-countdown">--:--:--</div>
            <div class="unlock-s">Unlocks at 04:00 (Zambia)</div>
        </div>
        <a href="${base}/view/free" class="vbtn">View <span class="vcnt" id="cnt-free">${freeAccounts.length}</span></a>
    </div>

    <div class="box box-inuse">
        <div class="bl c-inuse">&#9654; In use</div>
        <div class="bn c-inuse" id="num-inuse">${inUseAccounts.length}</div>
        <div class="bd d-inuse">Not yet logged out</div>
        <a href="${base}/view/inuse" class="vbtn">View <span class="vcnt" id="cnt-inuse">${inUseAccounts.length}</span></a>
    </div>

    <div class="box box-waiting">
        <div class="bl c-waiting">&#9203; Waiting 24h</div>
        <div class="bn c-waiting" id="num-waiting">${waitingAccounts.length}</div>
        <div class="bd d-waiting">Full account</div>
        <a href="${base}/view/waiting" class="vbtn">View <span class="vcnt" id="cnt-waiting">${waitingAccounts.length}</span></a>
    </div>
</div>

<div class="box box-total" id="total-box" style="margin-bottom:16px">
    <div class="bl c-total">&#8721; Total numbers</div>
    <div class="bn c-total" id="num-total">${freeAccounts.length + inUseAccounts.length + waitingAccounts.length}</div>
    <div class="bd d-total">All numbers in this pool</div>
    <a href="${base}/view/all" class="vbtn">View all <span class="vcnt" id="cnt-total">${freeAccounts.length + inUseAccounts.length + waitingAccounts.length}</span></a>
</div>

<div class="box box-bad" id="bad-box" style="margin-bottom:16px">
    <div class="bl c-bad">&#9888;&#65039; Invalid login</div>
    <div class="bn c-bad" id="num-bad">${badPasswordAccounts.length}</div>
    <div class="bd d-bad">Phone or password invalid</div>
    <a href="${base}/view/bad" class="vbtn">View <span class="vcnt" id="cnt-bad">${badPasswordAccounts.length}</span></a>
</div>

<div class="add-box">
    <div class="add-title">&#43; Add account</div>
    <div class="add-row">
        <input class="add-input" id="inp-phone" placeholder="Phone number" type="text">
        <input class="add-input" id="inp-pass" placeholder="Password" type="text">
        <button class="add-btn" id="add-btn">Add</button>
    </div>
    <div class="msg" id="add-msg"></div>
</div>

<div class="add-box">
    <div class="add-title">&#128273; Change all passwords</div>
    <div class="add-row">
        <input class="add-input" id="cp-old" placeholder="Current password (blank = all)" type="text">
        <input class="add-input" id="cp-new" placeholder="New password" type="text">
        <input class="add-input" id="cp-pin" placeholder="PIN" type="password" autocomplete="off" style="max-width:110px">
        <button class="add-btn" id="cp-btn">Change</button>
    </div>
    <div class="msg" id="cp-msg"></div>
</div>

<div class="alerts-area">
    <div class="abtn-row">
        <button class="abtn" id="view-btn">&#128065;&#65039; View IDs &amp; Numbers</button>
        <button class="abtn-clear" id="clear-btn">&#128260; Deposit / Clear</button>
    </div>

    <div class="abtn-row" style="margin-bottom:10px">
        <input id="rm-input" type="number" min="1" placeholder="Remove number..." style="flex:1;background:#161b22;border:1px solid #30363d;color:#e6edf3;padding:10px 12px;border-radius:8px;font-size:13px;outline:none">
        <button class="abtn-clear" id="rm-btn" style="flex:0 0 auto;white-space:nowrap">&#10005; Remove</button>
    </div>

    <div class="apanel" id="apanel">
        <button class="ahide" id="hide-btn">&#128274; Hide IDs &amp; Numbers</button>
        <div id="acontainer"><div class="aempty">No low balance accounts yet...</div></div>
    </div>
</div>

<div class="footer">
    <span class="tick" id="tick">--:--:-- CAT</span>
    <span class="hint">Live data &middot; Postgres &middot; Zambia Time</span>
</div>

</div>

<div id="note-printable" style="position:fixed;left:-9999px;top:0;width:400px;background:#fff;padding:32px 28px;font-family:sans-serif;">
    <div id="note-title" style="font-size:16px;font-weight:900;color:#0f172a;margin-bottom:4px;"></div>
    <div id="note-date" style="font-size:11px;color:#94a3b8;margin-bottom:20px;"></div>
    <hr style="border:none;border-top:2px solid #e2e8f0;margin-bottom:16px;">
    <div id="note-rows"></div>
    <div style="margin-top:20px;font-size:10px;color:#cbd5e1;text-align:center;">Login Pool Server 2 - ${name}</div>
</div>

<style>
.note-row{display:flex;align-items:baseline;gap:10px;padding:7px 0;border-bottom:1px solid #f1f5f9;font-size:13px;color:#0f172a}
.note-row:last-child{border-bottom:none}
.note-num{font-size:11px;font-weight:700;color:#94a3b8;min-width:22px;text-align:right}
.note-id{font-weight:800}
.note-sep{color:#cbd5e1}
.note-phone{font-family:monospace;font-size:12px;color:#334155}
</style>

<script>
(function() {
    function pad(n) {
        return String(n).padStart(2, '0');
    }

    function zambiaTime() {
        try {
            return new Date().toLocaleTimeString('en-GB', {
                timeZone: 'Africa/Lusaka',
                hour: '2-digit',
                minute: '2-digit',
                second: '2-digit'
            });
        } catch(e) {
            var d = new Date(Date.now() + 2 * 3600000);
            return pad(d.getUTCHours()) + ':' +
                pad(d.getUTCMinutes()) + ':' +
                pad(d.getUTCSeconds());
        }
    }

    setInterval(function() {
        document.getElementById('tick').textContent = zambiaTime() + ' CAT';
    }, 1000);

    document.getElementById('tick').textContent = zambiaTime() + ' CAT';

    function refreshStats() {
        fetch('${base}/stats')
            .then(function(r) {
                return r.json();
            })
            .then(function(d) {
                document.getElementById('num-free').textContent = d.free;
                document.getElementById('num-inuse').textContent = d.inUse;
                document.getElementById('num-waiting').textContent = d.waiting;

                document.getElementById('cnt-free').textContent = d.free;
                document.getElementById('cnt-inuse').textContent = d.inUse;
                document.getElementById('cnt-waiting').textContent = d.waiting;

                var total = (d.free || 0) + (d.inUse || 0) + (d.waiting || 0);
                var nt = document.getElementById('num-total'); if (nt) nt.textContent = total;
                var ct = document.getElementById('cnt-total'); if (ct) ct.textContent = total;

                var nb = document.getElementById('num-bad'); if (nb) nb.textContent = d.badPassword;
                var cb = document.getElementById('cnt-bad'); if (cb) cb.textContent = d.badPassword;

                var pill = document.getElementById('pill');
                var pillText = document.getElementById('pill-text');
                var freeBox = document.getElementById('free-box');
                var freeLabel = document.getElementById('free-label');
                var freeNum = document.getElementById('num-free');
                var freeDesc = document.getElementById('free-desc');
                var unlockBlock = document.getElementById('unlock-block');

                updateLockBtn(d.manualLock);

                if (d.locked) {
                    pill.className = 'pill pill-locked';
                    pill.querySelector('.dot').className = 'dot dot-locked';
                    pillText.textContent = 'Locked';

                    freeBox.className = 'box box-free locked-box';
                    freeLabel.className = 'bl c-locked';
                    freeLabel.innerHTML = '&#128274; Locked';
                    freeNum.className = 'bn c-locked';
                    freeDesc.className = 'bd d-locked';
                    freeDesc.textContent = d.reason;
                    unlockBlock.style.display = d.timeLocked ? 'block' : 'none';

                    var now = new Date();
                    var h = now.getUTCHours() + 2;
                    if (h >= 24) h -= 24;

                    var unlockMs = new Date(
                        Date.now() +
                        ((4 - h) * 3600000) -
                        (now.getUTCMinutes() * 60000) -
                        (now.getUTCSeconds() * 1000)
                    );

                    if (unlockMs < Date.now()) {
                        unlockMs = new Date(unlockMs.getTime() + 86400000);
                    }

                    var diff = unlockMs - Date.now();

                    if (diff > 0) {
                        var uh = Math.floor(diff / 3600000);
                        var um = Math.floor((diff % 3600000) / 60000);
                        var us = Math.floor((diff % 60000) / 1000);

                        document.getElementById('unlock-countdown').textContent =
                            uh + 'h ' + pad(um) + 'm ' + pad(us) + 's';
                    }

                } else {
                    pill.className = 'pill pill-live';
                    pill.querySelector('.dot').className = 'dot dot-live';
                    pillText.textContent = 'Live';

                    freeBox.className = 'box box-free';
                    freeLabel.className = 'bl c-free';
                    freeLabel.innerHTML = '&#10003; Free';
                    freeNum.className = 'bn c-free';
                    freeDesc.className = 'bd d-free';
                    freeDesc.textContent = 'Accounts ready';
                    unlockBlock.style.display = 'none';
                }
            })
            .catch(function() {});
    }

    var manualLockOn = ${manualLock ? 'true' : 'false'};

    function updateLockBtn(on) {
        manualLockOn = !!on;
        var btn = document.getElementById('lock-btn');
        btn.className = 'lock-btn' + (manualLockOn ? ' on' : '');
        btn.innerHTML = manualLockOn ? '&#128275; Unlock' : '&#128274; Lock';
    }

    document.getElementById('lock-btn').addEventListener('click', function() {
        var wantLock = !manualLockOn;
        var pin = prompt('Enter PIN to ' + (wantLock ? 'LOCK' : 'UNLOCK') + ' free accounts:');

        if (!pin) return;

        fetch('${base}/toggle-lock', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                pin: pin,
                lock: wantLock
            })
        })
        .then(function(r) {
            return r.json();
        })
        .then(function(d) {
            if (d.success) {
                updateLockBtn(d.manualLock);
                refreshStats();
            } else {
                alert(d.error || 'Error');
            }
        })
        .catch(function() {
            alert('Network error');
        });
    });

    setInterval(refreshStats, 2000);
    refreshStats();

    function showMsg(text, ok) {
        var el = document.getElementById('add-msg');
        el.textContent = text;
        el.className = 'msg ' + (ok ? 'msg-ok' : 'msg-err');
        el.style.display = 'block';

        setTimeout(function() {
            el.style.display = 'none';
        }, 3000);
    }

    // Remember the PIN: enter it once; next time only the phone is needed.
    var PIN_KEY = 'poolPin_${base}';
    (function(){ try { var sp = localStorage.getItem(PIN_KEY); if (sp) { var pe = document.getElementById('inp-pass'); if (pe && !pe.value) pe.value = sp; } } catch(e){} })();

    document.getElementById('add-btn').addEventListener('click', function() {
        var phone = document.getElementById('inp-phone').value.trim();
        var password = document.getElementById('inp-pass').value.trim();
        if (password) { try { localStorage.setItem(PIN_KEY, password); } catch(e){} }

        if (!phone || !password) {
            showMsg('Phone and password required', false);
            return;
        }

        phone = phone.replace(/\\s+/g, '');
        if (phone.charAt(0) === '0') phone = phone.substring(1);
        if (!/^\\d{9}$/.test(phone)) {
            showMsg('Phone must be 9 digits, e.g. 975232003', false);
            return;
        }

        fetch('${base}/add-account', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                phone: phone,
                password: password
            })
        })
        .then(function(r) {
            return r.json();
        })
        .then(function(d) {
            if (d.success) {
                showMsg('Account ' + phone + ' added!', true);
                document.getElementById('inp-phone').value = '';
                document.getElementById('inp-phone').focus();
                refreshStats();
            } else {
                showMsg(d.error || 'Error', false);
            }
        })
        .catch(function() {
            showMsg('Network error', false);
        });
    });

    // Change all passwords

    function showCpMsg(text, ok) {
        var el = document.getElementById('cp-msg');
        el.textContent = text;
        el.className = 'msg ' + (ok ? 'msg-ok' : 'msg-err');
        el.style.display = 'block';

        setTimeout(function() {
            el.style.display = 'none';
        }, 4000);
    }

    document.getElementById('cp-btn').addEventListener('click', function() {
        var oldPassword = document.getElementById('cp-old').value.trim();
        var newPassword = document.getElementById('cp-new').value.trim();
        var pin = document.getElementById('cp-pin').value.trim();
        var btn = document.getElementById('cp-btn');

        if (!newPassword) {
            showCpMsg('New password required', false);
            return;
        }

        if (!pin) {
            showCpMsg('PIN required', false);
            return;
        }

        var scope = oldPassword
            ? 'all accounts with password "' + oldPassword + '"'
            : 'ALL accounts in this pool';

        if (!confirm('Change password for ' + scope + ' to "' + newPassword + '"?')) return;

        btn.disabled = true;
        btn.textContent = 'Changing...';

        fetch('${base}/change-all-passwords', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                pin: pin,
                oldPassword: oldPassword,
                newPassword: newPassword
            })
        })
        .then(function(r) {
            return r.json();
        })
        .then(function(d) {
            if (d.success) {
                showCpMsg('Updated ' + d.updated + ' account(s)', true);
                document.getElementById('cp-old').value = '';
                document.getElementById('cp-new').value = '';
                document.getElementById('cp-pin').value = '';
            } else {
                showCpMsg(d.error || 'Error', false);
            }
        })
        .catch(function() {
            showCpMsg('Network error', false);
        })
        .then(function() {
            btn.disabled = false;
            btn.textContent = 'Change';
        });
    });

    // Alerts Panel

    var BOX_SIZE = 10;
    var panelOpen = false;

    function parseId(tabId) {
        var m = tabId.match(/ID:\\s*(\\S+)\\s*\\(([^)]+)\\)/);

        if (m) {
            return {
                id: m[1],
                phone: m[2].replace(/^\\+260/, '')
            };
        }

        m = tabId.match(/ID:\\s*(\\S+)\\s+(\\S+)/);

        if (m) {
            return {
                id: m[1],
                phone: m[2].replace(/^\\+260/, '')
            };
        }

        return {
            id: tabId.replace(/^ID:\\s*/, ''),
            phone: ''
        };
    }

    function flashCopied(btn) {
        var o = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(function() { btn.textContent = o; }, 1200);
    }

    function fallbackCopy(text, btn) {
        var ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        try { document.execCommand('copy'); flashCopied(btn); } catch (e) {}
        document.body.removeChild(ta);
    }

    function copyStr(text, btn) {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(
                function() { flashCopied(btn); },
                function() { fallbackCopy(text, btn); }
            );
        } else {
            fallbackCopy(text, btn);
        }
    }

    // Copy ONLY the IDs of a full box (one per line), e.g. "1231024=25".
    function copyBoxIds(bi, btn) {
        var box = _boxes[bi];
        if (!box) return;
        var txt = box.map(function(a) { return parseId(a.tabId).id; }).join('\\n');
        copyStr(txt, btn);
    }

    // Copy the IDs with their phone numbers, one per line.
    function copyBoxBoth(bi, btn) {
        var box = _boxes[bi];
        if (!box) return;
        var txt = box.map(function(a) {
            var p = parseId(a.tabId);
            return p.id + (p.phone ? '  ' + p.phone : '');
        }).join('\\n');
        copyStr(txt, btn);
    }

    // Deposit amount for one account = the "=NN" part of the ID
    // (falls back to the alert's amount field).
    function getAmount(a) {
        var p = parseId(a.tabId);
        var m = String(p.id).match(/=(\\d+(?:\\.\\d+)?)/);
        if (m) return parseFloat(m[1]);
        return parseFloat(a.amount) || 0;
    }

    function renderAlerts(data) {
        var container = document.getElementById('acontainer');
        var unique = [];
        var seen = {};

        data.forEach(function(a) {
            if (!seen[a.tabId]) {
                seen[a.tabId] = true;
                unique.push(a);
            }
        });

        if (unique.length === 0) {
            container.innerHTML = '<div class="aempty">No low balance accounts yet...</div>';
            return;
        }

        var boxes = [];

        for (var i = 0; i < unique.length; i += BOX_SIZE) {
            boxes.push(unique.slice(i, i + BOX_SIZE));
        }

        _boxes = boxes;
        _unique = unique;

        container.innerHTML = boxes.map(function(box, bi) {
            var full = box.length >= BOX_SIZE;

            var rowsHtml = box.map(function(a, ri) {
                var p = parseId(a.tabId);

                return '<div class="arow">' +
                    '<div class="achips">' +
                    '<div class="achip"><div class="achip-id">' + p.id + '</div></div>' +
                    (p.phone
                        ? '<div class="achip"><div class="achip-ph">' + p.phone + '</div></div>'
                        : '') +
                    '</div><div class="anum">' + (bi * BOX_SIZE + ri + 1) + '</div></div>';
            }).join('');

            var saveBtn = full
                ? '<div style="display:flex;gap:6px;flex-wrap:wrap;padding:10px 12px;background:#0d1117;">' +
                    '<button onclick="saveBox(' + bi + ',\\'both\\')" style="flex:1;min-width:120px;background:#10b981;color:#fff;border:none;padding:10px;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;">&#128190; IDs &amp; Numbers</button>' +
                    '<button onclick="saveBox(' + bi + ',\\'id\\')" style="flex:1;min-width:120px;background:#2563eb;color:#fff;border:none;padding:10px;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;">&#128190; IDs Only</button>' +
                    '<button onclick="copyBoxIds(' + bi + ', this)" style="flex:1;min-width:120px;background:#13233f;border:1px solid #2a4a7a;color:#8fb8ff;padding:10px;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;">&#128203; Copy IDs</button>' +
                    '<button onclick="copyBoxBoth(' + bi + ', this)" style="flex:1;min-width:120px;background:#13233f;border:1px solid #2a4a7a;color:#8fb8ff;padding:10px;border-radius:8px;font-size:12px;font-weight:700;cursor:pointer;">&#128203; Copy IDs &amp; Numbers</button>' +
                    '</div>'
                : '';

            var total = box.reduce(function(s, a) { return s + getAmount(a); }, 0);
            total = Math.round(total * 100) / 100;

            var totalBar = full
                ? '<div style="display:flex;justify-content:space-between;align-items:center;padding:10px 14px;background:#0d1117;border-top:1px solid #1a1a2e;">' +
                    '<span style="font-size:12px;color:#8b949e;font-weight:600;">Total to deposit</span>' +
                    '<span style="font-size:17px;color:#3fb950;font-weight:800;">K' + total + '</span>' +
                    '</div>'
                : '';

            return '<div class="abox">' +
                '<div class="abox-header">' +
                '<div class="abox-title">&#9888;&#65039; BOX ' + (bi + 1) + '</div>' +
                '<div class="abox-count' + (full ? ' full' : '') + '">' +
                box.length + ' / ' + BOX_SIZE +
                (full ? ' &bull; FULL' : '') +
                '</div></div>' +
                '<div class="abox-body">' + rowsHtml + '</div>' +
                totalBar +
                saveBtn +
                '</div>';
        }).join('');
    }

    function pollAlerts() {
        fetch('${base}/alerts')
            .then(function(r) {
                return r.json();
            })
            .then(function(data) {
                renderAlerts(data);
            })
            .catch(function() {});

        if (panelOpen) {
            setTimeout(pollAlerts, 5000);
        }
    }

    var _boxes = [];
    var _unique = [];

    function parseIdForPrint(tabId) {
        var m = tabId.match(/ID:\\s*(\\S+)\\s*\\(([^)]+)\\)/);

        if (m) {
            return {
                id: m[1],
                phone: m[2].replace(/^\\+260/, '')
            };
        }

        m = tabId.match(/ID:\\s*(\\S+)\\s+(\\S+)/);

        if (m) {
            return {
                id: m[1],
                phone: m[2].replace(/^\\+260/, '')
            };
        }

        return {
            id: tabId.replace(/^ID:\\s*/, ''),
            phone: ''
        };
    }

    function saveBox(bi, mode) {
        mode = mode || 'both';

        try {
            if (typeof html2canvas === 'undefined') {
                alert('Save failed: image library did not load. Check your internet connection and reload the page.');
                return;
            }

            var box = _boxes[bi];
            if (!box) return;

            var noteTitle = document.getElementById('note-title');
            var noteDate = document.getElementById('note-date');
            var noteRows = document.getElementById('note-rows');

            var titleLabel = mode === 'id'
                ? 'IDs Only'
                : mode === 'phone'
                    ? 'Numbers Only'
                    : 'IDs & Numbers';

            noteTitle.textContent =
                'BOX ' + (bi + 1) + ' - ' + titleLabel +
                ' (' + box.length + '/30 FULL)';

            noteDate.textContent = new Date().toLocaleString('en-GB');

            noteRows.innerHTML = box.map(function(a, ri) {
                var p = parseIdForPrint(a.tabId);

                if (mode === 'id') {
                    return '<div class="note-row">' +
                        '<span class="note-num">' + (ri + 1) + '.</span>' +
                        '<span class="note-id">' + p.id + '</span></div>';
                }

                if (mode === 'phone') {
                    return '<div class="note-row">' +
                        '<span class="note-num">' + (ri + 1) + '.</span>' +
                        '<span class="note-phone">' + p.phone + '</span></div>';
                }

                return '<div class="note-row">' +
                    '<span class="note-num">' + (ri + 1) + '.</span>' +
                    '<span class="note-id">' + p.id + '</span>' +
                    '<span class="note-sep">|</span>' +
                    '<span class="note-phone">' + p.phone + '</span></div>';
            }).join('');

            var el = document.getElementById('note-printable');

            html2canvas(el, {
                scale: 2,
                backgroundColor: '#ffffff',
                useCORS: true
            })
            .then(function(canvas) {
                canvas.toBlob(function(blob) {
                    if (!blob) {
                        alert('Could not generate image blob.');
                        return;
                    }

                    var url = URL.createObjectURL(blob);
                    var link = document.createElement('a');

                    link.download = 'box-' + (bi + 1) + '-' + mode + '.png';
                    link.href = url;

                    document.body.appendChild(link);
                    link.click();
                    document.body.removeChild(link);

                    setTimeout(function() {
                        URL.revokeObjectURL(url);
                    }, 5000);

                }, 'image/png');
            })
            .catch(function(err) {
                alert('html2canvas failed: ' + err.message);
            });

        } catch (err) {
            alert('Save failed: ' + (err && err.message ? err.message : err));
        }
    }

    window.saveBox = saveBox;

    document.getElementById('view-btn').addEventListener('click', function() {
        document.getElementById('view-btn').style.display = 'none';
        document.getElementById('apanel').style.display = 'block';
        panelOpen = true;
        pollAlerts();
    });

    document.getElementById('hide-btn').addEventListener('click', function() {
        document.getElementById('apanel').style.display = 'none';
        document.getElementById('view-btn').style.display = 'flex';
        panelOpen = false;
    });

    function removeByNumber() {
        var n = parseInt(document.getElementById('rm-input').value, 10);
        if (!n || n < 1 || n > _unique.length) {
            alert('Enter a valid number from the list (1 to ' + _unique.length + ').');
            return;
        }
        var entry = _unique[n - 1];
        if (!entry) { alert('Not found.'); return; }
        fetch('${base}/remove-alert', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tabId: entry.tabId })
        })
        .then(function(r) { return r.json(); })
        .then(function() {
            document.getElementById('rm-input').value = '';
            pollAlerts();
        })
        .catch(function() { alert('Error removing.'); });
    }

    document.getElementById('rm-btn').addEventListener('click', removeByNumber);
    document.getElementById('rm-input').addEventListener('keydown', function(e) {
        if (e.key === 'Enter') removeByNumber();
    });

    document.getElementById('clear-btn').addEventListener('click', function() {
        var pin = prompt('Enter PIN to clear alerts:');

        if (!pin) return;

        if (pin === '1234') {
            fetch('${base}/clear-alerts', {
                method: 'POST'
            })
            .then(function() {
                renderAlerts([]);
                alert('Alerts cleared!');
            })
            .catch(function() {
                alert('Error');
            });
        } else {
            alert('Wrong PIN');
        }
    });

})();
</script>
</body>
</html>`);

        } catch (e) {
            console.error('dashboard error:', e);
            res.status(500).send('Error: ' + e.message);
        }
    });

    // Startup lock check for this pool

    const { hour, minute } = getZambiaTime();
    applyLockState(checkLockStatus(hour, minute, 0, lockStartHour).shouldLock);
}

    await setupPool('Mwos', '/mwos', mwos, 'mwos_alerts');
    await setupPool('GSB', '/gsb', gsb, 'gsb_alerts');
};
