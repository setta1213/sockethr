const { zkPool } = require('../dbConfig');

// ตัวแปรเก็บสถานะภายใน Module
const activeUsers = new Map();
const userPreviousState = new Map();

module.exports = (io) => {
    // --- Socket Events ---
    const handleEvents = (socket) => {
        socket.on('join_employee_room', (userId) => {
            const strUserId = String(userId);
            socket.join(strUserId);
            if (!activeUsers.has(strUserId)) activeUsers.set(strUserId, new Set());
            activeUsers.get(strUserId).add(socket.id);
        });

        socket.on('join_admin_log', async (data) => {
            const page = data?.page || 1;
            const limit = 50;
            const offset = (page - 1) * limit;
            socket.join('admin_room');
            try {
                const [history] = await zkPool.execute(
                    `SELECT user_id, DATE_FORMAT(MAX(scan_time), '%Y-%m-%d %H:%i:%s') as timestamp,
                     MIN(scan_time) as check_in, MAX(scan_time) as check_out
                     FROM scan_records GROUP BY user_id, DATE(scan_time)
                     ORDER BY MAX(scan_time) DESC LIMIT ${limit} OFFSET ${offset}`
                );
                socket.emit('admin_history_log', { data: history, currentPage: page });
            } catch (error) { console.error("❌ ZK SQL Error:", error); }
        });
    };

    // --- Watcher Logic ---
    const watch = async () => {
        const activeUserIds = Array.from(activeUsers.keys());
        const hasAdmin = io.sockets.adapter.rooms.has('admin_room');
        if (activeUserIds.length === 0 && !hasAdmin) return;

        try {
            const [rows] = await zkPool.execute(
                `SELECT user_id, MIN(scan_time) as check_in, MAX(scan_time) as check_out 
                 FROM scan_records WHERE DATE(scan_time) = CURDATE() GROUP BY user_id`
            );
            
            const todayDataMap = new Map();
            rows.forEach(row => todayDataMap.set(String(row.user_id), row));

            activeUserIds.forEach(userId => {
                let check_in = null, check_out = null;
                if (todayDataMap.has(userId)) {
                    const data = todayDataMap.get(userId);
                    check_in = data.check_in;
                    check_out = data.check_out;
                    if (check_in && check_out && (new Date(check_out) - new Date(check_in)) / 1000 < 60) check_out = null;
                }

                const currentState = `${check_in}_${check_out}`;
                if (userPreviousState.get(userId) !== currentState) {
                    userPreviousState.set(userId, currentState);
                    const payload = {
                        check_in: check_in ? new Date(check_in).toLocaleString('sv-SE').replace('T', ' ') : null,
                        check_out: check_out ? new Date(check_out).toLocaleString('sv-SE').replace('T', ' ') : null
                    };
                    io.to(userId).emit('attendance_update', payload);
                    io.to('admin_room').emit('admin_new_log', { user_id: userId, ...payload, timestamp: new Date().toLocaleString('th-TH') });
                }
            });
        } catch (e) { console.error("❌ Watcher ZK Error:", e); }
    };

    const handleDisconnect = (socketId) => {
        for (const [userId, sockets] of activeUsers.entries()) {
            if (sockets.has(socketId)) {
                sockets.delete(socketId);
                if (sockets.size === 0) {
                    activeUsers.delete(userId);
                    userPreviousState.delete(userId);
                }
            }
        }
    };

    return { handleEvents, watch, handleDisconnect };
};