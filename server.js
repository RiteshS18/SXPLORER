const express = require('express');
const session = require('express-session');
const path = require('path');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const xlsx = require('xlsx');
const PDFDocument = require('pdfkit');
const fs = require('fs');
const twilio = require('twilio');
const pool = require('./db');

require('dotenv').config();

const app = express();
const PORT = process.env.PORT || 3000;

// Setup directories for uploads
const uploadDirs = [
  'uploads',
  'uploads/leave_documents',
  'uploads/achievements'
];
uploadDirs.forEach(dir => {
  if (!fs.existsSync(path.join(__dirname, dir))) {
    fs.mkdirSync(path.join(__dirname, dir), { recursive: true });
  }
});

// Configure Multer storage
const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    if (file.fieldname === 'student_excel_file' || file.fieldname === 'import_file') {
      cb(null, path.join(__dirname, 'uploads'));
    } else if (file.fieldname === 'document' && req.path.includes('achievement')) {
      cb(null, path.join(__dirname, 'uploads/achievements'));
    } else {
      cb(null, path.join(__dirname, 'uploads/leave_documents'));
    }
  },
  filename: function (req, file, cb) {
    const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
    cb(null, uniqueSuffix + path.extname(file.originalname));
  }
});
const upload = multer({ storage: storage });

// Session setup
app.use(session({
  secret: 'sxplorer-secret-key-12345',
  resave: false,
  saveUninitialized: true,
  cookie: { maxAge: 24 * 60 * 60 * 1000 } // 24 hours
}));

// Express configurations
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// Serve static files from root workspace so style.css and front images load correctly
app.use(express.static(path.join(__dirname)));
app.use('/uploads', express.static(path.join(__dirname, 'uploads')));

// Twilio SMS integration
const twilioClient = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN
  ? twilio(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN)
  : null;

async function sendNotificationSms(to, body) {
  if (!twilioClient) {
    console.log(`Twilio not configured. SMS not sent to ${to}: ${body}`);
    return;
  }
  try {
    await twilioClient.messages.create({
      body: body,
      from: process.env.TWILIO_PHONE_NUMBER,
      to: to
    });
    console.log(`SMS sent successfully to ${to}`);
  } catch (err) {
    console.error(`Error sending SMS to ${to}:`, err);
  }
}

// Utility function to get subjects dynamically
async function getSubjects() {
  try {
    const [cols] = await pool.query('SHOW COLUMNS FROM teacherdashboard');
    const subjects = [];
    for (const col of cols) {
      if (col.Field.endsWith('Marks')) {
        subjects.push(col.Field.slice(0, -5).trim());
      }
    }
    return subjects;
  } catch (err) {
    console.error('Error fetching subjects schema:', err);
    return ['eec', 'PTIS', 'CHEM', 'PP'];
  }
}

// Authentication Middlewares
function requireTeacher(req, res, next) {
  if (!req.session.TeacherID) {
    return res.redirect('/login');
  }
  next();
}

function requireStudent(req, res, next) {
  if (!req.session.StudentID) {
    return res.redirect('/login');
  }
  next();
}

function requireParent(req, res, next) {
  if (!req.session.ParentID) {
    return res.redirect('/login');
  }
  next();
}

// --- ROUTES ---

// 1. Landing Page
app.get('/', (req, res) => {
  res.render('index');
});

// 2. Authentication: Login
app.get('/login', (req, res) => {
  const errorMessage = req.session.errorMessage || '';
  const loginRole = req.session.loginRole || '';
  delete req.session.errorMessage;
  delete req.session.loginRole;
  res.render('login', { errorMessage, loginRole });
});

app.post('/login', async (req, res) => {
  const { role, username, password } = req.body;
  try {
    if (role === 'teacher') {
      const [rows] = await pool.query(
        'SELECT * FROM signupteacher WHERE TeacherID = ? OR Email = ?',
        [username, username]
      );
      if (rows.length > 0) {
        const row = rows[0];
        const passMatch = password === row.Password || bcrypt.compareSync(password, row.Password);
        if (passMatch) {
          req.session.TeacherID = row.TeacherID;
          return res.redirect('/teacher_dashboard');
        }
      }
    } else if (role === 'student') {
      const [rows] = await pool.query(
        'SELECT * FROM teacherdashboard WHERE StudentID = ?',
        [username]
      );
      if (rows.length > 0) {
        const row = rows[0];
        const passMatch = password === row.Password || bcrypt.compareSync(password, row.Password);
        if (passMatch) {
          req.session.StudentID = row.StudentID;
          return res.redirect('/student_dashboard');
        }
      }
    } else if (role === 'parent') {
      const [rows] = await pool.query(
        'SELECT * FROM teacherdashboard WHERE ParentID = ?',
        [username]
      );
      if (rows.length > 0) {
        const row = rows[0];
        const passMatch = password === row.Password || bcrypt.compareSync(password, row.Password);
        if (passMatch) {
          req.session.ParentID = row.ParentID;
          return res.redirect('/parent_dashboard');
        }
      }
    }
    req.session.errorMessage = 'Invalid username or password.';
    req.session.loginRole = role;
    res.redirect('/login');
  } catch (err) {
    console.error(err);
    req.session.errorMessage = 'An error occurred during login.';
    res.redirect('/login');
  }
});

// 3. Authentication: Signup (Teacher only)
app.get('/signup', (req, res) => {
  const userExists = req.session.userExists || false;
  const registered = req.session.registered || false;
  delete req.session.userExists;
  delete req.session.registered;
  res.render('signup', { userExists, registered });
});

app.post('/signup', async (req, res) => {
  const { name, email, phone, teacher_id, password } = req.body;
  try {
    const [rows] = await pool.query(
      'SELECT * FROM signupteacher WHERE TeacherID = ? OR Email = ?',
      [teacher_id, email]
    );
    if (rows.length > 0) {
      req.session.userExists = true;
      return res.redirect('/signup');
    }
    const hashedPassword = bcrypt.hashSync(password, 10);
    await pool.query(
      'INSERT INTO signupteacher (name, Email, Phno, TeacherID, Password) VALUES (?, ?, ?, ?, ?)',
      [name, email, phone, teacher_id, hashedPassword]
    );
    req.session.registered = true;
    res.redirect('/signup');
  } catch (err) {
    console.error(err);
    req.session.userExists = true;
    res.redirect('/signup');
  }
});

// 4. Logout
app.get('/logout', (req, res) => {
  req.session.destroy();
  res.redirect('/');
});

// 5. Teacher Dashboard
app.get('/teacher_dashboard', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  try {
    // Welcome Name
    let welcomeName = 'Teacher';
    const [nameRows] = await pool.query('SELECT name FROM signupteacher WHERE TeacherID = ?', [teacherId]);
    if (nameRows.length > 0) {
      welcomeName = 'Mr. ' + nameRows[0].name.split(' ')[0].toUpperCase();
    }

    // Stats
    const sql_stats = `
      SELECT COUNT(DISTINCT td.StudentID) as total_students,
             ( SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) / NULLIF(SUM(CASE WHEN a.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0) ) * 100 as average_attendance,
             ( SELECT COUNT(student_id) FROM (
                 SELECT a2.student_id,
                        (SUM(CASE WHEN a2.status = 'Present' THEN 1 ELSE 0 END) * 100.0) / NULLIF(SUM(CASE WHEN a2.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0) as att_percent
                 FROM attendance a2
                 WHERE a2.teacher_id = ?
                 GROUP BY a2.student_id
                 HAVING att_percent < 75
             ) as low_att_students ) as low_attendance_count
      FROM teacherdashboard td
      LEFT JOIN attendance a ON td.StudentID = a.student_id AND a.teacher_id = td.TeacherID
      WHERE td.TeacherID = ?
    `;
    const [statsRows] = await pool.query(sql_stats, [teacherId, teacherId]);
    const stats = statsRows[0] || {};
    const totalStudents = stats.total_students || 0;
    const averageAttendance = stats.average_attendance || 0;
    const lowAttendanceCount = stats.low_attendance_count || 0;

    // Top Performers
    const sql_top = `
      SELECT name, (
        (
          CAST(eecMarks AS UNSIGNED) +
          CAST(PTISMarks AS UNSIGNED) +
          CAST(CHEMMarks AS UNSIGNED) +
          CAST(PPMarks AS UNSIGNED) +
          CAST(\`FAI Marks\` AS UNSIGNED) +
          CAST(\`PP LAB Marks\` AS UNSIGNED) +
          CAST(\`FAI LAB Marks\` AS UNSIGNED)
        ) / 7
      ) as average_score
      FROM teacherdashboard
      WHERE TeacherID = ?
      ORDER BY average_score DESC
      LIMIT 5
    `;
    const [topPerformers] = await pool.query(sql_top, [teacherId]);

    // Low Attendance Students
    const sql_low_att = `
      SELECT td.name, ( SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) * 100.0 / NULLIF(SUM(CASE WHEN a.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0) ) as Attendance
      FROM teacherdashboard td
      JOIN attendance a ON td.StudentID = a.student_id
      WHERE td.TeacherID = ?
      GROUP BY td.StudentID, td.name
      HAVING Attendance < 75
      ORDER BY Attendance ASC
      LIMIT 5
    `;
    const [lowAttendanceStudents] = await pool.query(sql_low_att, [teacherId]);

    // Subject Averages
    const sql_subjects = `
      SELECT
        AVG(CAST(eecMarks AS UNSIGNED)) as avg_eec,
        AVG(CAST(PTISMarks AS UNSIGNED)) as avg_ptis,
        AVG(CAST(CHEMMarks AS UNSIGNED)) as avg_chem,
        AVG(CAST(PPMarks AS UNSIGNED)) as avg_pp,
        AVG(CAST(\`FAI Marks\` AS UNSIGNED)) as avg_fai,
        AVG(CAST(\`PP LAB Marks\` AS UNSIGNED)) as avg_pp_lab,
        AVG(CAST(\`FAI LAB Marks\` AS UNSIGNED)) as avg_fai_lab
      FROM teacherdashboard WHERE TeacherID = ?
    `;
    const [subjectAveragesRows] = await pool.query(sql_subjects, [teacherId]);
    const subjectAverages = subjectAveragesRows[0] || {};

    res.render('teacher_dashboard', {
      welcomeName,
      totalStudents,
      averageAttendance,
      lowAttendanceCount,
      topPerformers,
      lowAttendanceStudents,
      subjectAverages
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Internal Server Error');
  }
});

// 6. Student Dashboard
app.get('/student_dashboard', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  try {
    const [studentRows] = await pool.query('SELECT * FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    if (studentRows.length === 0) return res.status(404).send('Student not found');
    const student = studentRows[0];

    // Attendance stats
    const [attRows] = await pool.query(
      `SELECT status, COUNT(*) as count FROM attendance WHERE student_id = ? GROUP BY status`,
      [studentId]
    );
    let presentCount = 0, absentCount = 0, leaveCount = 0;
    attRows.forEach(row => {
      if (row.status === 'Present') presentCount = row.count;
      else if (row.status === 'Absent') absentCount = row.count;
      else if (row.status === 'Leave') leaveCount = row.count;
    });

    const totalDays = presentCount + absentCount + leaveCount;
    const attendancePercentage = totalDays > 0 ? ((presentCount / totalDays) * 100).toFixed(2) : 0;

    res.render('student_dashboard', {
      student,
      present_count: presentCount,
      absent_count: absentCount,
      leave_count: leaveCount,
      attendance_percentage: attendancePercentage
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Internal Server Error');
  }
});

// 7. Parent Dashboard
app.get('/parent_dashboard', requireParent, async (req, res) => {
  const parentId = req.session.ParentID;
  try {
    const [childRows] = await pool.query('SELECT * FROM teacherdashboard WHERE ParentID = ?', [parentId]);
    if (childRows.length === 0) return res.status(404).send('Child details not found');
    const child_info = childRows[0];

    // Attendance stats
    const [attRows] = await pool.query(
      `SELECT status, COUNT(*) as count FROM attendance WHERE student_id = ? GROUP BY status`,
      [child_info.StudentID]
    );
    let presentCount = 0, absentCount = 0, leaveCount = 0;
    attRows.forEach(row => {
      if (row.status === 'Present') presentCount = row.count;
      else if (row.status === 'Absent') absentCount = row.count;
      else if (row.status === 'Leave') leaveCount = row.count;
    });

    const totalDays = presentCount + absentCount + leaveCount;
    const attendancePercentage = totalDays > 0 ? ((presentCount / totalDays) * 100).toFixed(2) : 0;

    res.render('parent_dashboard', {
      child_info,
      present_count: presentCount,
      absent_count: absentCount,
      leave_count: leaveCount,
      attendance_percentage: attendancePercentage
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Internal Server Error');
  }
});

// 8. Student Management
app.get('/student_management', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || 'success';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const sql = `
      SELECT td.*,
             ( SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) * 100.0 /
               NULLIF(SUM(CASE WHEN a.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0)
             ) as AttendancePercentage
      FROM teacherdashboard td
      LEFT JOIN attendance a ON td.StudentID = a.student_id AND a.teacher_id = td.TeacherID
      WHERE td.TeacherID = ?
      GROUP BY td.StudentID
      ORDER BY td.name ASC
    `;
    const [students] = await pool.query(sql, [teacherId]);
    res.render('student_management', { students, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Internal Server Error');
  }
});

// 9. Delete Student
app.get('/delete_student', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const studentId = req.query.id;
  if (!studentId) {
    req.session.flash_message = 'No student ID provided.';
    req.session.flash_message_type = 'error';
    return res.redirect('/student_management');
  }
  try {
    await pool.query('DELETE FROM teacherdashboard WHERE StudentID = ? AND TeacherID = ?', [studentId, teacherId]);
    req.session.flash_message = 'Student deleted successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    console.error(err);
    req.session.flash_message = 'Error deleting student.';
    req.session.flash_message_type = 'error';
  }
  res.redirect('/student_management');
});

// 10. Add Students
app.get('/add_students', requireTeacher, (req, res) => {
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  const detailed_errors = req.session.flash_detailed_errors || [];
  const js_trigger_modal = req.session.js_trigger_modal || false;
  
  delete req.session.flash_message;
  delete req.session.flash_message_type;
  delete req.session.flash_detailed_errors;
  delete req.session.js_trigger_modal;

  res.render('add_students', { message, message_type, detailed_errors, js_trigger_modal });
});

app.post('/add_students', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { StudentID, name, ParentID, Password, eecMarks, eecRemarks, PTISMarks, PTISRemarks, CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, ParentPhno, StudentPhno } = req.body;
  
  try {
    const sql = `
      INSERT INTO teacherdashboard (
        StudentID, name, ParentID, Password, 
        eecMarks, eecRemarks, PTISMarks, PTISRemarks, 
        CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, 
        ParentPhno, StudentPhno, TeacherID 
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;
    await pool.query(sql, [
      StudentID, name, ParentID, Password,
      eecMarks, eecRemarks, PTISMarks, PTISRemarks,
      CHEMMarks, CHEMRemarks, PPMarks, PPRemarks,
      ParentPhno, StudentPhno, teacherId
    ]);
    req.session.flash_message = "New student record created successfully!";
    req.session.flash_message_type = 'success';
    req.session.js_trigger_modal = true;
  } catch (err) {
    req.session.flash_message_type = 'error';
    req.session.js_trigger_modal = true;
    if (err.code === 'ER_DUP_ENTRY') {
      req.session.flash_message = `Error: A student with the ID '${StudentID}' already exists.`;
    } else {
      req.session.flash_message = "Error executing statement: " + err.message;
    }
  }
  res.redirect('/add_students');
});

// Excel template download for bulk student creation
app.get('/export_students', requireTeacher, (req, res) => {
  try {
    const headers = [
      'StudentID', 'name', 'ParentID', 'Password', 'StudentPhno', 'ParentPhno',
      'eecMarks', 'eecRemarks', 'PTISMarks', 'PTISRemarks', 'CHEMMarks', 'CHEMRemarks',
      'PPMarks', 'PPRemarks'
    ];
    const data = [headers];
    const ws = xlsx.utils.aoa_to_sheet(data);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'New Student Template');
    
    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="student_upload_template.xlsx"');
    res.send(buffer);
  } catch (err) {
    console.error(err);
    res.status(500).send('Error generating template.');
  }
});

// Bulk student processing route
app.post('/add_students/upload', requireTeacher, upload.single('student_excel_file'), async (req, res) => {
  const teacherId = req.session.TeacherID;
  if (!req.file) {
    req.session.flash_message = "Error uploading file. Please try again.";
    req.session.flash_message_type = 'error';
    req.session.js_trigger_modal = true;
    return res.redirect('/add_students');
  }

  const detailed_errors = [];
  let success_count = 0;

  try {
    const workbook = xlsx.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const data = xlsx.utils.sheet_to_json(worksheet, { header: 1 });

    const sql = `
      INSERT INTO teacherdashboard (
        StudentID, name, ParentID, Password, 
        eecMarks, eecRemarks, PTISMarks, PTISRemarks, 
        CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, 
        ParentPhno, StudentPhno, TeacherID 
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `;

    for (let i = 1; i < data.length; i++) {
      const row = data[i];
      const studentID = row[0];
      const name = row[1];
      const parentID = row[2];
      const password_plain = row[3];
      const studentPhno = row[4];
      const parentPhno = row[5];
      const eecMarks = row[6];
      const eecRemarks = row[7];
      const ptisMarks = row[8];
      const ptisRemarks = row[9];
      const chemMarks = row[10];
      const chemRemarks = row[11];
      const ppMarks = row[12];
      const ppRemarks = row[13];

      if (!studentID) continue;

      try {
        await pool.query(sql, [
          studentID, name, parentID, password_plain,
          eecMarks, eecRemarks, ptisMarks, ptisRemarks,
          chemMarks, chemRemarks, ppMarks, ppRemarks,
          parentPhno, studentPhno, teacherId
        ]);
        success_count++;
      } catch (err) {
        if (err.code === 'ER_DUP_ENTRY') {
          detailed_errors.push(`Row ${i}: Student with ID '${studentID}' already exists.`);
        } else {
          detailed_errors.push(`Row ${i}: Failed to add student '${studentID}'. Error: ${err.message}`);
        }
      }
    }

    req.session.flash_message = `Bulk import complete. Successfully added ${success_count} students.`;
    req.session.flash_message_type = detailed_errors.length > 0 ? 'error' : 'success';
    req.session.flash_detailed_errors = detailed_errors;
    req.session.js_trigger_modal = true;
  } catch (err) {
    req.session.flash_message = "Error reading the Excel file: " + err.message;
    req.session.flash_message_type = 'error';
    req.session.js_trigger_modal = true;
  } finally {
    // Delete temp file
    fs.unlink(req.file.path, () => {});
  }
  res.redirect('/add_students');
});

// 11. Edit Student
app.get('/edit_student', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const studentId = req.query.id;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  const js_trigger_modal = req.session.js_trigger_modal || false;
  
  delete req.session.flash_message;
  delete req.session.flash_message_type;
  delete req.session.js_trigger_modal;

  try {
    const [rows] = await pool.query(
      'SELECT * FROM teacherdashboard WHERE StudentID = ? AND TeacherID = ?',
      [studentId, teacherId]
    );
    if (rows.length === 0) return res.status(404).send('Student not found');
    res.render('edit_student', { student: rows[0], message, message_type, js_trigger_modal });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/edit_student', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { StudentID, name, ParentID, StudentPhno, ParentPhno, Password, eecMarks, eecRemarks, PTISMarks, PTISRemarks, CHEMMarks, CHEMRemarks, PPMarks, PPRemarks } = req.body;

  try {
    let sql, params;
    if (Password && Password.trim() !== '') {
      const hashedPassword = bcrypt.hashSync(Password, 10);
      sql = `
        UPDATE teacherdashboard SET
          name = ?, ParentID = ?, StudentPhno = ?, ParentPhno = ?, Password = ?,
          eecMarks = ?, eecRemarks = ?, PTISMarks = ?, PTISRemarks = ?,
          CHEMMarks = ?, CHEMRemarks = ?, PPMarks = ?, PPRemarks = ?
        WHERE StudentID = ? AND TeacherID = ?
      `;
      params = [name, ParentID, StudentPhno, ParentPhno, hashedPassword, eecMarks, eecRemarks, PTISMarks, PTISRemarks, CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, StudentID, teacherId];
    } else {
      sql = `
        UPDATE teacherdashboard SET
          name = ?, ParentID = ?, StudentPhno = ?, ParentPhno = ?,
          eecMarks = ?, eecRemarks = ?, PTISMarks = ?, PTISRemarks = ?,
          CHEMMarks = ?, CHEMRemarks = ?, PPMarks = ?, PPRemarks = ?
        WHERE StudentID = ? AND TeacherID = ?
      `;
      params = [name, ParentID, StudentPhno, ParentPhno, eecMarks, eecRemarks, PTISMarks, PTISRemarks, CHEMMarks, CHEMRemarks, PPMarks, PPRemarks, StudentID, teacherId];
    }

    await pool.query(sql, params);
    req.session.flash_message = "Student details updated successfully.";
    req.session.flash_message_type = 'success';
    req.session.js_trigger_modal = true;
  } catch (err) {
    req.session.flash_message = "Update failed: " + err.message;
    req.session.flash_message_type = 'error';
    req.session.js_trigger_modal = true;
  }
  res.redirect(`/edit_student?id=${StudentID}`);
});

// 12. View Student Details
app.get('/view_student', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const studentId = req.query.id;
  if (!studentId) return res.redirect('/student_management');

  try {
    const sql_student = `
      SELECT td.*,
             ( SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) * 100.0 /
               NULLIF(SUM(CASE WHEN a.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0)
             ) as AttendancePercentage
      FROM teacherdashboard td
      LEFT JOIN attendance a ON td.StudentID = a.student_id
      WHERE td.StudentID = ? AND td.TeacherID = ?
      GROUP BY td.StudentID
    `;
    const [studentRows] = await pool.query(sql_student, [studentId, teacherId]);
    if (studentRows.length === 0) {
      req.session.flash_message = "Error: Student not found or you do not have permission.";
      req.session.flash_message_type = 'error';
      return res.redirect('/student_management');
    }
    
    const [achievements] = await pool.query(
      'SELECT * FROM student_achievements WHERE student_id = ? ORDER BY submission_date DESC',
      [studentId]
    );

    res.render('view_student', { student: studentRows[0], achievements });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 13. Attendance Management
app.get('/attendance_management', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const attendanceDate = req.query.date || new Date().toISOString().split('T')[0];
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  const js_trigger_modal = req.session.js_trigger_modal || false;

  delete req.session.flash_message;
  delete req.session.flash_message_type;
  delete req.session.js_trigger_modal;

  try {
    const subjects = await getSubjects();
    
    // Students on Approved Leave today
    const sql_leaves = `
      SELECT lr.student_id
      FROM leave_requests lr
      JOIN teacherdashboard td ON lr.student_id = td.StudentID
      WHERE td.TeacherID = ? AND lr.status = 'Approved' AND ? BETWEEN lr.start_date AND lr.end_date
    `;
    const [leaveRows] = await pool.query(sql_leaves, [teacherId, attendanceDate]);
    const students_on_leave = leaveRows.map(row => row.student_id);

    // Students list
    const [students] = await pool.query('SELECT StudentID, name FROM teacherdashboard WHERE TeacherID = ? ORDER BY name ASC', [teacherId]);

    // Existing attendance
    const [attRows] = await pool.query(
      'SELECT student_id, subject, status FROM attendance WHERE teacher_id = ? AND attendance_date = ?',
      [teacherId, attendanceDate]
    );

    const existing_attendance = {};
    attRows.forEach(row => {
      if (!existing_attendance[row.student_id]) {
        existing_attendance[row.student_id] = {};
      }
      existing_attendance[row.student_id][row.subject] = row.status;
    });

    res.render('attendance_management', {
      attendanceDate,
      subjects,
      students,
      students_on_leave,
      existing_attendance,
      message,
      message_type,
      js_trigger_modal
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/attendance_management', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { action, attendance_date, student_ids, all_subjects, attendance } = req.body;

  if (action !== 'mark_daily') return res.redirect('/attendance_management');

  const student_ids_arr = Array.isArray(student_ids) ? student_ids : (student_ids ? [student_ids] : []);
  const subjects_arr = Array.isArray(all_subjects) ? all_subjects : (all_subjects ? [all_subjects] : []);
  const attendance_data = attendance || {};

  try {
    const sql_insert = `
      INSERT INTO attendance (student_id, teacher_id, attendance_date, subject, status)
      VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status)
    `;

    const absent_notifications = {};

    for (const studentId of student_ids_arr) {
      for (const subject of subjects_arr) {
        const isPresent = attendance_data[studentId] && attendance_data[studentId][subject] === 'Present';
        const status = isPresent ? 'Present' : 'Absent';
        
        await pool.query(sql_insert, [studentId, teacherId, attendance_date, subject, status]);

        if (status === 'Absent') {
          if (!absent_notifications[studentId]) {
            absent_notifications[studentId] = [];
          }
          absent_notifications[studentId].push(subject);
        }
      }
    }

    // Trigger Twilio notification for absent students
    const absentIds = Object.keys(absent_notifications);
    if (absentIds.length > 0) {
      for (const studentId of absentIds) {
        const [infoRows] = await pool.query(
          'SELECT name, StudentPhno, ParentPhno FROM teacherdashboard WHERE StudentID = ?',
          [studentId]
        );
        if (infoRows.length > 0) {
          const info = infoRows[0];
          const studentName = info.name;
          const studentPhoneNumber = info.StudentPhno;
          const parentPhoneNumber = info.ParentPhno;
          const absentSubjects = absent_notifications[studentId].join(', ');
          const formattedDate = new Date(attendance_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });

          const parentMessage = `Sxplorer Alert: Your child, ${studentName}, was marked absent today (${formattedDate}) for: ${absentSubjects}.`;
          const studentMessage = `Sxplorer Alert: You were marked absent today (${formattedDate}) for: ${absentSubjects}.`;

          if (parentPhoneNumber) await sendNotificationSms(parentPhoneNumber, parentMessage);
          if (studentPhoneNumber) await sendNotificationSms(studentPhoneNumber, studentMessage);
        }
      }
    }

    req.session.flash_message = `Attendance for ${new Date(attendance_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })} has been saved successfully!`;
    req.session.flash_message_type = 'success';
    req.session.js_trigger_modal = true;
  } catch (err) {
    console.error(err);
    req.session.flash_message = 'Error saving attendance: ' + err.message;
    req.session.flash_message_type = 'error';
    req.session.js_trigger_modal = true;
  }

  res.redirect(`/attendance_management?date=${attendance_date}`);
});

// Import Attendance excel sheet bulk edit
app.post('/import_handler', requireTeacher, upload.single('import_file'), async (req, res) => {
  const teacherId = req.session.TeacherID;
  if (!req.file) {
    req.session.flash_message = "File upload error or no file was selected.";
    req.session.flash_message_type = 'error';
    return res.redirect('/attendance_management');
  }

  try {
    const workbook = xlsx.readFile(req.file.path);
    const sheetName = workbook.SheetNames[0];
    const worksheet = workbook.Sheets[sheetName];
    const rawData = xlsx.utils.sheet_to_json(worksheet, { header: 1 });

    const title_text = rawData[0] && rawData[0][0] ? rawData[0][0] : '';
    const match = title_text.match(/(\w+),\s*(\d{4})/);
    const monthName = match ? match[1] : '';
    const year = match ? parseInt(match[2]) : new Date().getFullYear();
    const month = monthName ? new Date(Date.parse(monthName + " 1, " + year)).getMonth() + 1 : new Date().getMonth() + 1;

    // Detect grid column mappings (row 3: days, row 4: subjects)
    const daysRow = rawData[2] || [];
    const subjectsRow = rawData[3] || [];
    const columnMap = {};
    let currentDay = 0;

    for (let col = 1; col < daysRow.length; col++) {
      const dayVal = daysRow[col];
      if (dayVal !== null && dayVal !== undefined && !isNaN(dayVal)) {
        currentDay = parseInt(dayVal);
      }
      const subject = subjectsRow[col];
      if (currentDay > 0 && subject) {
        columnMap[col] = { day: currentDay, subject: subject.toLowerCase() };
      }
    }

    let updated_count = 0;
    const sql_find = 'SELECT StudentID FROM teacherdashboard WHERE name = ? AND TeacherID = ? LIMIT 1';
    const sql_update = `
      INSERT INTO attendance (student_id, teacher_id, attendance_date, subject, status)
      VALUES (?, ?, ?, ?, ?) ON DUPLICATE KEY UPDATE status = VALUES(status)
    `;

    // Loop rows starting from 5 (index 4)
    for (let r = 4; r < rawData.length; r++) {
      const studentName = rawData[r] && rawData[r][0] ? rawData[r][0].trim() : '';
      if (!studentName) continue;

      const [stuRows] = await pool.query(sql_find, [studentName, teacherId]);
      if (stuRows.length > 0) {
        const studentId = stuRows[0].StudentID;
        
        for (let col = 1; col < rawData[r].length; col++) {
          if (!columnMap[col]) continue;

          const { day, subject } = columnMap[col];
          const val = rawData[r][col] ? rawData[r][col].trim().toUpperCase() : '';
          let status = '';
          if (val === 'P' || val === 'PRESENT') status = 'Present';
          else if (val === 'A' || val === 'ABSENT') status = 'Absent';
          else if (val === 'L' || val === 'LEAVE') status = 'Leave';

          if (status) {
            const dateStr = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
            const [result] = await pool.query(sql_update, [studentId, teacherId, dateStr, subject, status]);
            if (result.affectedRows > 0) {
              updated_count++;
            }
          }
        }
      }
    }

    req.session.flash_message = `${updated_count} attendance records were successfully imported/updated.`;
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = "Error processing file: " + err.message;
    req.session.flash_message_type = 'error';
  } finally {
    fs.unlink(req.file.path, () => {});
  }
  res.redirect('/attendance_management');
});

// 14. Review Achievements
app.get('/review_achievements', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const sql = `
      SELECT sa.*
      FROM student_achievements sa
      JOIN teacherdashboard td ON sa.student_id = td.StudentID
      WHERE td.TeacherID = ?
      ORDER BY sa.submission_date DESC
    `;
    const [achievements] = await pool.query(sql, [teacherId]);
    res.render('review_achievements', { achievements, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/review_achievements', requireTeacher, async (req, res) => {
  const { achievement_id, action } = req.body;
  if (!achievement_id || !action) return res.redirect('/review_achievements');
  
  const status = action === 'approve' ? 'Approved' : 'Rejected';
  try {
    await pool.query('UPDATE student_achievements SET status = ? WHERE id = ?', [status, achievement_id]);
    req.session.flash_message = `Achievement status updated to ${status}.`;
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update status: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/review_achievements');
});

// 15. Leave Management (Teacher Page)
app.get('/leave_management', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const sql_requests = `
      SELECT lr.*
      FROM leave_requests lr
      JOIN teacherdashboard td ON lr.student_id = td.StudentID
      WHERE td.TeacherID = ?
      ORDER BY lr.start_date DESC
    `;
    const [requests] = await pool.query(sql_requests, [teacherId]);

    const sql_limits = `
      SELECT StudentID, name, ParentPhno, StudentPhno,
             total_leaves, leaves_taken, remaining_leaves, total_od_leaves, od_leaves_taken, remaining_od_leaves, enable_editing
      FROM teacherdashboard
      WHERE TeacherID = ?
      ORDER BY name ASC
    `;
    const [student_limits] = await pool.query(sql_limits, [teacherId]);

    res.render('leave_management', { requests, student_limits, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// Update student limits
app.post('/update_student_limits', requireTeacher, async (req, res) => {
  const { StudentID, total_leaves, total_od_leaves } = req.body;
  try {
    await pool.query(
      'UPDATE teacherdashboard SET total_leaves = ?, remaining_leaves = ? - leaves_taken, total_od_leaves = ?, remaining_od_leaves = ? - od_leaves_taken WHERE StudentID = ?',
      [total_leaves, total_leaves, total_od_leaves, total_od_leaves, StudentID]
    );
    req.session.flash_message = 'Leave limits updated successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update leave limits: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/leave_management');
});

// Enable/Disable editing
app.get('/enable_editing', requireTeacher, async (req, res) => {
  const { id, status } = req.query;
  const editing_status = status === '1' ? 1 : 0;
  try {
    await pool.query('UPDATE teacherdashboard SET enable_editing = ? WHERE StudentID = ?', [editing_status, id]);
    req.session.flash_message = `Student editing ${editing_status ? 'enabled' : 'disabled'} successfully.`;
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update setting.';
    req.session.flash_message_type = 'error';
  }
  res.redirect('/leave_management');
});

// Update leave request status (Approved/Declined)
app.get('/update_leave_status', requireTeacher, async (req, res) => {
  const { id, status } = req.query;
  if (!id || !status) return res.redirect('/leave_management');

  try {
    const [lrRows] = await pool.query('SELECT * FROM leave_requests WHERE id = ?', [id]);
    if (lrRows.length === 0) return res.redirect('/leave_management');
    const lr = lrRows[0];

    const [stuRows] = await pool.query('SELECT * FROM teacherdashboard WHERE StudentID = ?', [lr.student_id]);
    if (stuRows.length === 0) return res.redirect('/leave_management');
    const student = stuRows[0];

    // Check if transition is approved and limits are sufficient
    if (status === 'Approved') {
      if (lr.leave_type === 'On-Duty') {
        if (student.remaining_od_leaves < lr.total_days) {
          req.session.flash_message = 'Insufficient On-Duty leave balance.';
          req.session.flash_message_type = 'error';
          return res.redirect('/leave_management');
        }
        // Deduct On-Duty leave balance
        await pool.query(
          'UPDATE teacherdashboard SET od_leaves_taken = od_leaves_taken + ?, remaining_od_leaves = remaining_od_leaves - ? WHERE StudentID = ?',
          [lr.total_days, lr.total_days, lr.student_id]
        );

        // Mark as present on absent days during the OD dates
        const start = new Date(lr.start_date);
        const end = new Date(lr.end_date);
        const dateList = [];
        for (let d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
          dateList.push(new Date(d).toISOString().split('T')[0]);
        }

        if (dateList.length > 0) {
          const sql_att_update = `
            UPDATE attendance 
            SET status = 'Present' 
            WHERE student_id = ? AND attendance_date IN (?) AND status = 'Absent'
          `;
          await pool.query(sql_att_update, [lr.student_id, dateList]);
        }
      } else {
        if (student.remaining_leaves < lr.total_days) {
          req.session.flash_message = 'Insufficient general leave balance.';
          req.session.flash_message_type = 'error';
          return res.redirect('/leave_management');
        }
        // Deduct general leaves balance
        await pool.query(
          'UPDATE teacherdashboard SET leaves_taken = leaves_taken + ?, remaining_leaves = remaining_leaves - ? WHERE StudentID = ?',
          [lr.total_days, lr.total_days, lr.student_id]
        );
      }
    }

    // Update status
    await pool.query('UPDATE leave_requests SET status = ? WHERE id = ?', [status, id]);

    // Send SMS Notification
    const parentPhone = student.ParentPhno;
    const studentPhone = student.StudentPhno;
    const dateFormatted = new Date(lr.start_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    const notificationText = `Sxplorer Leave Alert: Leave request for ${student.name} starting ${dateFormatted} has been ${status}.`;

    if (parentPhone) await sendNotificationSms(parentPhone, notificationText);
    if (studentPhone) await sendNotificationSms(studentPhone, notificationText);

    req.session.flash_message = `Leave request for ${student.name} was successfully ${status.toLowerCase()}.`;
    req.session.flash_message_type = 'success';
  } catch (err) {
    console.error(err);
    req.session.flash_message = 'Failed to update leave status: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/leave_management');
});

// 16. Add Achievement (Student Portal)
app.get('/add_achievement', requireStudent, (req, res) => {
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;
  res.render('add_achievement', { message, message_type });
});

app.post('/add_achievement', requireStudent, upload.single('document'), async (req, res) => {
  const studentId = req.session.StudentID;
  const { title, date, description } = req.body;
  const filePath = req.file ? `/uploads/achievements/${req.file.filename}` : '';

  try {
    await pool.query(
      'INSERT INTO student_achievements (student_id, achievement_title, achievement_description, file_path, submission_date, status) VALUES (?, ?, ?, ?, ?, ?)',
      [studentId, title, description, filePath, date, 'Pending']
    );
    req.session.flash_message = 'Achievement submitted successfully for teacher review!';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Error submitting achievement: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/add_achievement');
});

// 17. Apply Leave (Student Portal)
app.get('/apply_leave', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [stuRows] = await pool.query(
      'SELECT total_leaves, leaves_taken, remaining_leaves, total_od_leaves, od_leaves_taken, remaining_od_leaves FROM teacherdashboard WHERE StudentID = ?',
      [studentId]
    );
    res.render('apply_leave', { student: stuRows[0] || {}, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/apply_leave', requireStudent, upload.single('document'), async (req, res) => {
  const studentId = req.session.StudentID;
  const { leave_type, start_date, end_date, reason } = req.body;
  const documentPath = req.file ? `/uploads/leave_documents/${req.file.filename}` : '';

  // Calculate days
  const start = new Date(start_date);
  const end = new Date(end_date);
  const totalDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;

  try {
    const [stuRows] = await pool.query('SELECT name, ParentPhno, StudentPhno FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    const student = stuRows[0] || { name: 'Student' };

    await pool.query(
      'INSERT INTO leave_requests (student_id, name, leave_type, start_date, end_date, total_days, reason, status, document_path) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [studentId, student.name, leave_type, start_date, end_date, totalDays, reason, 'Pending', documentPath]
    );

    // Send SMS alerts
    const parentPhone = student.ParentPhno;
    const studentPhone = student.StudentPhno;
    const dateFormatted = new Date(start_date).toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: 'numeric' });
    const notificationText = `Sxplorer Leave: Leave application for ${student.name} starting ${dateFormatted} has been submitted successfully.`;

    if (parentPhone) await sendNotificationSms(parentPhone, notificationText);
    if (studentPhone) await sendNotificationSms(studentPhone, notificationText);

    req.session.flash_message = 'Leave application submitted successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Error applying for leave: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/apply_leave');
});

// 18. Leave Requests (Student Portal History)
app.get('/leave_management_student', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [requests] = await pool.query('SELECT * FROM leave_requests WHERE student_id = ? ORDER BY start_date DESC', [studentId]);
    const [stuRows] = await pool.query('SELECT enable_editing FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    const enable_editing = stuRows[0] ? stuRows[0].enable_editing : 0;

    res.render('leave_management_student', { requests, enable_editing, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// Delete leave request
app.get('/delete_leave_request', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const requestId = req.query.id;
  try {
    const [lrRows] = await pool.query('SELECT status FROM leave_requests WHERE id = ? AND student_id = ?', [requestId, studentId]);
    if (lrRows.length > 0 && lrRows[0].status === 'Pending') {
      await pool.query('DELETE FROM leave_requests WHERE id = ?', [requestId]);
      req.session.flash_message = 'Leave request deleted successfully.';
      req.session.flash_message_type = 'success';
    } else {
      req.session.flash_message = 'Cannot delete a leave request that has already been processed.';
      req.session.flash_message_type = 'error';
    }
  } catch (err) {
    req.session.flash_message = 'Failed to delete request.';
    req.session.flash_message_type = 'error';
  }
  res.redirect('/leave_management_student');
});

// Edit leave request
app.get('/edit_leave_request', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const requestId = req.query.id;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [stuRows] = await pool.query('SELECT enable_editing FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    const enable_editing = stuRows[0] ? stuRows[0].enable_editing : 0;
    if (!enable_editing) {
      req.session.flash_message = 'Editing is disabled. Please contact your teacher.';
      req.session.flash_message_type = 'error';
      return res.redirect('/leave_management_student');
    }

    const [lrRows] = await pool.query('SELECT * FROM leave_requests WHERE id = ? AND student_id = ?', [requestId, studentId]);
    if (lrRows.length === 0) return res.redirect('/leave_management_student');

    res.render('edit_leave_request', { request: lrRows[0], message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/edit_leave_request', requireStudent, upload.single('document'), async (req, res) => {
  const studentId = req.session.StudentID;
  const { request_id, leave_type, start_date, end_date, reason } = req.body;

  try {
    const [stuRows] = await pool.query('SELECT enable_editing FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    const enable_editing = stuRows[0] ? stuRows[0].enable_editing : 0;
    if (!enable_editing) {
      req.session.flash_message = 'Editing is disabled. Please contact your teacher.';
      req.session.flash_message_type = 'error';
      return res.redirect('/leave_management_student');
    }

    const start = new Date(start_date);
    const end = new Date(end_date);
    const totalDays = Math.ceil((end - start) / (1000 * 60 * 60 * 24)) + 1;

    let sql, params;
    if (req.file) {
      const documentPath = `/uploads/leave_documents/${req.file.filename}`;
      sql = `UPDATE leave_requests SET leave_type = ?, start_date = ?, end_date = ?, total_days = ?, reason = ?, document_path = ? WHERE id = ? AND student_id = ?`;
      params = [leave_type, start_date, end_date, totalDays, reason, documentPath, request_id, studentId];
    } else {
      sql = `UPDATE leave_requests SET leave_type = ?, start_date = ?, end_date = ?, total_days = ?, reason = ? WHERE id = ? AND student_id = ?`;
      params = [leave_type, start_date, end_date, totalDays, reason, request_id, studentId];
    }

    await pool.query(sql, params);
    req.session.flash_message = 'Leave request updated successfully!';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Error updating request: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect(`/edit_leave_request?id=${request_id}`);
});

// 19. Monthly Attendance Report (Student Portal)
app.get('/monthly_attendance_report', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const month = parseInt(req.query.month) || new Date().getMonth() + 1;
  const year = parseInt(req.query.year) || new Date().getFullYear();

  try {
    const subjects = await getSubjects();
    
    // Fetch all attendance for the student in selected month/year
    const [attRows] = await pool.query(
      'SELECT DAY(attendance_date) as day, subject, status FROM attendance WHERE student_id = ? AND YEAR(attendance_date) = ? AND MONTH(attendance_date) = ?',
      [studentId, year, month]
    );

    const attendanceData = {};
    attRows.forEach(row => {
      if (!attendanceData[row.day]) attendanceData[row.day] = {};
      attendanceData[row.day][row.subject.toLowerCase()] = row.status;
    });

    res.render('monthly_attendance_report', {
      selected_month: month,
      selected_year: year,
      subjects,
      attendanceData
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 20. Child Performance (Parent Portal)
app.get('/child_performance', requireParent, async (req, res) => {
  const parentId = req.session.ParentID;
  try {
    const [childRows] = await pool.query('SELECT * FROM teacherdashboard WHERE ParentID = ?', [parentId]);
    if (childRows.length === 0) return res.status(404).send('Child details not found.');
    const child_info = childRows[0];

    // Attendance stats
    const [attRows] = await pool.query(
      `SELECT status, COUNT(*) as count FROM attendance WHERE student_id = ? GROUP BY status`,
      [child_info.StudentID]
    );
    let presentCount = 0, absentCount = 0, leaveCount = 0;
    attRows.forEach(row => {
      if (row.status === 'Present') presentCount = row.count;
      else if (row.status === 'Absent') absentCount = row.count;
      else if (row.status === 'Leave') leaveCount = row.count;
    });

    const totalDays = presentCount + absentCount + leaveCount;
    const attendancePercentage = totalDays > 0 ? ((presentCount / totalDays) * 100).toFixed(2) : 0;

    res.render('child_performance', {
      child_info,
      present_count: presentCount,
      absent_count: absentCount,
      leave_count: leaveCount,
      attendance_percentage: attendancePercentage
    });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 21. Profile Settings (Teacher)
app.get('/settings', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [rows] = await pool.query('SELECT name, Email, Phno FROM signupteacher WHERE TeacherID = ?', [teacherId]);
    res.render('settings', { teacher: rows[0] || {}, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/settings', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { name, email, phone, password } = req.body;

  try {
    let sql, params;
    if (password && password.trim() !== '') {
      const hashedPassword = bcrypt.hashSync(password, 10);
      sql = 'UPDATE signupteacher SET name = ?, Email = ?, Phno = ?, Password = ? WHERE TeacherID = ?';
      params = [name, email, phone, hashedPassword, teacherId];
    } else {
      sql = 'UPDATE signupteacher SET name = ?, Email = ?, Phno = ? WHERE TeacherID = ?';
      params = [name, email, phone, teacherId];
    }

    await pool.query(sql, params);
    req.session.flash_message = 'Profile settings updated successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update settings: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/settings');
});

// 22. Profile Settings (Student)
app.get('/student_settings', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [rows] = await pool.query('SELECT name, StudentPhno, ParentPhno FROM teacherdashboard WHERE StudentID = ?', [studentId]);
    res.render('student_settings', { student: rows[0] || {}, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/student_settings', requireStudent, async (req, res) => {
  const studentId = req.session.StudentID;
  const { name, student_phno, parent_phno, password } = req.body;

  try {
    let sql, params;
    if (password && password.trim() !== '') {
      const hashedPassword = bcrypt.hashSync(password, 10);
      sql = 'UPDATE teacherdashboard SET name = ?, StudentPhno = ?, ParentPhno = ?, Password = ? WHERE StudentID = ?';
      params = [name, student_phno, parent_phno, hashedPassword, studentId];
    } else {
      sql = 'UPDATE teacherdashboard SET name = ?, StudentPhno = ?, ParentPhno = ? WHERE StudentID = ?';
      params = [name, student_phno, parent_phno, studentId];
    }

    await pool.query(sql, params);
    req.session.flash_message = 'Settings updated successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update settings: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/student_settings');
});

// 23. Profile Settings (Parent)
app.get('/parent_settings', requireParent, async (req, res) => {
  const parentId = req.session.ParentID;
  const message = req.session.flash_message || '';
  const message_type = req.session.flash_message_type || '';
  delete req.session.flash_message;
  delete req.session.flash_message_type;

  try {
    const [rows] = await pool.query('SELECT ParentID, ParentPhno, StudentID, name FROM teacherdashboard WHERE ParentID = ? LIMIT 1', [parentId]);
    res.render('parent_settings', { parent: rows[0] || {}, message, message_type });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

app.post('/parent_settings', requireParent, async (req, res) => {
  const parentId = req.session.ParentID;
  const { parent_phno, password } = req.body;

  try {
    let sql, params;
    if (password && password.trim() !== '') {
      const hashedPassword = bcrypt.hashSync(password, 10);
      sql = 'UPDATE teacherdashboard SET ParentPhno = ?, Password = ? WHERE ParentID = ?';
      params = [parent_phno, hashedPassword, parentId];
    } else {
      sql = 'UPDATE teacherdashboard SET ParentPhno = ? WHERE ParentID = ?';
      params = [parent_phno, parentId];
    }

    await pool.query(sql, params);
    req.session.flash_message = 'Parent settings updated successfully.';
    req.session.flash_message_type = 'success';
  } catch (err) {
    req.session.flash_message = 'Failed to update settings: ' + err.message;
    req.session.flash_message_type = 'error';
  }
  res.redirect('/parent_settings');
});

// 24. Export Attendance Options (Teacher Selection)
app.get('/export_attendance_options', requireTeacher, (req, res) => {
  const month = req.query.month || new Date().getMonth() + 1;
  const year = req.query.year || new Date().getFullYear();
  res.render('export_attendance_options', { month, year });
});

// 25. Export Leave Options (Teacher Selection)
app.get('/export_leave_options', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  try {
    const [students] = await pool.query('SELECT StudentID, name FROM teacherdashboard WHERE TeacherID = ? ORDER BY name ASC', [teacherId]);
    res.render('export_leave_options', { students });
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 26. Custom Export Student Options Form
app.get('/export_options', requireTeacher, (req, res) => {
  const available_fields = {
    StudentID: 'Student ID',
    name: 'Name',
    ParentID: 'Parent ID',
    StudentPhno: 'Student Phone',
    ParentPhno: 'Parent Phone',
    eecMarks: 'EEC Marks',
    eecRemarks: 'EEC Remarks',
    PTISMarks: 'PTIS Marks',
    PTISRemarks: 'PTIS Remarks',
    CHEMMarks: 'CHEM Marks',
    CHEMRemarks: 'CHEM Remarks',
    PPMarks: 'PP Marks',
    PPRemarks: 'PP Remarks'
  };
  res.render('export_options', { available_fields });
});

// 27. Excel Export Handler (for Attendance)
app.get('/export_handler', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { month, year, format } = req.query;

  if (!month || !year || !format) return res.status(400).send('Missing parameters.');

  const monthInt = parseInt(month);
  const yearInt = parseInt(year);

  try {
    const subjects = await getSubjects();

    // Fetch students
    const [studentsRows] = await pool.query('SELECT StudentID, name FROM teacherdashboard WHERE TeacherID = ? ORDER BY name ASC', [teacherId]);
    const studentsMap = {};
    studentsRows.forEach(row => {
      studentsMap[row.StudentID] = row.name;
    });
    const studentIds = Object.keys(studentsMap);

    // Fetch attendance data
    const attendanceData = {};
    if (studentIds.length > 0) {
      const sql_att = `
        SELECT student_id, DAY(attendance_date) as day, subject, status 
        FROM attendance 
        WHERE YEAR(attendance_date) = ? AND MONTH(attendance_date) = ? AND student_id IN (?)
      `;
      const [attRows] = await pool.query(sql_att, [yearInt, monthInt, studentIds]);
      attRows.forEach(row => {
        if (!attendanceData[row.student_id]) attendanceData[row.student_id] = {};
        if (!attendanceData[row.student_id][row.day]) attendanceData[row.student_id][row.day] = {};
        attendanceData[row.student_id][row.day][row.subject.toLowerCase()] = row.status;
      });
    }

    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthName = monthNames[monthInt - 1] || 'Month';
    const daysInMonth = new Date(yearInt, monthInt, 0).getDate();

    if (format === 'xlsx') {
      // Excel generation
      const headerRow1 = ['Student Name'];
      const headerRow2 = [''];
      
      // Column mappings: student name (col A), then day groups (col B onwards)
      let columnIndex = 2;
      for (let day = 1; day <= daysInMonth; day++) {
        headerRow1.push(day);
        for (let s = 1; s < subjects.length; s++) {
          headerRow1.push(''); // spacing for merges
        }
        subjects.forEach(subject => {
          headerRow2.push(subject.toUpperCase());
        });
      }

      const rows = [
        [`Attendance Report for ${monthName}, ${yearInt}`],
        [],
        headerRow1,
        headerRow2
      ];

      studentsRows.forEach(student => {
        const studentId = student.StudentID;
        const studentRow = [student.name];
        for (let day = 1; day <= daysInMonth; day++) {
          subjects.forEach(subject => {
            const status = (attendanceData[studentId] && attendanceData[studentId][day] && attendanceData[studentId][day][subject.toLowerCase()]) || '';
            const char = status ? status.charAt(0).toUpperCase() : '';
            studentRow.push(char);
          });
        }
        rows.push(studentRow);
      });

      const ws = xlsx.utils.aoa_to_sheet(rows);
      
      // Merges
      const merges = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 5 } }, // Title
        { s: { r: 2, c: 0 }, e: { r: 3, c: 0 } }  // Student name title
      ];

      // Merge day numbers
      let colIdx = 1;
      for (let day = 1; day <= daysInMonth; day++) {
        merges.push({
          s: { r: 2, c: colIdx },
          e: { r: 2, c: colIdx + subjects.length - 1 }
        });
        colIdx += subjects.length;
      }
      ws['!merges'] = merges;

      const wb = xlsx.utils.book_new();
      xlsx.utils.book_append_sheet(wb, ws, `${monthName} ${yearInt}`);

      const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="Attendance_Sheet_${monthName}_${yearInt}.xlsx"`);
      return res.send(buffer);

    } else if (format === 'pdf') {
      // PDF Generation via PDFKit
      const doc = new PDFDocument({ layout: 'landscape', size: 'A4', margin: 15 });
      
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="Attendance_Report_${monthName}_${yearInt}.pdf"`);
      doc.pipe(res);

      let day_counter = 1;
      while (day_counter <= daysInMonth) {
        if (day_counter > 1) doc.addPage();

        // Title
        doc.fontSize(16).text('Sxplorer - Monthly Attendance Report', { align: 'center' });
        doc.fontSize(12).text(`${monthName}, ${yearInt}`, { align: 'center' });
        doc.moveDown(1);

        const currentWeekDays = [];
        for (let i = 0; i < 7 && day_counter + i <= daysInMonth; i++) {
          currentWeekDays.push(day_counter + i);
        }

        // Draw Table Header
        const startY = doc.y;
        doc.fontSize(9);

        // Column widths
        const nameWidth = 150;
        const colWidth = 90; // for 7 columns, fits perfectly on A4 landscape (841px wide)
        
        doc.rect(15, startY, nameWidth, 20).stroke();
        doc.text('Student Name', 20, startY + 6);

        currentWeekDays.forEach((day, idx) => {
          const x = 15 + nameWidth + (idx * colWidth);
          const dayName = new Date(yearInt, monthInt - 1, day).toLocaleDateString('en-US', { weekday: 'short' });
          doc.rect(x, startY, colWidth, 20).stroke();
          doc.text(`${dayName} ${day}`, x + 5, startY + 6);
        });

        // Rows
        let currentY = startY + 20;
        studentsRows.forEach(student => {
          const studentId = student.StudentID;
          
          doc.rect(15, currentY, nameWidth, 20).stroke();
          doc.text(student.name.substring(0, 20), 20, currentY + 6);

          currentWeekDays.forEach((day, idx) => {
            const x = 15 + nameWidth + (idx * colWidth);
            doc.rect(x, currentY, colWidth, 20).stroke();
            
            // Draw subject statuses inside cell
            let statusText = '';
            subjects.forEach(subject => {
              const status = (attendanceData[studentId] && attendanceData[studentId][day] && attendanceData[studentId][day][subject.toLowerCase()]) || '';
              const char = status ? status.charAt(0).toUpperCase() : '-';
              statusText += `${subject.charAt(0)}:${char} `;
            });
            doc.fontSize(7).text(statusText.trim(), x + 3, currentY + 6).fontSize(9);
          });
          currentY += 20;
        });

        // Draw legend at the bottom of the page
        doc.fontSize(8).text(`Legend: ${subjects.map(s => s.charAt(0).toUpperCase() + ': ' + s.toUpperCase()).join(', ')} | P: Present, A: Absent, -: Not Marked`, 15, doc.page.height - 30);

        day_counter += 7;
      }
      doc.end();
    } else {
      res.status(400).send('Invalid format.');
    }
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// Excel download for the student database table
app.get('/export_students_excel', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  try {
    const sql = `
      SELECT
        td.StudentID,
        td.name,
        td.StudentPhno,
        td.ParentPhno,
        (
          SUM(CASE WHEN a.status = 'Present' THEN 1 ELSE 0 END) * 100.0 /
          NULLIF(SUM(CASE WHEN a.status IN ('Present', 'Absent') THEN 1 ELSE 0 END), 0)
        ) as AttendancePercentage
      FROM teacherdashboard td
      LEFT JOIN attendance a ON td.StudentID = a.student_id AND a.teacher_id = td.TeacherID
      WHERE td.TeacherID = ?
      GROUP BY td.StudentID, td.name, td.StudentPhno, td.ParentPhno
      ORDER BY td.name ASC
    `;
    const [rows] = await pool.query(sql, [teacherId]);

    const excelRows = [['StudentID', 'Name', 'Student Phone', 'Parent Phone', 'Attendance (%)']];
    rows.forEach(r => {
      excelRows.push([
        r.StudentID,
        r.name,
        r.StudentPhno || 'N/A',
        r.ParentPhno,
        r.AttendancePercentage ? Number(r.AttendancePercentage).toFixed(2) : '0.00'
      ]);
    });

    const ws = xlsx.utils.aoa_to_sheet(excelRows);
    const wb = xlsx.utils.book_new();
    xlsx.utils.book_append_sheet(wb, ws, 'Student Data');

    const buffer = xlsx.write(wb, { type: 'buffer', bookType: 'xlsx' });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="student_data_${new Date().toISOString().split('T')[0]}.xlsx"`);
    res.send(buffer);
  } catch (err) {
    console.error(err);
    res.status(500).send('Error generating file.');
  }
});

// 28. PDF Export Handler (Individual student monthly attendance calendar)
app.post('/generate_individual_attendance_pdf', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { student_id, month, year } = req.body;

  if (!student_id || !month || !year) return res.status(400).send('Missing parameters.');

  const monthInt = parseInt(month);
  const yearInt = parseInt(year);

  try {
    const [nameRows] = await pool.query('SELECT name FROM teacherdashboard WHERE StudentID = ? AND TeacherID = ?', [student_id, teacherId]);
    if (nameRows.length === 0) return res.status(404).send('Student not found.');
    const student_name = nameRows[0].name;

    const subjects = await getSubjects();

    const [attRows] = await pool.query(
      'SELECT DAY(attendance_date) as day, subject, status FROM attendance WHERE student_id = ? AND YEAR(attendance_date) = ? AND MONTH(attendance_date) = ?',
      [student_id, yearInt, monthInt]
    );

    const attendanceData = {};
    attRows.forEach(row => {
      if (!attendanceData[row.day]) attendanceData[row.day] = {};
      attendanceData[row.day][row.subject.toLowerCase()] = row.status;
    });

    const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const monthName = monthNames[monthInt - 1] || 'Month';
    const daysInMonth = new Date(yearInt, monthInt, 0).getDate();

    // Generate PDF using PDFKit
    const doc = new PDFDocument({ size: 'A4', margin: 20 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Attendance_${student_name.replace(/ /g, '_')}_${monthName}.pdf"`);
    doc.pipe(res);

    // Header
    doc.fontSize(18).text('Monthly Attendance Report', { align: 'center' });
    doc.fontSize(14).text(`${student_name} (${student_id})`, { align: 'center' });
    doc.fontSize(12).text(`${monthName}, ${yearInt}`, { align: 'center' });
    doc.moveDown(1.5);

    // Draw Legend
    doc.fontSize(9).text(`Legend: ${subjects.map(s => s.charAt(0).toUpperCase() + ': ' + s.toUpperCase()).join(', ')} | P: Present, A: Absent, -: Not Marked`, { align: 'left' });
    doc.moveDown(1);

    // Calendar view (7 columns for days of week)
    const firstDayOfWeek = new Date(yearInt, monthInt - 1, 1).getDay(); // 0 is Sunday, 1 is Monday, etc.
    const adjustedFirstDay = firstDayOfWeek === 0 ? 7 : firstDayOfWeek; // Make Mon=1, Tue=2... Sun=7

    const cellWidth = 75;
    const cellHeight = 45;
    const startX = 25;
    let currentX = startX + (adjustedFirstDay - 1) * cellWidth;
    let currentY = doc.y;

    // Draw calendar day headers
    const weekDays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    weekDays.forEach((wd, i) => {
      doc.rect(startX + i * cellWidth, currentY, cellWidth, 20).stroke();
      doc.text(wd, startX + i * cellWidth + 20, currentY + 5);
    });
    currentY += 20;

    for (let day = 1; day <= daysInMonth; day++) {
      // Cell border
      doc.rect(currentX, currentY, cellWidth, cellHeight).stroke();
      
      // Day number
      doc.fontSize(10).font('Helvetica-Bold').text(day.toString(), currentX + 5, currentY + 5);
      
      // Subjects listing
      doc.fontSize(7).font('Helvetica');
      let yy = currentY + 16;
      subjects.forEach(subject => {
        const status = (attendanceData[day] && attendanceData[day][subject.toLowerCase()]) || '';
        const char = status ? status.charAt(0).toUpperCase() : '-';
        doc.text(`${subject.substring(0, 4)}: ${char}`, currentX + 5, yy);
        yy += 6;
      });

      // Wrap to next row
      currentX += cellWidth;
      if (currentX >= startX + 7 * cellWidth) {
        currentX = startX;
        currentY += cellHeight;
      }
    }

    doc.end();
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 29. PDF Export Handler (Leave request details)
app.post('/generate_leave_pdf', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { student_id } = req.body;
  const isIndividual = student_id && student_id.trim() !== '';

  try {
    let sql = `
      SELECT lr.id, lr.student_id, lr.name, lr.leave_type, lr.start_date, lr.end_date, lr.total_days, lr.status, lr.reason
      FROM leave_requests lr
      JOIN teacherdashboard td ON lr.student_id = td.StudentID
      WHERE td.TeacherID = ?
    `;
    const params = [teacherId];
    if (isIndividual) {
      sql += ' AND lr.student_id = ?';
      params.push(student_id);
    }
    sql += ' ORDER BY lr.name ASC, lr.start_date DESC';

    const [requests] = await pool.query(sql, params);

    const doc = new PDFDocument({ size: 'A4', margin: 20 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="Leave_History_Report.pdf"`);
    doc.pipe(res);

    const title = isIndividual && requests.length > 0 ? `Leave History for ${requests[0].name}` : 'All Students Leave History';
    const subtitle = isIndividual ? `StudentID: ${student_id}` : 'Sxplorer Leaves Registry';

    doc.fontSize(16).text(title, { align: 'center' });
    doc.fontSize(11).text(subtitle, { align: 'center' });
    doc.moveDown(1.5);

    if (requests.length === 0) {
      doc.fontSize(14).text('No leave history found for the selected criteria.', { align: 'center' });
      doc.end();
      return;
    }

    const tableStartY = doc.y;
    const colWidths = isIndividual ? [100, 150, 60, 160, 80] : [100, 90, 110, 50, 130, 70];
    const headers = isIndividual
      ? ['Leave Type', 'Dates', 'Days', 'Reason', 'Status']
      : ['Student Name', 'Leave Type', 'Dates', 'Days', 'Reason', 'Status'];

    // Draw Table Header
    doc.fontSize(9).font('Helvetica-Bold');
    let currentX = 20;
    headers.forEach((h, idx) => {
      doc.rect(currentX, tableStartY, colWidths[idx], 20).stroke();
      doc.text(h, currentX + 5, tableStartY + 6);
      currentX += colWidths[idx];
    });

    let currentY = tableStartY + 20;
    doc.font('Helvetica').fontSize(8);

    requests.forEach(r => {
      const startStr = new Date(r.start_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const endStr = new Date(r.end_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
      const dateRange = `${startStr} to ${endStr}`;

      const rowValues = isIndividual
        ? [r.leave_type, dateRange, r.total_days.toString(), r.reason || '', r.status]
        : [`${r.name}\n(${r.student_id})`, r.leave_type, dateRange, r.total_days.toString(), r.reason || '', r.status];

      currentX = 20;
      rowValues.forEach((v, idx) => {
        doc.rect(currentX, currentY, colWidths[idx], 30).stroke();
        doc.text(v.substring(0, 50), currentX + 5, currentY + 8);
        currentX += colWidths[idx];
      });
      currentY += 30;

      // Simple page wrapping
      if (currentY > doc.page.height - 40) {
        doc.addPage();
        currentY = 20;
      }
    });

    doc.end();
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// 30. PDF Custom Export Handler (General customize columns student PDF generation)
app.post('/generate_pdf', requireTeacher, async (req, res) => {
  const teacherId = req.session.TeacherID;
  const { fields } = req.body;

  const fields_arr = Array.isArray(fields) ? fields : (fields ? [fields] : []);
  if (fields_arr.length === 0) {
    return res.status(400).send('No fields were selected for export. Please go back and select at least one field.');
  }

  const all_fields = {
    StudentID: 'Student ID',
    name: 'Name',
    ParentID: 'Parent ID',
    StudentPhno: 'Student Phone',
    ParentPhno: 'Parent Phone',
    eecMarks: 'EEC Marks',
    eecRemarks: 'EEC Remarks',
    PTISMarks: 'PTIS Marks',
    PTISRemarks: 'PTIS Remarks',
    CHEMMarks: 'CHEM Marks',
    CHEMRemarks: 'CHEM Remarks',
    PPMarks: 'PP Marks',
    PPRemarks: 'PP Remarks'
  };

  try {
    const [students] = await pool.query('SELECT * FROM teacherdashboard WHERE TeacherID = ? ORDER BY name ASC', [teacherId]);
    if (students.length === 0) return res.status(404).send('No student data found to export.');

    const doc = new PDFDocument({ layout: 'landscape', size: 'A4', margin: 15 });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="student_report_${new Date().toISOString().split('T')[0]}.pdf"`);
    doc.pipe(res);

    doc.fontSize(16).text(`Student Data Report - ${new Date().toISOString().split('T')[0]}`, { align: 'center' });
    doc.fontSize(10).text('Generated by Sxplorer', { align: 'center' });
    doc.moveDown(1.5);

    const tableStartY = doc.y;
    const totalWidth = doc.page.width - 30; // 811px
    const colWidth = totalWidth / fields_arr.length;

    // Header row
    doc.fontSize(8).font('Helvetica-Bold');
    let currentX = 15;
    fields_arr.forEach(f => {
      doc.rect(currentX, tableStartY, colWidth, 20).stroke();
      doc.text(all_fields[f] || f, currentX + 4, tableStartY + 6);
      currentX += colWidth;
    });

    let currentY = tableStartY + 20;
    doc.font('Helvetica').fontSize(7);

    students.forEach(student => {
      currentX = 15;
      fields_arr.forEach(f => {
        const val = student[f] !== null && student[f] !== undefined ? student[f].toString() : '';
        doc.rect(currentX, currentY, colWidth, 20).stroke();
        doc.text(val.substring(0, 30), currentX + 4, currentY + 6);
        currentX += colWidth;
      });
      currentY += 20;

      if (currentY > doc.page.height - 30) {
        doc.addPage();
        currentY = 20;
      }
    });

    doc.end();
  } catch (err) {
    console.error(err);
    res.status(500).send('Server Error');
  }
});

// Start Server
app.listen(PORT, () => {
  console.log(`Sxplorer Node.js Application is listening on port ${PORT}`);
});
