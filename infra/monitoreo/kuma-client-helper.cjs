// Helper ejecutado dentro de dmonster-uptime-kuma usando /app/node_modules/socket.io-client
const { io } = require('/app/node_modules/socket.io-client');

const mode = process.argv[2] || 'setup';
const adminUser = process.env.KUMA_ADMIN_USER || 'dmonster_admin';
const adminPass = process.env.KUMA_ADMIN_PASS || 'DMonsterMonitoreo2026!';
const pubKey = process.env.DM_PUB_KEY || 'sb_publishable_ACJWlzQHlZjBrEguHvfOxg_3BJgxAaH';

const socket = io('http://127.0.0.1:3001', { transports: ['websocket'] });
const emitAsync = (ev, ...args) => new Promise((res) => socket.emit(ev, ...args, res));

let monitorList = {};
let heartbeatList = {};
let uptimeList = {};
let notificationList = [];

socket.on('monitorList', (d) => { monitorList = d || {}; });
socket.on('heartbeatList', (id, list) => { heartbeatList[id] = list || []; });
socket.on('heartbeat', (hb) => {
    if (!hb || !hb.monitorID) return;
    heartbeatList[hb.monitorID] = heartbeatList[hb.monitorID] || [];
    heartbeatList[hb.monitorID].push(hb);
});
socket.on('uptime', (id, type, val) => { uptimeList[`${id}_${type}`] = val; });
socket.on('notificationList', (d) => { notificationList = Array.isArray(d) ? d : []; });

async function ensureAuth() {
    const need = await emitAsync('needSetup');
    if (need) {
        const s = await emitAsync('setup', adminUser, adminPass);
        if (!s || !s.ok) throw new Error('Setup fallo: ' + JSON.stringify(s));
    }
    const r = await emitAsync('login', { username: adminUser, password: adminPass, token: '' });
    if (!r || !r.ok) throw new Error('Login fallo: ' + JSON.stringify(r));
    await new Promise((r) => setTimeout(r, 800));
}

(async () => {
    await new Promise((res, rej) => {
        socket.on('connect', res);
        socket.on('connect_error', rej);
        setTimeout(() => rej(new Error('Timeout Socket.IO')), 8000);
    });

    await ensureAuth();

    if (mode === 'setup') {
        let webhookId = null;
        const exWh = notificationList.find((n) => n.name === 'DMonster Webhook Local');
        if (exWh) {
            webhookId = exWh.id;
        } else {
            const wh = await emitAsync('addNotification', {
                name: 'DMonster Webhook Local',
                type: 'webhook',
                isDefault: true,
                active: true,
                webhookURL: 'http://dmonster-alert-webhook:3901/webhook',
                webhookContentType: 'json',
                applyExisting: true
            }, null);
            if (!wh || !wh.ok) throw new Error('Webhook fallo: ' + JSON.stringify(wh));
            webhookId = wh.id;
        }

        const notifMap = { [webhookId]: true };
        const specs = [
            {
                name: "D'Monster Frontend (login.html)",
                type: 'keyword',
                url: 'http://dmonster-frontend-test:5500/login.html',
                keyword: "D'Monster",
                interval: 20,
                retryInterval: 20,
                maxretries: 1,
                accepted_statuscodes: ['200-299'],
                notificationIDList: notifMap
            },
            {
                name: 'Supabase API REST (productos)',
                type: 'keyword',
                url: 'http://supabase_kong_dmonster-local:8000/rest/v1/productos?select=id&limit=1',
                headers: JSON.stringify({ apikey: pubKey }),
                keyword: '"id"',
                interval: 20,
                retryInterval: 20,
                maxretries: 1,
                accepted_statuscodes: ['200-299'],
                notificationIDList: notifMap
            },
            {
                name: 'Supabase Auth (GoTrue health)',
                type: 'keyword',
                url: 'http://supabase_auth_dmonster-local:9999/health',
                keyword: 'GoTrue',
                interval: 20,
                retryInterval: 20,
                maxretries: 1,
                accepted_statuscodes: ['200-299'],
                notificationIDList: notifMap
            },
            {
                name: 'PostgreSQL Local (SELECT 1)',
                type: 'postgres',
                databaseConnectionString: 'postgres://postgres:postgres@supabase_db_dmonster-local:5432/postgres',
                databaseQuery: 'SELECT 1;',
                interval: 20,
                retryInterval: 20,
                maxretries: 1,
                accepted_statuscodes: ['200-299'],
                notificationIDList: notifMap
            }
        ];

        const existing = Object.values(monitorList);
        const created = [];
        for (const spec of specs) {
            const found = existing.find((m) => m.name === spec.name);
            if (found) {
                created.push({ id: found.id, name: found.name, existed: true });
            } else {
                const r = await emitAsync('add', Object.assign({ active: true, ignoreTls: false, upsideDown: false }, spec));
                if (!r || !r.ok) throw new Error('Error monitor ' + spec.name + ': ' + JSON.stringify(r));
                created.push({ id: r.monitorID, name: spec.name, existed: false });
            }
        }
        console.log(JSON.stringify({ ok: true, webhookId, created }));
    } else if (mode === 'status') {
        const list = Object.values(monitorList).map((m) => {
            const hbs = heartbeatList[m.id] || [];
            const last = hbs.length ? hbs[hbs.length - 1] : null;
            const upKey = Object.keys(uptimeList).find((k) => k.startsWith(m.id + '_'));
            return {
                id: m.id,
                name: m.name,
                type: m.type,
                status: last ? last.status : null,
                ping: last ? last.ping : null,
                msg: last ? last.msg : null,
                time: last ? last.time : null,
                uptime: upKey ? uptimeList[upKey] : null,
                beats: hbs.length
            };
        });
        console.log(JSON.stringify({ ok: true, count: list.length, list }));
    }
    socket.disconnect();
    process.exit(0);
})().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
