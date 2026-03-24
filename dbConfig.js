const mysql = require('mysql2/promise');

// 1. ฐานข้อมูลเดิม (สแกนนิ้ว HR)
const zkPool = mysql.createPool({
    host: '127.0.0.1',
    user: 'root',
    password: '',
    database: 'zk_logs', // ชื่อ DB เดิม
    waitForConnections: true,
    connectionLimit: 10
});

// 2. ฐานข้อมูลใหม่ (ACS DB)
const acsPool = mysql.createPool({
    host: '127.0.0.1',
    user: 'root',
    password: '',
    database: 'acsdb', // ชื่อ DB ใหม่ที่คุณต้องการ
    waitForConnections: true,
    connectionLimit: 10
});

module.exports = { zkPool, acsPool };