const { acsPool } = require('../dbConfig');

let lastAcsLogTime = null;

module.exports = (io) => {
    const handleEvents = (socket) => {
        socket.on('request_acs_history', async (data) => {
            try {
                await acsPool.query("SET time_zone = '+07:00'");

                // 🌟 สร้างตัวแปร Filter ไว้ใช้ซ้ำ (เน้นใช้ Index ของ log_time)
                const duplicateFilter = `
            NOT EXISTS (
                SELECT 1 FROM acs_logs l2 
                WHERE l2.controller_id = l.controller_id 
                AND l2.log_time < l.log_time 
                AND l2.log_time >= DATE_SUB(l.log_time, INTERVAL 1 HOUR)
            )
        `;

                // ก. ดึงข้อมูล 50 รายการ (จำกัดขอบเขตการเช็ค duplicate เพื่อให้เร็วขึ้น)
                const [rows] = await acsPool.execute(`
            SELECT l.log_time, l.controller_id, l.device_name, e.first_name, e.last_name, e.status
            FROM acs_logs l
            INNER JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
            WHERE l.log_time >= DATE_SUB(NOW(), INTERVAL 7 DAY) -- 🌟 เช็คแค่ย้อนหลัง 7 วันพอ เพื่อความเร็ว
            AND ${duplicateFilter}
            ORDER BY l.log_time DESC
            LIMIT 50
        `);

                const processedLogs = rows.map(row => ({
                    time: new Date(row.log_time).toLocaleString('th-TH'),
                    emp_id: row.controller_id,
                    name: `${row.first_name} ${row.last_name}`,
                    device: row.device_name,
                    status: row.status
                }));

                // ข. 🌟 ปรับปรุงการนับ Summary ให้เร็วขึ้น (Scan ตารางรอบเดียว)
                const [summaryResult] = await acsPool.execute(`
            SELECT 
                COUNT(CASE WHEN DATE(l.log_time) = DATE(NOW()) AND ${duplicateFilter} THEN 1 END) as total_scans_today,
                COUNT(DISTINCT CASE WHEN DATE(l.log_time) = DATE(NOW()) THEN l.controller_id END) as unique_users_today,
                COUNT(CASE WHEN MONTH(l.log_time) = MONTH(NOW()) AND YEAR(l.log_time) = YEAR(NOW()) AND ${duplicateFilter} THEN 1 END) as monthly_total
            FROM acs_logs l
            INNER JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
            WHERE l.log_time >= DATE_FORMAT(NOW() ,'%Y-%m-01') -- 🌟 ดึงเฉพาะของเดือนนี้มาคำนวณพอ
        `);

                // ค. กราฟ (ดึงเฉพาะที่จำเป็น)
                const [trendResult] = await acsPool.execute(`
            SELECT DATE_FORMAT(log_time, '%d/%m') as date, COUNT(*) as scans
            FROM acs_logs l
            INNER JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
            WHERE l.log_time >= DATE_SUB(NOW(), INTERVAL 30 DAY)
            AND ${duplicateFilter}
            GROUP BY date ORDER BY MIN(log_time) ASC
        `);

                socket.emit('acs_history_response', {
                    data: processedLogs,
                    summary: summaryResult[0] || {},
                    trendData: trendResult
                });

            } catch (error) {
                console.error("❌ SQL Speed Error:", error);
            }
        });


        socket.on('get_employees', async () => {
            try {
                const [rows] = await acsPool.execute(`
            SELECT emp_id, first_name, last_name, status 
            FROM employees 
            ORDER BY emp_id ASC
        `);
                socket.emit('employees_data', rows);
            } catch (e) {
                console.error("❌ Get Employees Error:", e);
            }
        });

        socket.on('delete_employee', async (emp_id) => {
            try {
                await acsPool.execute(`DELETE FROM employees WHERE emp_id = ?`, [emp_id]);
                socket.emit('employee_action_success', `ลบรหัสพนักงาน ${emp_id} เรียบร้อยแล้ว`);
            } catch (e) {
                console.error("❌ Delete Error:", e);
            }
        });
        // 3. ➕ ระบบเพิ่มพนักงานใหม่
        socket.on('add_employee', async (newEmp) => {
            const { emp_id, first_name, last_name, status } = newEmp;

            try {

                const [existing] = await acsPool.execute(
                    'SELECT emp_id FROM employees WHERE emp_id = ?',
                    [emp_id]
                );

                if (existing.length > 0) {
                    return socket.emit('employee_action_error', `รหัสพนักงาน ${emp_id} มีอยู่ในระบบแล้ว!`);
                }

                // ข. เพิ่มข้อมูลลงตาราง employees
                await acsPool.execute(
                    `INSERT INTO employees (emp_id, first_name, last_name, status) 
             VALUES (?, ?, ?, ?)`,
                    [emp_id, first_name, last_name, status || 'Active']
                );

                // ค. ส่งสัญญาณบอก Frontend ว่าสำเร็จ
                socket.emit('employee_action_success', `เพิ่มพนักงาน ${first_name} เรียบร้อยแล้ว`);

                // ง. อัปเดตรายชื่อใหม่ให้ทุกคนที่เปิดหน้านี้อยู่
                const [allEmployees] = await acsPool.execute('SELECT * FROM employees ORDER BY emp_id ASC');
                io.emit('employees_data', allEmployees);

            } catch (e) {
                console.error("❌ Add Employee Error:", e);
                socket.emit('employee_action_error', 'เกิดข้อผิดพลาดในการเพิ่มข้อมูล');
            }
        });
        // 📝 ระบบแก้ไขข้อมูลพนักงาน
        socket.on('update_employee', async (empData) => {
            const { emp_id, first_name, last_name, status } = empData;

            try {
                // อัปเดตข้อมูลโดยอ้างอิงจาก emp_id
                await acsPool.execute(
                    `UPDATE employees 
             SET first_name = ?, last_name = ?, status = ? 
             WHERE emp_id = ?`,
                    [first_name, last_name, status, emp_id]
                );

                // ส่งสัญญาณบอกคนแก้ว่าสำเร็จ
                socket.emit('employee_action_success', `อัปเดตข้อมูลคุณ ${first_name} เรียบร้อยแล้ว`);

                // 🌟 อัปเดตรายชื่อใหม่ให้ทุกคนที่เปิดหน้าจัดการพนักงานอยู่ (Real-time)
                const [allEmployees] = await acsPool.execute('SELECT * FROM employees ORDER BY emp_id ASC');
                io.emit('employees_data', allEmployees);

            } catch (e) {
                console.error("❌ Update Employee Error:", e);
                socket.emit('employee_action_error', 'ไม่สามารถอัปเดตข้อมูลได้');
            }
        });
        // 📊 ระบบดึงข้อมูลรายงาน (อิงตาม get_logs.php เดิม)
        socket.on('request_report_data', async (data) => {
            const { startDate, endDate, empId } = data;
            try {
                await acsPool.query("SET time_zone = '+07:00'");

                let conditions = [];
                let params = [];

                // 1. สร้างเงื่อนไข WHERE จากข้อมูลที่ส่งมา
                if (startDate) {
                    conditions.push("DATE(l.log_time) >= ?");
                    params.push(startDate);
                }
                if (endDate) {
                    conditions.push("DATE(l.log_time) <= ?");
                    params.push(endDate);
                }
                if (empId) {
                    conditions.push("TRIM(l.controller_id) = ?");
                    params.push(empId);
                }

                let whereClause = conditions.length > 0 ? "WHERE " + conditions.join(" AND ") : "";

                // 2. Query ดึงข้อมูล Group ตามวัน และหาเวลาเข้า-ออก
                // 2. Query ดึงข้อมูล Group ตามวัน และหาเวลาเข้า-ออก
                // 2. Query ดึงข้อมูล Group ตามวัน และหาเวลาเข้า-ออก
                const query = `
            SELECT 
                l.controller_id as emp_id, 
                e.first_name, 
                e.last_name,
                e.status as emp_status,
                DATE(l.log_time) as work_date, 
                MIN(TIME(l.log_time)) as check_in_time,
                MAX(TIME(l.log_time)) as check_out_time
            FROM acs_logs l
            LEFT JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
            ${whereClause}
            /* 🌟 แก้ตรงนี้: เพิ่ม first_name, last_name, status ลงไปใน GROUP BY ให้ครบ */
            GROUP BY 
                l.controller_id, 
                e.first_name, 
                e.last_name, 
                e.status, 
                DATE(l.log_time) 
            ORDER BY work_date DESC, check_in_time ASC
        `;

                const [rows] = await acsPool.execute(query, params);

                // 3. Logic ประมวลผลสถานะ (เหมือน PHP เป๊ะ)
                const processedLogs = rows.map(row => {
                    let inTime = row.check_in_time;
                    let outTime = row.check_out_time;
                    let status = '';

                    // ชื่อพนักงาน
                    let fullName = row.first_name ? `${row.first_name} ${row.last_name}` : `รหัส: ${row.emp_id}`;

                    // เงื่อนไขเวลา (PHP Logic)
                    if (inTime === outTime) {
                        if (inTime < '12:00:00') {
                            status = 'NO_OUT';
                            outTime = '-';
                        } else {
                            status = 'NO_IN';
                            inTime = '-';
                        }
                    } else {
                        if (inTime > '08:00:00') {
                            status = 'LATE';
                        } else {
                            status = 'NORMAL';
                        }
                    }

                    // แปลงรูปแบบวันที่เป็นไทย
                    const d = new Date(row.work_date);
                    const formattedDate = d.toLocaleDateString('th-TH', { year: 'numeric', month: '2-digit', day: '2-digit' });

                    return {
                        emp_id: row.emp_id,
                        full_name: fullName,
                        emp_status: row.emp_status,
                        raw_date: row.work_date, // ซ่อนไว้ใช้คำนวณวันขาดงาน
                        work_date: formattedDate,
                        check_in_time: inTime,
                        check_out_time: outTime,
                        status: status
                    };
                });

                socket.emit('report_data_response', processedLogs);

            } catch (error) {
                console.error("❌ Report Error:", error);
                socket.emit('report_data_error', 'เกิดข้อผิดพลาดในการดึงข้อมูลรายงาน');
            }
        });
        // 🖨️ ดึงข้อมูลสำหรับพิมพ์แยกทุกคน (เช็คว่ามีโค้ดก้อนนี้ในไฟล์หรือยัง?)
        // 🖨️ ดึงข้อมูลสำหรับพิมพ์แยกทุกคน
        socket.on('request_print_all', async (data) => {
            const { startDate, endDate } = data;
            if (!startDate || !endDate) return socket.emit('report_data_error', 'กรุณาระบุช่วงวันที่ให้ครบ');

            try {
                await acsPool.query("SET time_zone = '+07:00'");

                // 🌟 แก้ไข Query ให้รองรับ ONLY_FULL_GROUP_BY
                const query = `
                    SELECT 
                        l.controller_id as emp_id, 
                        e.first_name, 
                        e.last_name,
                        DATE(l.log_time) as work_date, 
                        MIN(TIME(l.log_time)) as check_in_time,
                        MAX(TIME(l.log_time)) as check_out_time
                    FROM acs_logs l
                    INNER JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
                    WHERE DATE(l.log_time) >= ? AND DATE(l.log_time) <= ?
                    GROUP BY l.controller_id, e.first_name, e.last_name, DATE(l.log_time)
                    ORDER BY l.controller_id ASC, work_date ASC
                `;

                const [rows] = await acsPool.execute(query, [startDate, endDate]);
                const [allEmployees] = await acsPool.execute('SELECT emp_id, first_name, last_name FROM employees');

                socket.emit('print_all_response', { logs: rows, employees: allEmployees, startDate, endDate });

            } catch (error) {
                // 💡 ถ้าพังอีก Error จะโชว์ที่หน้าต่าง Node.js Terminal นะครับ
                console.error("❌ Print All Error:", error);
                socket.emit('report_data_error', 'ดึงข้อมูลไม่สำเร็จ ตรวจสอบโค้ดหลังบ้าน');
            }
        });
    };

    // Watcher สำหรับข้อมูล Real-time (กรองซ้ำก่อนส่งไป Frontend)
    const watch = async () => {
        try {
            if (io.sockets.adapter.rooms.has('acs_room')) {
                const [rows] = await acsPool.execute(`
                    SELECT l.log_time, l.controller_id, l.device_name, e.first_name, e.last_name, e.status
                    FROM acs_logs l
                    INNER JOIN employees e ON TRIM(l.controller_id) = TRIM(e.emp_id)
                    ORDER BY l.log_time DESC LIMIT 1
                `);

                if (rows.length > 0) {
                    const latestLog = rows[0];
                    const currentLogTime = new Date(latestLog.log_time).getTime();

                    if (lastAcsLogTime !== currentLogTime) {
                        lastAcsLogTime = currentLogTime;

                        // ตรวจสอบเบื้องต้นว่าใน 1 ชม. ล่าสุด พนักงานคนนี้เคยมี Log หรือยัง
                        const [checkRecent] = await acsPool.execute(`
                            SELECT 1 FROM acs_logs 
                            WHERE controller_id = ? 
                            AND log_time < ? 
                            AND log_time >= DATE_SUB(?, INTERVAL 1 HOUR)
                            LIMIT 1
                        `, [latestLog.controller_id, latestLog.log_time, latestLog.log_time]);

                        // ถ้าไม่มีข้อมูลในช่วง 1 ชม. ก่อนหน้า (แปลว่าเป็นสแกนแรกของชั่วโมง) ให้ส่งข้อมูลไป
                        if (checkRecent.length === 0) {
                            io.to('acs_room').emit('acs_update', {
                                time: new Date(latestLog.log_time).toLocaleString('th-TH'),
                                emp_id: latestLog.controller_id,
                                name: `${latestLog.first_name} ${latestLog.last_name}`,
                                device: latestLog.device_name,
                                status: latestLog.status
                            });
                        }
                    }
                }
            }
        } catch (e) { console.error("❌ Watcher Error:", e); }
    };

    return { handleEvents, watch };
};