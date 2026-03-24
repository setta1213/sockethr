const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');

const app = express();
app.use(cors());
const server = http.createServer(app);
const io = new Server(server, { cors: { origin: "*" } });

// 🌟 Import Modules
const zkModule = require('./modules/zkModule')(io);
const acsModule = require('./modules/acsModule')(io);

io.on('connection', (socket) => {
    console.log("🔌 New Connection:", socket.id);

    // กระจาย Event ให้แต่ละ Module จัดการ
    zkModule.handleEvents(socket);
    acsModule.handleEvents(socket);

    socket.on('disconnect', () => {
        zkModule.handleDisconnect(socket.id);
        console.log("❌ Disconnected:", socket.id);
    });
});

// 🔍 รวมศูนย์ Watcher
setInterval(async () => {
    await zkModule.watch();
    await acsModule.watch();
}, 2000);

server.listen(3033, () => console.log('🚀 Multi-Module Server on Port 3033'));