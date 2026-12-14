
const express = require('express');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { WebSocketServer } = require('ws');

// Настройки
const HOST_CODE = process.env.HOST_CODE || 'STREAM-HOST-7K2Q';
const PORT = process.env.PORT || 3000;

// ICE-настройки для WebRTC
const ICE_CONFIG = {
    iceServers: [
        {
            urls: 'stun:stun.l.google.com:19302'
        }
    ]
};

const rnd = () => crypto.randomBytes(3).toString('hex').toUpperCase();

let viewerCode = rnd();

const app = express();
const publicDir = path.join(__dirname, 'public');
const indexFile = path.join(publicDir, 'index.html');

// Главная страница
app.get('/', (req, res) => {
    if (!fs.existsSync(indexFile)) {
        console.error('ОШИБКА: public/index.html не найден:', indexFile);
        return res.status(500).send('Ошибка: файл public/index.html не найден');
    }

    res.sendFile(indexFile);
});

// ICE-конфигурация для стрима
app.get('/ice-config', (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.json(ICE_CONFIG);
});

// Проверка сервера
app.get('/health', (req, res) => {
    res.json({
        status: 'ok',
        service: 'STRIM',
        time: new Date().toISOString()
    });
});

// Остальные статические файлы
app.use(express.static(publicDir));

const server = http.createServer(app);
const wss = new WebSocketServer({ server });

const clients = new Map();
let hostId = null;

const bans = new Map();
const mutedIps = new Set();

const isBanned = (ip) =>
    [...bans.values()].some(b => b.ip === ip);

const getIp = (req) =>
    req.headers['cf-connecting-ip'] ||
    (req.headers['x-forwarded-for'] || '').split(',')[0].trim() ||
    req.socket.remoteAddress;

const send = (ws, message) => {
    if (ws && ws.readyState === 1) {
        ws.send(JSON.stringify(message));
    }
};

const all = (message) => {
    clients.forEach(c => send(c.ws, message));
};

function pushUsers() {
    if (!hostId || !clients.has(hostId)) return;

    const users = [];

    clients.forEach((c, id) => {
        if (c.role === 'viewer') {
            users.push({
                id,
                name: c.name,
                muted: mutedIps.has(c.ip)
            });
        }
    });

    const banList = [...bans.entries()].map(([key, b]) => ({
        key,
        name: b.name
    }));

    send(clients.get(hostId).ws, {
        type: 'users',
        users,
        bans: banList
    });
}

// WebSocket
wss.on('connection', (ws, req) => {
    const id = crypto.randomUUID();
    const ip = getIp(req);

    ws.on('message', (raw) => {
        let m;

        try {
            m = JSON.parse(raw);
        } catch {
            return;
        }

        const me = clients.get(id);

        // Вход
        if (m.type === 'join' && !me) {
            const name = String(m.name || '').trim().slice(0, 24);

            if (!name) {
                return send(ws, {
                    type: 'error',
                    text: 'Введите имя'
                });
            }

            let role;

            if (m.code === HOST_CODE) {
                if (hostId) {
                    return send(ws, {
                        type: 'error',
                        text: 'Стример уже в эфире'
                    });
                }

                role = 'host';
                hostId = id;

            } else if (m.code === viewerCode) {
                if (isBanned(ip)) {
                    return send(ws, {
                        type: 'error',
                        text: 'Вы забанены'
                    });
                }

                role = 'viewer';

            } else {
                return send(ws, {
                    type: 'error',
                    text: 'Неверный код'
                });
            }

            clients.set(id, {
                ws,
                name,
                role,
                ip
            });

            send(ws, {
                type: 'joined',
                id,
                role,
                viewerCode: role === 'host' ? viewerCode : undefined
            });

            all({
                type: 'chat',
                system: true,
                text: `${name} вошёл`
            });

            if (role === 'viewer' && hostId) {
                send(clients.get(hostId).ws, {
                    type: 'viewer-joined',
                    id
                });
            }

            if (role === 'host') {
                clients.forEach((c, cid) => {
                    if (c.role === 'viewer') {
                        send(ws, {
                            type: 'viewer-joined',
                            id: cid
                        });
                    }
                });
            }

            pushUsers();
            return;
        }

        if (!me) return;

        // Чат
        if (m.type === 'chat') {
            const text = String(m.text || '').slice(0, 500);

            if (me.role !== 'host' && mutedIps.has(me.ip)) {
                return send(ws, {
                    type: 'chat',
                    system: true,
                    text: 'Вы в муте, писать нельзя'
                });
            }

            if (text) {
                all({
                    type: 'chat',
                    name: me.name,
                    host: me.role === 'host',
                    text
                });
            }
        }

        // Передача сигналов WebRTC
        else if (m.type === 'signal' && clients.has(m.to)) {
            send(clients.get(m.to).ws, {
                type: 'signal',
                from: id,
                data: m.data
            });
        }

        // Модерация
        else if (m.type === 'mod' && me.role === 'host') {
            const target = clients.get(m.id);

            if (m.action === 'mute' && target && target.role === 'viewer') {
                mutedIps.add(target.ip);

                send(target.ws, {
                    type: 'chat',
                    system: true,
                    text: 'Стример выдал вам мут'
                });
            }

            else if (m.action === 'unmute' && target) {
                mutedIps.delete(target.ip);

                send(target.ws, {
                    type: 'chat',
                    system: true,
                    text: 'Мут снят'
                });
            }

            else if (m.action === 'ban' && target && target.role === 'viewer') {
                bans.set(
                    crypto.randomBytes(4).toString('hex'),
                    {
                        ip: target.ip,
                        name: target.name
                    }
                );

                send(target.ws, {
                    type: 'banned'
                });

                target.ws.close();
            }

            else if (m.action === 'unban') {
                bans.delete(m.key);
            }

            pushUsers();
        }

        // Новый код зрителей
        else if (m.type === 'new-code' && me.role === 'host') {
            viewerCode = rnd();

            send(ws, {
                type: 'viewer-code',
                code: viewerCode
            });
        }
    });

    // Отключение пользователя
    ws.on('close', () => {
        const me = clients.get(id);

        if (!me) return;

        clients.delete(id);

        if (id === hostId) {
            hostId = null;
            all({ type: 'host-left' });
        } else if (hostId && clients.has(hostId)) {
            send(clients.get(hostId).ws, {
                type: 'viewer-left',
                id
            });
        }

        all({
            type: 'chat',
            system: true,
            text: `${me.name} вышел`
        });

        pushUsers();
    });
});

// Запуск
server.listen(PORT, '0.0.0.0', () => {
    console.log('================================');
    console.log('STRIM успешно запущен!');
    console.log('Порт:', PORT);
    console.log('Папка сайта:', publicDir);
    console.log('Главная страница:', indexFile);
    console.log('Файл существует:', fs.existsSync(indexFile));
    console.log('Код стримера:', HOST_CODE);
    console.log('ICE-конфигурация: STUN');
    console.log('================================');
});
