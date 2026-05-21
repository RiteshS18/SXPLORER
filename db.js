const sqlite3 = require('sqlite3');
const { open } = require('sqlite');
const path = require('path');
const fs = require('fs');

let dbPromise = null;

async function getDB() {
  if (dbPromise) return dbPromise;

  const dbPath = path.join(__dirname, 'sxplorer.db');
  const dbExists = fs.existsSync(dbPath);

  dbPromise = open({
    filename: dbPath,
    driver: sqlite3.Database
  });

  const db = await dbPromise;

  // Enable WAL mode for concurrency and support for foreign keys if needed
  await db.exec('PRAGMA journal_mode = WAL;');

  // Create tables if they do not exist
  await db.exec(`
    CREATE TABLE IF NOT EXISTS signupteacher (
      name TEXT,
      Email TEXT,
      Phno TEXT,
      TeacherID TEXT PRIMARY KEY,
      Password TEXT
    );

    CREATE TABLE IF NOT EXISTS teacherdashboard (
      StudentID TEXT PRIMARY KEY,
      name TEXT,
      ParentID TEXT,
      Password TEXT,
      eecMarks TEXT DEFAULT '0',
      eecRemarks TEXT DEFAULT '',
      PTISMarks TEXT DEFAULT '0',
      PTISRemarks TEXT DEFAULT '',
      CHEMMarks TEXT DEFAULT '0',
      CHEMRemarks TEXT DEFAULT '',
      PPMarks TEXT DEFAULT '0',
      PPRemarks TEXT DEFAULT '',
      \`FAI Marks\` TEXT DEFAULT '0',
      \`FAI Remarks\` TEXT DEFAULT '',
      \`PP LAB Marks\` TEXT DEFAULT '0',
      \`PP LAB Remarks\` TEXT DEFAULT '',
      \`FAI LAB Marks\` TEXT DEFAULT '0',
      \`FAI LAB Remarks\` TEXT DEFAULT '',
      ParentPhno TEXT,
      StudentPhno TEXT,
      TeacherID TEXT,
      enable_editing INTEGER DEFAULT 0,
      total_leaves INTEGER DEFAULT 5,
      leaves_taken INTEGER DEFAULT 0,
      remaining_leaves INTEGER DEFAULT 5,
      total_od_leaves INTEGER DEFAULT 5,
      od_leaves_taken INTEGER DEFAULT 0,
      remaining_od_leaves INTEGER DEFAULT 5
    );

    CREATE TABLE IF NOT EXISTS attendance (
      student_id TEXT,
      teacher_id TEXT,
      attendance_date TEXT,
      subject TEXT,
      status TEXT,
      PRIMARY KEY (student_id, teacher_id, attendance_date, subject)
    );

    CREATE TABLE IF NOT EXISTS leave_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id TEXT,
      name TEXT,
      leave_type TEXT,
      start_date TEXT,
      end_date TEXT,
      total_days INTEGER,
      reason TEXT,
      status TEXT DEFAULT 'Pending',
      document_path TEXT,
      submission_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS student_achievements (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      student_id TEXT,
      achievement_title TEXT,
      achievement_description TEXT,
      file_path TEXT,
      submission_date TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
      status TEXT DEFAULT 'Pending'
    );
  `);

  // Seed mock data if tables are empty
  const bcrypt = require('bcryptjs');
  const hashedTeacherPassword = bcrypt.hashSync('password123', 10);
  const hashedStudentPassword = bcrypt.hashSync('student123', 10);

  // Check if Test Teacher exists
  const teacherCheck = await db.get("SELECT TeacherID FROM signupteacher WHERE TeacherID = 'T1001'");
  if (!teacherCheck) {
    await db.run(
      "INSERT INTO signupteacher (name, Email, Phno, TeacherID, Password) VALUES (?, ?, ?, ?, ?)",
      ["Test Teacher", "testteacher@gmail.com", "+1234567890", "T1001", hashedTeacherPassword]
    );
  }

  // Check if Test Student exists
  const studentCheck = await db.get("SELECT StudentID FROM teacherdashboard WHERE StudentID = 'S1001'");
  if (!studentCheck) {
    await db.run(
      `INSERT INTO teacherdashboard (
        StudentID, name, ParentID, Password, 
        eecMarks, eecRemarks, PTISMarks, PTISRemarks, 
        CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, 
        \`FAI Marks\`, \`FAI Remarks\`, \`PP LAB Marks\`, \`PP LAB Remarks\`, \`FAI LAB Marks\`, \`FAI LAB Remarks\`,
        ParentPhno, StudentPhno, TeacherID, enable_editing,
        total_leaves, leaves_taken, remaining_leaves, total_od_leaves, od_leaves_taken, remaining_od_leaves
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        "S1001", "Ritesh Sharma", "P1001", hashedStudentPassword,
        "85", "Good", "78", "Satisfactory",
        "92", "Excellent", "88", "Very Good",
        "80", "Good", "90", "Excellent", "85", "Good",
        "+1234567891", "+1234567892", "T1001", 0,
        5, 0, 5, 5, 0, 5
      ]
    );
  }

  return db;
}

// Translate MySQL query syntax to SQLite syntax
function translateSQL(sql, params) {
  let translatedSql = sql;
  let translatedParams = params ? [...params] : [];

  // 1. SHOW COLUMNS FROM teacherdashboard -> PRAGMA table_info(teacherdashboard)
  if (/SHOW\s+COLUMNS\s+FROM\s+(\w+)/i.test(translatedSql)) {
    const match = translatedSql.match(/SHOW\s+COLUMNS\s+FROM\s+(\w+)/i);
    const tableName = match[1];
    translatedSql = `PRAGMA table_info(${tableName})`;
  }

  // 2. ON DUPLICATE KEY UPDATE status = VALUES(status) -> ON CONFLICT
  if (/ON\s+DUPLICATE\s+KEY\s+UPDATE/i.test(translatedSql)) {
    translatedSql = translatedSql.replace(
      /ON\s+DUPLICATE\s+KEY\s+UPDATE\s+status\s*=\s*VALUES\s*\(\s*status\s*\)/i,
      'ON CONFLICT(student_id, teacher_id, attendance_date, subject) DO UPDATE SET status = excluded.status'
    );
  }

  // 3. CAST(... AS UNSIGNED) -> CAST(... AS INTEGER)
  translatedSql = translatedSql.replace(/AS\s+UNSIGNED/gi, 'AS INTEGER');

  // 4. Handle IN (?) with array parameters expansion
  if (translatedParams.length > 0) {
    let newParams = [];
    let paramIndex = 0;
    
    let parts = translatedSql.split('?');
    let rebuiltSql = parts[0];
    
    for (let i = 0; i < parts.length - 1; i++) {
      const currentParam = translatedParams[paramIndex];
      if (Array.isArray(currentParam)) {
        const placeholders = currentParam.map(() => '?').join(', ');
        rebuiltSql += placeholders;
        newParams.push(...currentParam);
      } else {
        rebuiltSql += '?';
        newParams.push(currentParam);
      }
      rebuiltSql += parts[i + 1];
      paramIndex++;
    }
    translatedSql = rebuiltSql;
    translatedParams = newParams;
  }

  return { sql: translatedSql, params: translatedParams };
}

const pool = {
  async query(sql, params) {
    const db = await getDB();
    const isShowColumns = /SHOW\s+COLUMNS\s+FROM/i.test(sql);
    
    const { sql: sqliteSql, params: sqliteParams } = translateSQL(sql, params);

    try {
      if (sqliteSql.trim().toUpperCase().startsWith('SELECT') || sqliteSql.trim().toUpperCase().startsWith('PRAGMA')) {
        const rows = await db.all(sqliteSql, sqliteParams);
        
        if (isShowColumns) {
          // Map sqlite table_info columns to MySQL SHOW COLUMNS keys
          const mappedRows = rows.map(r => ({
            Field: r.name,
            Type: r.type,
            Null: r.notnull ? 'NO' : 'YES',
            Key: r.pk ? 'PRI' : '',
            Default: r.dflt_value,
            Extra: ''
          }));
          return [mappedRows];
        }
        
        return [rows];
      } else {
        const result = await db.run(sqliteSql, sqliteParams);
        return [{
          insertId: result.lastID,
          affectedRows: result.changes
        }];
      }
    } catch (err) {
      if (err.message && err.message.includes('UNIQUE constraint failed')) {
        const mappedErr = new Error(err.message);
        mappedErr.code = 'ER_DUP_ENTRY';
        throw mappedErr;
      }
      throw err;
    }
  }
};

module.exports = pool;
