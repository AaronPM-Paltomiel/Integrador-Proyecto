import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const PORT = Number(process.env.ALERT_WEBHOOK_PORT || 3901);
const HOST = process.env.ALERT_WEBHOOK_HOST || '0.0.0.0';
const OUT_FILE = process.env.ALERT_LOG_FILE || 'E:\\Desarrollo\\evidencias\\dmonster\\rubrica\\monitoreo\\fase-m2-m4\\alertas-recibidas.jsonl';

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });

const server = http.createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/health') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, service: 'dmonster-alert-webhook', port: PORT }));
        return;
    }

    if (req.method === 'POST' && (req.url === '/webhook' || req.url === '/')) {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try { parsed = JSON.parse(raw); } catch (_) { parsed = { raw }; }
            const entry = {
                recibido_en: new Date().toISOString(),
                origen_ip: req.socket.remoteAddress || null,
                monitor: parsed?.monitor?.name || null,
                estado: parsed?.heartbeat?.status === 1 ? 'UP' : (parsed?.heartbeat?.status === 0 ? 'DOWN' : 'OTRO'),
                mensaje: parsed?.msg || parsed?.heartbeat?.msg || null,
                latencia_ms: parsed?.heartbeat?.ping ?? null,
                payload_resumen: {
                    monitor_url: parsed?.monitor?.url || null,
                    heartbeat_time: parsed?.heartbeat?.time || null
                }
            };
            fs.appendFileSync(OUT_FILE, JSON.stringify(entry) + '\n', 'utf8');
            console.log('[ALERTA RECIBIDA]', JSON.stringify(entry));
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, recibido_en: entry.recibido_en }));
        });
        return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not found' }));
});

server.listen(PORT, HOST, () => {
    console.log(`Receptor local de alertas Uptime Kuma escuchando en http://${HOST}:${PORT}/webhook`);
});
