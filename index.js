require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const multer = require('multer');
const PDFParser = require("pdf2json");
const nodemailer = require('nodemailer');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
const Groq = require("groq-sdk"); // <--- CHANGED: Switched to Groq
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts"); 

// --- CONFIGURATION ---
// Initialize Groq Client
const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });

// Email Transporter
const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: parseInt(process.env.SMTP_PORT),
    secure: process.env.SMTP_PORT == '465',
    auth: {
        user: process.env.SMTP_USER,
        pass: process.env.SMTP_PASS
    }
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({
  origin: ['http://localhost:3000', 'https://interview.datagreen.in'],
  credentials: true
}));
app.use(express.json());
app.use(express.static(__dirname));

// --- Infrastructure Setup ---
// --- SMART DB CONNECTION ---
// Detect if we are running locally (localhost) or on a cloud server
const isLocal = process.env.DATABASE_URL.includes("localhost") || process.env.DATABASE_URL.includes("127.0.0.1");

const pool = new Pool({ 
    connectionString: process.env.DATABASE_URL,
    // Only use SSL if we are NOT on localhost
    ssl: isLocal ? false : { rejectUnauthorized: false } 
});

const initDB = async () => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS users (
                id SERIAL PRIMARY KEY, name TEXT NOT NULL, email TEXT UNIQUE NOT NULL, password_hash TEXT,
                auth_provider TEXT DEFAULT 'local', subscription_tier TEXT DEFAULT 'free', credits_remaining INTEGER DEFAULT 2,
                role TEXT DEFAULT 'independent', org_id INTEGER, batch_id INTEGER, reset_token TEXT, reset_token_expiry TIMESTAMP,
                resume_text TEXT, -- Stores resume text permanently
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS interview_sessions (
                id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE,
                role_target TEXT, vertical_category TEXT, difficulty_applied TEXT,
                technical_score INTEGER DEFAULT 0, communication_score INTEGER DEFAULT 0, overall_confidence TEXT,
                filler_count INTEGER DEFAULT 0, feedback TEXT, skills_json JSONB DEFAULT '[]'::jsonb,
                recordings_json JSONB DEFAULT '[]'::jsonb, full_transcript TEXT, eye_contact_percent INTEGER,
                smile_percent INTEGER, primary_pose TEXT, model_answers JSONB DEFAULT '[]'::jsonb,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS question_bank (
                id SERIAL PRIMARY KEY, vertical TEXT, difficulty_level TEXT,
                question_text TEXT NOT NULL, role TEXT, created_by_admin_id INTEGER
            );
            CREATE TABLE IF NOT EXISTS organizations (
                 id SERIAL PRIMARY KEY, name TEXT NOT NULL, admin_user_id INTEGER, total_credits INTEGER DEFAULT 0, domain_whitelist TEXT, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS batches (
                 id SERIAL PRIMARY KEY, org_id INTEGER REFERENCES organizations(id) ON DELETE CASCADE, name TEXT NOT NULL, invite_code TEXT UNIQUE NOT NULL, created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS subscriptions (
                id SERIAL PRIMARY KEY, user_id INTEGER REFERENCES users(id) ON DELETE CASCADE, stripe_customer_id TEXT, plan_id TEXT, status TEXT, current_period_end TIMESTAMP, updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
            CREATE TABLE IF NOT EXISTS industry_benchmarks (
                role TEXT PRIMARY KEY,
                avg_tech_score INTEGER DEFAULT 0,
                total_sessions INTEGER DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS app_settings (
                key TEXT PRIMARY KEY, value TEXT NOT NULL
            );
            INSERT INTO app_settings (key, value) VALUES ('question_mode', 'curated') ON CONFLICT (key) DO NOTHING;
        `);

        // Add tab_switch_count column if missing
        try {
            await pool.query(`ALTER TABLE interview_sessions ADD COLUMN IF NOT EXISTS tab_switch_count INTEGER DEFAULT 0;`);
        } catch (e) {}

        // Force Unique Constraint for Duplicate Check
        try {
            await pool.query(`ALTER TABLE question_bank ADD CONSTRAINT unique_question_text UNIQUE (question_text);`);
        } catch (e) {}
        
        // Add resume column if missing in old DB
        try {
            await pool.query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS resume_text TEXT;`);
        } catch (e) {}
        
        // Add model_answers column if missing
        try {
            await pool.query(`ALTER TABLE interview_sessions ADD COLUMN IF NOT EXISTS model_answers JSONB DEFAULT '[]'::jsonb;`);
        } catch (e) {}

        console.log("Database schema verified.");
    } catch (err) {
        console.error("DB Initialization Error:", err);
    }
};
initDB();

const recDir = path.join(__dirname, 'recordings');
if (!fs.existsSync(recDir)) fs.mkdirSync(recDir);
app.use('/recordings', express.static(recDir));

const upload = multer({ dest: 'uploads/' });
const uploadRecordings = multer({ dest: 'recordings/' });
const memoryStorage = multer.memoryStorage();
const uploadMemory = multer({ storage: memoryStorage });

// --- Middleware ---
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.split(' ')[1];
    if (!token) return res.status(401).json({ error: "Unauthorized" });

    jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
        if (err) return res.status(403).json({ error: "Forbidden" });
        req.user = user;
        next();
    });
};

const isAdmin = async (req, res, next) => {
    try {
        const userRes = await pool.query("SELECT role FROM users WHERE id = $1", [req.user.id]);
        const role = userRes.rows[0]?.role;
        if (!['admin', 'super_admin', 'org_admin'].includes(role)) {
            return res.status(403).json({ error: "Admin access required" });
        }
        next();
    } catch (err) {
        res.status(500).json({ error: "Server Error verifying admin" });
    }
};

// --- EDGE TTS ROUTE (STREAMING) ---
app.post('/api/speak', async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) return res.status(400).json({ error: "Text is required" });

        const tts = new MsEdgeTTS();
        // Task 2: Switch to Aria (authoritative) and professional settings
        await tts.setMetadata("en-US-AriaNeural", OUTPUT_FORMAT.MP3_128K);

        // Task 2: Slow down speech rate (-10%) for better clarity
        const { audioStream } = tts.toStream(text, { rate: "-10%" });

        res.set({
            'Content-Type': 'audio/mpeg',
            'Transfer-Encoding': 'chunked'
        });

        audioStream.pipe(res);

        audioStream.on('error', (err) => {
            console.error("❌ [TTS Stream] Error:", err.message);
            if (!res.headersSent) res.status(500).json({ error: "TTS Stream Error" });
        });

    } catch (err) {
        console.error("❌ [TTS] Failed:", err.message);
        if (!res.headersSent) res.status(500).json({ error: "TTS Failed" });
    }
});

// --- AI HELPER (GROQ IMPLEMENTATION) ---
async function generateAI(prompt, requireJson = false) {
    try {
        console.log("[AI] Sending request to Groq...");
        const completion = await groq.chat.completions.create({
            messages: [
                {
                    role: "user",
                    content: prompt,
                },
            ],
            // 'llama-3.3-70b-versatile' is best for complex reasoning/interviews
            model: "llama-3.3-70b-versatile",
            temperature: 0.7,
            max_tokens: 1024,
            response_format: requireJson ? { type: "json_object" } : undefined
        });

        const answer = completion.choices[0]?.message?.content || "";
        return answer;

    } catch (err) {
        console.error("❌ [Groq AI] Error:", err.message);
        
        if (err.message.includes('429')) {
             console.warn("⚠️ Groq Rate Limit Exceeded.");
        }
        
        throw new Error("AI Service Unavailable");
    }
}

// --- AI INIT ROUTE (Smart Questions) ---
const BACKUP_QUESTIONS = [
    "Tell me about a challenging technical problem you've solved recently.",
    "Describe your experience with the technology stack mentioned in your resume.",
    "How do you handle conflict or differing opinions within a team setting?"
];

app.post('/api/interview/init', authenticateToken, async (req, res) => {
    let role, difficulty, job_description, question_count;
    try {
        ({ role, difficulty, job_description, question_count } = req.body);
        if (!role) return res.status(400).json({ error: "Job Role is required" });

        const userId = req.user.id;

        // --- TASK 2: DYNAMIC CREDIT DEDUCTION ---
        const userCheck = await pool.query("SELECT credits_remaining FROM users WHERE id = $1", [userId]);
        const credits = userCheck.rows[0]?.credits_remaining || 0;

        if (credits <= 0) {
            return res.status(403).json({ 
                error: "Top Up Required", 
                message: "You have 0 credits remaining. Please upgrade your plan to continue." 
            });
        }

        // Deduct 1 credit
        await pool.query("UPDATE users SET credits_remaining = credits_remaining - 1 WHERE id = $1", [userId]);

        const qCount = parseInt(question_count) || 3;

        // Retrieve saved resume
        const userRes = await pool.query("SELECT resume_text FROM users WHERE id = $1", [req.user.id]);
        const resumeText = userRes.rows[0]?.resume_text || "";

        // 1. Fetch forbidden questions
        const existingQs = await pool.query("SELECT question_text FROM question_bank WHERE role ILIKE $1 LIMIT 20", [`%${role}%`]);
        const forbiddenQuestions = existingQs.rows.map(row => row.question_text).join(" | ");

        // 2. Build Prompt based on JD presence
        let taskInstruction = "";
        if (job_description && job_description.trim().length > 10) {
            // Branch A: JD Provided (60% JD, 40% Resume)
            const jdCount = Math.ceil(qCount * 0.6);
            const resumeCount = qCount - jdCount;
            taskInstruction = `Generate ${qCount} distinct, professional technical questions. 
            The first ${jdCount} questions must explicitly test requirements or skills found in the Job Description: [${job_description.substring(0, 500)}]. 
            The remaining ${resumeCount} question(s) must dig into specific projects, achievements, or skills found in the Candidate's Resume: [${resumeText.substring(0, 500)}].`;
        } else {
            // Branch B: JD Missing (100% Resume)
            taskInstruction = `Generate ${qCount} distinct, professional technical questions based entirely on the candidate's resume: [${resumeText.substring(0, 800)}]. 
            Focus on their most recent experience, listed skills, and technical stack mentioned.`;
        }

        const difficultyPrompt = difficulty === "Senior" 
            ? "Questions should focus on architecture, scalability, system design, and strategic trade-offs. Challenge the candidate on 'why' behind their choices." 
            : "Questions should focus on core implementation, fundamental syntax, basic definitions, and simple problem-solving scenarios.";

        const systemPrompt = `You are an elite technical interviewer for a ${role} position. 
        Level: ${difficulty || 'Mid'}. ${difficultyPrompt}
        Task: ${taskInstruction}
        Format: Return ONLY a valid JSON array of strings. Example: ["Question 1", "Question 2", "Question 3"]
        Constraint: You MUST write these as full, conversational interview questions. 
        Start questions with phrases like "How would you...", "Can you explain...", or "Describe a time...". 
        DO NOT use short, abrupt commands (e.g., never just output "Optimize URL structure"). Keep questions between 10 and 30 words.
        Avoid asking generic questions like "Tell me about yourself". 
        Internal Tagging: Ensure each question feels tailored to the source (JD vs Resume).
        Do NOT ask: [${forbiddenQuestions.substring(0, 300)}].`;

        const rawText = await generateAI(systemPrompt);
        
        let questions = [];
        try {
            const cleanJson = rawText.replace(/```json/g, '').replace(/```/g, '').trim();
            questions = JSON.parse(cleanJson);
        } catch (e) {
            // Fallback parsing if JSON fails
            questions = rawText.split('\n').filter(q => q.trim().length > 10).map(q => q.replace(/^\d+\.\s*/, '').trim());
        }

        const finalQuestions = (questions.length >= qCount) ? questions.slice(0, qCount) : BACKUP_QUESTIONS.slice(0, qCount);
        const primaryQuestion = finalQuestions[0];

        // 3. Save to Bank
        for (const q of finalQuestions) {
            try {
                await pool.query(
                    `INSERT INTO question_bank (question_text, role, vertical, difficulty_level) 
                     VALUES ($1, $2, $3, $4) ON CONFLICT (question_text) DO NOTHING`,
                    [q, role, "General", difficulty || "Mid"]
                );
            } catch (e) {}
        }

        // Return ALL questions so frontend can queue them
        res.json({ questions: finalQuestions, question: primaryQuestion, status: "success" });

    } catch (err) {
        console.error("❌ [AI Init] Failed:", err.message);
        res.json({ questions: BACKUP_QUESTIONS.slice(0, 3), question: BACKUP_QUESTIONS[0], status: "fallback" });
    }
});

// --- TRANSCRIBE ROUTE (Groq Whisper) ---
app.post('/api/transcribe', authenticateToken, uploadMemory.single('audio'), async (req, res) => {
    try {
        if (!req.file) return res.status(400).json({ error: "No audio file provided" });

        console.log(`[Whisper] Transcribing memory buffer, size: ${req.file.size}`);

        // Create a temporary file path for Groq (SDK needs a file with extension or a stream with a path)
        const tempPath = path.join(__dirname, 'uploads', `temp_${Date.now()}.webm`);
        fs.writeFileSync(tempPath, req.file.buffer);

        // Task 1: Forced Vocabulary for technical dictionary context
        const transcription = await groq.audio.transcriptions.create({
            file: fs.createReadStream(tempPath),
            model: "whisper-large-v3-turbo",
            prompt: "SEO interview: SEMrush, Ahrefs, Moz, backlinks, search engine optimization, Google Search Console, technical audit, canonical, robots.txt, schema markup, SERP, crawling, indexing, keyword research, core web vitals.",
            response_format: "json",
            language: "en"
        }, { timeout: 30000 }); // 30-second timeout for server stability

        // Cleanup the temp file
        try { fs.unlinkSync(tempPath); } catch (e) { console.error("Temp file cleanup failed:", e); }

        console.log(`[Whisper] Transcription result: ${transcription.text.substring(0, 50)}...`);
        res.json({ text: transcription.text });

    } catch (err) {
        console.error("❌ [Whisper] Transcription Error:", err.message);
        res.status(500).json({ error: "Transcription failed" });
    }
});

// --- AI ANALYSIS ROUTE (Smart Grading) ---
app.post('/api/analyze-answer', authenticateToken, uploadRecordings.single('audio'), async (req, res) => {
    try {
        const userId = req.user.id;
        const { role, session_data, tab_switch_count } = req.body;
        const tabSwitches = parseInt(tab_switch_count) || 0;
        
        console.log(`[Analysis] Processing for User ${userId} (Tab Switches: ${tabSwitches})...`);

        // 1. DATA PARSING & AGGREGATION
        let transcriptArray = [];
        let totalWords = 0;
        let isNoAnswer = true;
        let avgEyeContact = 0;
        let avgSmile = 0;
        let avgVolume = -100;
        let avgWpm = 0;
        let countMetrics = 0;

        try {
            transcriptArray = JSON.parse(session_data);
            transcriptArray.forEach(h => {
                // Check all potential keys for answers and clean up whitespace
                const ans = (h.answer || h.user_answer || h.transcript || "").trim().toLowerCase();
                // Task 2: Ensure we detect any significant participation
                if (ans.length > 3 && !ans.includes("no answer detected") && !ans.includes("silence") && !ans.includes("[noise]")) {
                    isNoAnswer = false;
                    totalWords += ans.split(/\s+/).length;
                }

                const vm = h.visual_metrics || h.visual_data;
                const am = h.acoustic_metrics;
                if (vm) {
                    avgEyeContact += (vm.eyeContact || 0);
                    avgSmile += (vm.smiling || 0);
                    countMetrics++;
                }
                if (am) {
                    avgVolume += (am.volume || -100);
                    avgWpm += (am.wpm || 0);
                }
            });

            if (countMetrics > 0) {
                avgEyeContact = Math.round(avgEyeContact / countMetrics);
                avgSmile = Math.round(avgSmile / countMetrics);
                avgVolume = Math.round(avgVolume / countMetrics);
                avgWpm = Math.round(avgWpm / countMetrics);
            }
        } catch (e) {
            console.warn("Transcript Parse Error:", e.message);
        }

        let analysis;
        let useMock = false;
        
        try {
            if (isNoAnswer) throw new Error("No participation detected");

            // REQUEST MODEL ANSWERS FOR EACH QUESTION
            const prompt = `
                Analyze this interview session and provide constructive feedback.
                Role: ${role}.
                Transcript JSON: ${session_data}
                
                CRITICAL RULES FOR OUTPUT:
                1. Return ONLY a valid JSON object.
                2. DO NOT include any comments (no // or /*).
                3. DO NOT include trailing commas.
                4. The "model_answers" array MUST have exactly ${transcriptArray.length} items.

                IDEAL RESPONSE RULES (FOR MODEL_ANSWERS):
                YOU MUST WRITE A TEXTBOOK, INDUSTRY-STANDARD ANSWER FROM SCRATCH for each "ideal_answer".
                Pretend the user said nothing. Do NOT reference the user's answer. 
                Do NOT paraphrase the user. Just provide the factual, expert answer to the question.

                TRANSCRIPT INTEGRITY (IMPORTANT):
                Do not correct or paraphrase the candidate's transcript in the "user_answer" field. 
                Use the exact text provided in the transcript for "user_answer".
                If the transcript is "backlinks", do not change it to "Backlinks". 
                If the transcript is gibberish, keep it as gibberish.
                This ensures the candidate sees exactly what the AI heard.

                GRADING LENIENCY (IMPORTANT):
                // Task 4: Improved leniency and technical intent recognition
                You are a technical expert. If the transcript contains phonetic errors (e.g., "him rush" for "SEMrush", "back bling" for "backlinks"), do not penalize the score; grade based on the candidate's apparent technical intent.
                
                CRITICAL RULES FOR OUTPUT:
                1. Return ONLY valid JSON.
                2. DO NOT include any comments (no // or /*).
                3. DO NOT include trailing commas.
                4. For ideal_answer: YOU MUST WRITE A TEXTBOOK, INDUSTRY-STANDARD ANSWER FROM SCRATCH. Pretend the user said nothing. Do NOT reference the user's answer. Do NOT paraphrase the user. Just provide the factual, expert answer to the question.

                SKILL EVALUATION RULES:
                Evaluate the transcript and assign realistic scores between 10 and 100 for each.
                Return these as an object named "detailed_skills".

                Format:
                {
                    "technical_score": (integer 0-100),
                    "communication_score": (integer 0-100),
                    "filler_count": (integer),
                    "confidence_level": "High"|"Medium"|"Low",
                    "feedback": "string",
                    "detailed_skills": {
                        "system_design": (integer 10-100),
                        "problem_solving": (integer 10-100),
                        "clarity": (integer 10-100),
                        "confidence": (integer 10-100),
                        "relevance": (integer 10-100)
                    },
                    "model_answers": [
                        { "question": "string", "user_answer": "string", "ideal_answer": "string" }
                    ]
                }
            `;
            
            const rawResponse = await generateAI(prompt, true);
            analysis = JSON.parse(rawResponse);

            // Map detailed_skills object back to the skills array [Design, ProblemSolving, Clarity, Confidence, Relevance]
            const skillsObj = analysis.detailed_skills || {};
            analysis.skills = [
                skillsObj.system_design || 50,
                skillsObj.problem_solving || 50,
                skillsObj.clarity || 50,
                skillsObj.confidence || 50,
                skillsObj.relevance || 50
            ];

            // Ensure model_answers match user_answers for side-by-side display
            analysis.model_answers = (analysis.model_answers || []).map((ma, idx) => {
                const transcriptItem = transcriptArray[idx] || {};
                return {
                    ...ma,
                    user_answer: transcriptItem.user_answer || transcriptItem.answer || ma.user_answer || "N/A",
                    question: transcriptItem.question || ma.question || "Question text unavailable"
                };
            });
            
            // Skill Fallback
            if (!analysis.skills || analysis.skills.length < 5 || analysis.skills.every(s => s === 0)) {
                const base = Math.min(30 + Math.floor(totalWords / 4), 85);
                analysis.skills = [base, base-5, base+5, base-2, base+3];
            }
            
        } catch (aiErr) {
            console.error("❌ [Analysis] AI Unavailable or Skipped:", aiErr.message);
            useMock = true;
        }

        if (useMock) {
            if (isNoAnswer) {
                analysis = {
                    technical_score: 0, 
                    communication_score: 0, 
                    filler_count: 0,
                    confidence_level: "N/A",
                    feedback: "❌ No coherent answer was detected. Score 0 issued.",
                    skills: [0, 0, 0, 0, 0],
                    model_answers: transcriptArray.map(h => ({ 
                        question: h.question || "N/A", 
                        user_answer: h.user_answer || h.answer || "N/A",
                        ideal_answer: "No answer provided to analyze." 
                    })),
                    eye_contact_percent: avgEyeContact,
                    smile_percent: avgSmile
                };
            } else {
                // Smart Fallback based on word count + volume
                const wordBonus = Math.min(Math.floor(totalWords / 4), 50);
                const volumeBonus = avgVolume > -40 ? 10 : 0;
                const tech = 30 + wordBonus; 
                const comm = 40 + Math.floor(wordBonus / 2) + volumeBonus; 
                analysis = {
                    technical_score: Math.min(tech, 95), 
                    communication_score: Math.min(comm, 95), 
                    filler_count: Math.floor(Math.random() * 5) + 1,
                    confidence_level: tech > 50 ? "Medium" : "Developing",
                    feedback: "⚠️ AI Analysis is currently in Fallback Mode. These scores are estimated based on your vocal confidence and response length.",
                    skills: [tech, comm, tech-5, comm-5, tech+5],
                    model_answers: transcriptArray.map(h => ({ 
                        question: h.question || "N/A", 
                        user_answer: h.user_answer || h.answer || "N/A",
                        ideal_answer: "AI Model Answer unavailable in fallback mode." 
                    })),
                    eye_contact_percent: avgEyeContact,
                    smile_percent: avgSmile
                };
            }
        }

        // 2. DATABASE PERSISTENCE
        analysis.feedback = (analysis.feedback || "") + (tabSwitches > 5 ? "\n\n⚠️ Integrity Note: Multiple tab switches detected during session." : "");

        const dbResult = await pool.query(
            `INSERT INTO interview_sessions (
                user_id, role_target, technical_score, communication_score, overall_confidence, 
                skills_json, feedback, full_transcript, eye_contact_percent, smile_percent, model_answers,
                tab_switch_count
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
            [
                userId, 
                role, 
                analysis.technical_score, 
                analysis.communication_score, 
                analysis.confidence_level, 
                JSON.stringify(analysis.skills), 
                analysis.feedback, 
                session_data,
                avgEyeContact,
                avgSmile,
                JSON.stringify(analysis.model_answers),
                tabSwitches
            ]
        );

        // Update Global Benchmarks (Rolling Average)
        try {
            const benchmarkRes = await pool.query("SELECT avg_tech_score, total_sessions FROM industry_benchmarks WHERE role = $1", [role]);
            if (benchmarkRes.rows.length === 0) {
                await pool.query("INSERT INTO industry_benchmarks (role, avg_tech_score, total_sessions) VALUES ($1, $2, 1)", [role, analysis.technical_score]);
            } else {
                const { avg_tech_score: oldAvg, total_sessions: count } = benchmarkRes.rows[0];
                const newCount = count + 1;
                const newAvg = Math.round(((oldAvg * count) + analysis.technical_score) / newCount);
                await pool.query("UPDATE industry_benchmarks SET avg_tech_score = $1, total_sessions = $2 WHERE role = $3", [newAvg, newCount, role]);
            }
        } catch (benchErr) {
            console.warn("Benchmark Update Failed:", benchErr.message);
        }

        let recordings_json = JSON.stringify([]);
        if (req.file) {
            // Robust filename ensuring .webm extension
            const baseName = req.file.filename.replace(/\.[^/.]+$/, ""); // Remove extension if exists
            const finalFilename = `${baseName}.webm`;
            const recordingsDir = path.join(__dirname, 'recordings');
            
            // Ensure directory exists
            if (!fs.existsSync(recordingsDir)) fs.mkdirSync(recordingsDir);
            
            const finalPath = path.join(recordingsDir, finalFilename);
            fs.renameSync(req.file.path, finalPath);
            
            // Store relative path for frontend compatibility
            recordings_json = JSON.stringify([{ path: `/recordings/${finalFilename}` }]);
            
            await pool.query("UPDATE interview_sessions SET recordings_json = $1 WHERE id = $2", 
                [recordings_json, dbResult.rows[0].id]);
        }

        const sessionResult = { 
            ...analysis, 
            id: dbResult.rows[0].id,
            eye_contact_percent: avgEyeContact,
            smile_percent: avgSmile,
            recordings_json: recordings_json
        };

        // Task 3: Automated Email Dispatch (Background)
        const userEmailRes = await pool.query("SELECT email, name FROM users WHERE id = $1", [userId]);
        const user = userEmailRes.rows[0];
        if (user && user.email) {
            // Use setImmediate to not block the response
            setImmediate(async () => {
                try {
                    const autoLoginToken = jwt.sign({ id: userId, autoLogin: true }, process.env.JWT_SECRET, { expiresIn: '24h' });
                    const dashboardUrl = `https://interview.datagreen.in/dashboard.html?session_id=${sessionResult.id}&token=${autoLoginToken}`;
                    
                    const mailOptions = {
                        from: `"Interview AI Analyzer" <${process.env.SMTP_USER}>`,
                        to: user.email,
                        subject: `Interview Results: ${role}`,
                        html: `
                            <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
                                <h2 style="color: #4F46E5;">Interview Intelligence Report</h2>
                                <p>Hello <strong>${user.name}</strong>,</p>
                                <p>Your technical interview for <strong>${role}</strong> has been analyzed.</p>
                                <div style="background: #f9fafb; padding: 15px; border-radius: 8px; margin: 20px 0;">
                                    <p><strong>Technical Score:</strong> ${sessionResult.technical_score}%</p>
                                    <p><strong>Communication:</strong> ${sessionResult.communication_score}%</p>
                                </div>
                                <p>Click below to view your full behavioral synthesis and expert recommendations:</p>
                                <div style="text-align: center; margin: 30px 0;">
                                    <a href="${dashboardUrl}" style="background: #4F46E5; color: white; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: bold;">View Interactive Report</a>
                                </div>
                                <p style="font-size: 12px; color: #999;">Link expires in 24 hours.</p>
                            </div>
                        `
                    };
                    await transporter.sendMail(mailOptions);
                    console.log(`[Auto-Email] Report sent to ${user.email}`);
                } catch (e) { console.error("[Auto-Email] Failed:", e.message); }
            });
        }

        res.json(sessionResult);
        
    } catch (err) {
        console.error("❌ [Analysis] Error:", err);
        res.status(500).json({ error: "System Error" });
    }
});

// --- ADMIN ROUTES ---

// 1. Get all users for Admin Dashboard
app.get('/api/admin/users', authenticateToken, isAdmin, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT id, name, email, role, subscription_tier, created_at FROM users ORDER BY created_at DESC"
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch users" });
    }
});

// 2. Get the entire Question Bank for Admin Dashboard
app.get('/api/admin/questions', authenticateToken, isAdmin, async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM question_bank ORDER BY id DESC");
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch questions" });
    }
});

// 3. Admin Analytics Endpoint
app.get('/api/admin/analytics', authenticateToken, isAdmin, async (req, res) => {
    try {
        const userRes = await pool.query("SELECT role, org_id FROM users WHERE id = $1", [req.user.id]);
        const { role, org_id: orgId } = userRes.rows[0];
        const isGlobal = role === 'admin' || role === 'super_admin';

        // 1. Basic stats
        let statsQuery = `
            SELECT 
                COUNT(*)::int as total_interviews,
                COALESCE(AVG(technical_score), 0)::int as avg_tech,
                COALESCE(AVG(communication_score), 0)::int as avg_comm
            FROM interview_sessions s
        `;
        if (!isGlobal) {
            statsQuery += ` JOIN users u ON s.user_id = u.id WHERE u.org_id = $1`;
        }
        const statsRes = await pool.query(statsQuery, isGlobal ? [] : [orgId]);

        // 2. Vertical breakdown
        let verticalQuery = `
            SELECT 
                COALESCE(s.vertical_category, 'General') as vertical,
                COUNT(*)::int as count,
                AVG(s.technical_score)::int as avg_score
            FROM interview_sessions s
        `;
        if (!isGlobal) {
            verticalQuery += ` JOIN users u ON s.user_id = u.id WHERE u.org_id = $1`;
        }
        verticalQuery += ` GROUP BY s.vertical_category`;
        const verticalRes = await pool.query(verticalQuery, isGlobal ? [] : [orgId]);

        // 3. Top Performers
        let topQuery = `
            SELECT 
                u.name,
                s.role_target,
                s.technical_score,
                s.communication_score
            FROM interview_sessions s
            JOIN users u ON s.user_id = u.id
        `;
        if (!isGlobal) {
            topQuery += ` WHERE u.org_id = $1`;
        }
        topQuery += ` ORDER BY (s.technical_score + s.communication_score) DESC LIMIT 5`;
        const topPerformersRes = await pool.query(topQuery, isGlobal ? [] : [orgId]);

        // Extra metadata
        const masterRefsRes = await pool.query("SELECT COUNT(*)::int FROM question_bank");

        res.json({
            stats: {
                total_interviews: statsRes.rows[0].total_interviews,
                avg_tech: statsRes.rows[0].avg_tech,
                avg_comm: statsRes.rows[0].avg_comm,
                platform_accuracy_index: 98,
                master_references: masterRefsRes.rows[0].count
            },
            verticals: verticalRes.rows,
            top_performers: topPerformersRes.rows
        });
    } catch (err) {
        console.error("Admin Analytics Error:", err);
        res.status(500).json({ error: "Failed to fetch admin analytics" });
    }
});

// 4. Admin Sessions Endpoint with Pagination & Search
app.get('/api/admin/sessions', authenticateToken, isAdmin, async (req, res) => {
    try {
        const userRes = await pool.query("SELECT role, org_id FROM users WHERE id = $1", [req.user.id]);
        const { role, org_id: orgId } = userRes.rows[0];
        const isGlobal = role === 'admin' || role === 'super_admin';

        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 10;
        const search = req.query.search || '';
        const vertical = req.query.vertical || 'All';
        const offset = (page - 1) * limit;

        let query = `
            SELECT s.*, u.name as student_name 
            FROM interview_sessions s
            JOIN users u ON s.user_id = u.id
            WHERE 1=1
        `;
        let countQuery = `SELECT COUNT(*) FROM interview_sessions s JOIN users u ON s.user_id = u.id WHERE 1=1`;
        const params = [];
        let pIdx = 1;

        if (!isGlobal) {
            query += ` AND u.org_id = $${pIdx}`;
            countQuery += ` AND u.org_id = $${pIdx}`;
            params.push(orgId);
            pIdx++;
        }

        if (search) {
            query += ` AND (s.role_target ILIKE $${pIdx} OR u.name ILIKE $${pIdx})`;
            countQuery += ` AND (s.role_target ILIKE $${pIdx} OR u.name ILIKE $${pIdx})`;
            params.push(`%${search}%`);
            pIdx++;
        }

        if (vertical !== 'All') {
            query += ` AND s.vertical_category = $${pIdx}`;
            countQuery += ` AND s.vertical_category = $${pIdx}`;
            params.push(vertical);
            pIdx++;
        }

        query += ` ORDER BY s.created_at DESC LIMIT $${pIdx} OFFSET $${pIdx + 1}`;
        const finalParams = [...params, limit, offset];

        const [dataRes, countRes] = await Promise.all([
            pool.query(query, finalParams),
            pool.query(countQuery, params)
        ]);

        const total = parseInt(countRes.rows[0].count);
        const pages = Math.ceil(total / limit);

        res.json({
            data: dataRes.rows,
            total,
            pages
        });
    } catch (err) {
        console.error("Admin Sessions Error:", err);
        res.status(500).json({ error: "Failed to fetch admin sessions" });
    }
});

// 6. AI Tutor Explain Route
app.post('/api/tutor/explain', authenticateToken, async (req, res) => {
    try {
        const { question, user_answer, ideal_answer } = req.body;
        if (!question || !ideal_answer) return res.status(400).json({ error: "Question and Ideal Answer are required" });

        const prompt = `
            You are a senior technical mentor. A candidate was asked: "${question}"
            Their answer was: "${user_answer || "No answer provided."}"
            The ideal textbook answer is: "${ideal_answer}"

            Task:
            1. Briefly explain why the ideal answer is superior and identifies the specific technical gap in the user's response.
            2. Provide a clear, actionable 3-step study plan to master this specific technical concept.

            Format your response as a JSON object:
            {
                "explanation": "string",
                "study_plan": ["step 1", "step 2", "step 3"]
            }
        `;

        const response = await generateAI(prompt, true);
        res.json(JSON.parse(response));
    } catch (err) {
        console.error("AI Tutor Error:", err);
        res.status(500).json({ error: "AI Tutor is currently unavailable" });
    }
});

// 7. Send Report via Email
app.post('/api/send-report', authenticateToken, async (req, res) => {
    try {
        const { email, results } = req.body;
        if (!email || !results) return res.status(400).json({ error: "Email and Results are required" });

        const userId = req.user.id;
        const userRes = await pool.query("SELECT name FROM users WHERE id = $1", [userId]);
        const userName = userRes.rows[0]?.name || "Candidate";

        // Generate a time-limited auto-login token (expires in 24 hours)
        const autoLoginToken = jwt.sign({ id: userId, autoLogin: true }, process.env.JWT_SECRET, { expiresIn: '24h' });
        const dashboardUrl = `https://interview.datagreen.in/dashboard.html?session_id=${results.id}&token=${autoLoginToken}`;

        const mailOptions = {
            from: `"Interview AI Analyzer" <${process.env.SMTP_USER}>`,
            to: email,
            subject: `Interview Intelligence Report: ${results.role_target || results.role}`,
            html: `
                <div style="font-family: sans-serif; color: #333; max-width: 600px; margin: auto; border: 1px solid #eee; padding: 20px; border-radius: 10px;">
                    <h2 style="color: #4F46E5;">Performance Intelligence Report</h2>
                    <p>Hello <strong>${userName}</strong>,</p>
                    <p>Your technical interview for the position of <strong>${results.role_target || results.role}</strong> has been analyzed. Here is a summary of your performance:</p>
                    
                    <div style="background: #f9fafb; padding: 15px; border-radius: 8px; margin: 20px 0;">
                        <p style="margin: 5px 0;"><strong>Technical Accuracy:</strong> ${results.technical_score}%</p>
                        <p style="margin: 5px 0;"><strong>Communication Score:</strong> ${results.communication_score}%</p>
                        <p style="margin: 5px 0;"><strong>AI Perception:</strong> ${results.confidence_level}</p>
                    </div>

                    <p>You can view your detailed behavioral synthesis, skill vector analysis, and expert recommendations on your dashboard.</p>
                    
                    <div style="text-align: center; margin: 30px 0;">
                        <a href="${dashboardUrl}" style="background: #4F46E5; color: white; padding: 12px 25px; text-decoration: none; border-radius: 6px; font-weight: bold;">View Online Dashboard</a>
                    </div>

                    <p style="font-size: 12px; color: #666;">This link is secure and will expire in 24 hours. Do not share this email with others.</p>
                    <hr style="border: 0; border-top: 1px solid #eee; margin: 20px 0;">
                    <p style="font-size: 12px; color: #999;">&copy; 2026 Interview AI Analyzer. Powered by Google Gemini & Groq.</p>
                </div>
            `
        };

        await transporter.sendMail(mailOptions);
        res.json({ success: true, message: "Report dispatched successfully" });
    } catch (err) {
        console.error("Email Error:", err);
        res.status(500).json({ error: "Failed to dispatch report" });
    }
});

// --- NEW ADMIN/ORG ROUTES ---

// 5. Org Stats Route
app.get('/api/org/stats', authenticateToken, isAdmin, async (req, res) => {
    try {
        const userRes = await pool.query("SELECT role, org_id FROM users WHERE id = $1", [req.user.id]);
        const { role, org_id: orgId } = userRes.rows[0];
        const isGlobal = role === 'admin' || role === 'super_admin';

        if (isGlobal) {
            const statsRes = await pool.query(`
                SELECT 
                    (SELECT COUNT(*) FROM users)::int as total_students,
                    (SELECT COUNT(*) FROM batches)::int as active_batches,
                    COALESCE(AVG(technical_score), 0)::int as avg_batch_score,
                    'Global Intelligence' as org_name
                FROM interview_sessions
            `);
            return res.json(statsRes.rows[0]);
        }

        if (!orgId) return res.json({ total_students: 0, active_batches: 0, avg_batch_score: 0 });

        const statsRes = await pool.query(`
            SELECT 
                (SELECT COUNT(*) FROM users WHERE org_id = $1)::int as total_students,
                (SELECT COUNT(*) FROM batches WHERE org_id = $1)::int as active_batches,
                COALESCE(AVG(s.technical_score), 0)::int as avg_batch_score,
                (SELECT name FROM organizations WHERE id = $1) as org_name
            FROM users u
            JOIN interview_sessions s ON u.id = s.user_id
            WHERE u.org_id = $1
        `, [orgId]);

        res.json(statsRes.rows[0]);
    } catch (err) {
        console.error("Org Stats Error:", err);
        res.status(500).json({ error: "Failed to fetch org stats" });
    }
});

// 6. Org Students Route
app.get('/api/org/students', authenticateToken, isAdmin, async (req, res) => {
    try {
        const userRes = await pool.query("SELECT role, org_id FROM users WHERE id = $1", [req.user.id]);
        const { role, org_id: orgId } = userRes.rows[0];
        const isGlobal = role === 'admin' || role === 'super_admin';

        let query = `
            SELECT 
                u.id, u.name, u.email, u.created_at,
                b.name as batch_name,
                COUNT(s.id)::int as sessions_count,
                COALESCE(AVG(s.technical_score), 0)::int as avg_tech,
                COALESCE(AVG(s.communication_score), 0)::int as avg_comm,
                SUM(COALESCE(s.tab_switch_count, 0))::int as total_tab_switches,
                MAX(s.created_at) as last_active
            FROM users u
            LEFT JOIN batches b ON u.batch_id = b.id
            LEFT JOIN interview_sessions s ON u.id = s.user_id
        `;
        const params = [];

        if (!isGlobal) {
            if (!orgId) return res.json([]);
            query += ` WHERE u.org_id = $1`;
            params.push(orgId);
        }

        query += `
            GROUP BY u.id, b.name
            ORDER BY u.created_at DESC
        `;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        console.error("Org Students Error:", err);
        res.status(500).json({ error: "Failed to fetch org students" });
    }
});

// 7. Create Batch Route
app.post('/api/org/batches', authenticateToken, isAdmin, async (req, res) => {
    try {
        const { name } = req.body;
        const userRes = await pool.query("SELECT org_id FROM users WHERE id = $1", [req.user.id]);
        const orgId = userRes.rows[0]?.org_id;

        if (!orgId) return res.status(403).json({ error: "No organization associated" });

        const inviteCode = Math.random().toString(36).substring(2, 8).toUpperCase();
        const result = await pool.query(
            "INSERT INTO batches (org_id, name, invite_code) VALUES ($1, $2, $3) RETURNING *",
            [orgId, name, inviteCode]
        );

        res.json(result.rows[0]);
    } catch (err) {
        console.error("Batch Create Error:", err);
        res.status(500).json({ error: "Failed to create batch" });
    }
});

// 8. Admin Settings (GET)
app.get('/api/admin/settings', authenticateToken, isAdmin, async (req, res) => {
    try {
        const result = await pool.query("SELECT key, value FROM app_settings");
        const settings = result.rows.reduce((acc, row) => {
            acc[row.key] = row.value;
            return acc;
        }, {});
        res.json(settings);
    } catch (err) {
        console.error("Settings Get Error:", err);
        res.status(500).json({ error: "Failed to fetch settings" });
    }
});

// 9. Admin Settings (POST)
app.post('/api/admin/settings', authenticateToken, isAdmin, async (req, res) => {
    try {
        const { key, value } = req.body;
        await pool.query(
            "INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2",
            [key, value]
        );
        res.json({ success: true });
    } catch (err) {
        console.error("Settings Update Error:", err);
        res.status(500).json({ error: "Failed to update settings" });
    }
});

// --- JD MATCH ANALYZER ---
app.post('/api/analyze-match', authenticateToken, async (req, res) => {
    try {
        const { job_description } = req.body;
        if (!job_description) return res.status(400).json({ error: "Job Description is required" });

        const userId = req.user.id;
        const userRes = await pool.query("SELECT resume_text FROM users WHERE id = $1", [userId]);
        let resumeText = userRes.rows[0]?.resume_text;

        if (!resumeText || resumeText.trim().length < 50) {
            return res.json({ success: false, message: "no_resume_found" });
        }

        // Clean up text
        resumeText = resumeText.replace(/\r/g, ' ').replace(/\n/g, ' ').trim();

        const prompt = `
            Compare the following Resume and Job Description.
            
            Resume:
            ${resumeText.substring(0, 4000)}
            
            Job Description:
            ${job_description.substring(0, 4000)}
            
            Task:
            1) Provide a Match Percentage (0-100) based on skills and experience.
            2) Identify the Top 3 Missing Keywords/Skills from the resume that are in the JD.
            3) Provide 3 concise bullet points on how to tailor the resume for this specific role.
            
            CRITICAL: Return ONLY a valid JSON object.
            Format:
            {
                "success": true,
                "match_percentage": (integer),
                "missing_keywords": ["string", "string", "string"],
                "tailoring_tips": ["string", "string", "string"]
            }
        `;

        const response = await generateAI(prompt, true);
        const result = JSON.parse(response);
        res.json({ ...result, success: true });

    } catch (err) {
        console.error("JD Match Error:", err);
        res.status(500).json({ error: "Failed to analyze match" });
    }
});

// --- SAVE RESUME ROUTE ---
app.post('/api/upload-resume', authenticateToken, upload.single('resume'), async (req, res) => {
    // If user uploaded a PDF
    if (req.file) {
        const pdfParser = new PDFParser(null, 1);
        pdfParser.on("pdfParser_dataReady", async () => {
            try {
                const resumeText = pdfParser.getRawTextContent();
                fs.unlinkSync(req.file.path); // Clean up temp file
                
                // Save to Database
                await pool.query("UPDATE users SET resume_text = $1 WHERE id = $2", [resumeText, req.user.id]);
                
                res.json({ success: true, resumeText, role: req.body.role || "General" });
            } catch (e) { res.status(500).json({ error: "Parse error" }); }
        });
        pdfParser.loadPDF(req.file.path);
    } else if (req.body.resumeText) {
        // If user pasted text directly
        await pool.query("UPDATE users SET resume_text = $1 WHERE id = $2", [req.body.resumeText, req.user.id]);
        res.json({ success: true });
    } else {
        res.status(400).json({ error: "No resume provided" });
    }
});

// --- GET PROFILE (Check Resume) ---
app.get('/api/user/profile', authenticateToken, async (req, res) => {
    try {
        const targetUserId = req.query.user_id || req.user.id;

        // Authorization Check
        if (targetUserId != req.user.id) {
            const adminCheck = await pool.query("SELECT role FROM users WHERE id = $1", [req.user.id]);
            const role = adminCheck.rows[0]?.role;
            if (!['admin', 'super_admin', 'org_admin'].includes(role)) {
                return res.status(403).json({ error: "Unauthorized" });
            }
        }

        const user = await pool.query("SELECT id, name, email, role, subscription_tier, credits_remaining, org_id, created_at, CASE WHEN resume_text IS NOT NULL AND resume_text != '' THEN true ELSE false END as has_resume FROM users WHERE id = $1", [targetUserId]);
        if (user.rows.length === 0) return res.status(404).json({ error: "User not found" });
        res.json(user.rows[0]);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch profile" });
    }
});

// --- User Trends API ---
app.get('/api/user/trends', authenticateToken, async (req, res) => {
    try {
        const targetUserId = req.query.user_id || req.user.id;

        // Authorization Check
        if (targetUserId != req.user.id) {
            const adminCheck = await pool.query("SELECT role FROM users WHERE id = $1", [req.user.id]);
            const role = adminCheck.rows[0]?.role;
            if (!['admin', 'super_admin', 'org_admin'].includes(role)) {
                return res.status(403).json({ error: "Unauthorized" });
            }
        }

        const result = await pool.query(
            'SELECT technical_score, communication_score, skills_json, created_at FROM interview_sessions WHERE user_id = $1 ORDER BY created_at DESC LIMIT 6', 
            [targetUserId]
        );
        // Sort manually by date ascending for the chart
        const trends = result.rows.sort((a, b) => new Date(a.created_at) - new Date(b.created_at));
        res.json({ user_trends: trends, community_avg: { tech: 72, comm: 75 } });
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch trends" });
    }
});

// --- Get All Sessions for a User ---
app.get('/api/user/sessions', authenticateToken, async (req, res) => {
    try {
        const targetUserId = req.query.user_id || req.user.id;

        // Authorization Check
        if (targetUserId != req.user.id) {
            const adminCheck = await pool.query("SELECT role FROM users WHERE id = $1", [req.user.id]);
            const role = adminCheck.rows[0]?.role;
            if (!['admin', 'super_admin', 'org_admin'].includes(role)) {
                return res.status(403).json({ error: "Unauthorized" });
            }
        }

        const result = await pool.query(
            "SELECT * FROM interview_sessions WHERE user_id = $1 ORDER BY created_at DESC",
            [targetUserId]
        );
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch sessions" });
    }
});

// --- Get Specific Session by ID ---
app.get('/api/sessions/:id', authenticateToken, async (req, res) => {
    try {
        const result = await pool.query(
            "SELECT * FROM interview_sessions WHERE id = $1",
            [req.params.id]
        );
        if (result.rows.length === 0) return res.status(404).json({ error: "Session not found" });
        const session = result.rows[0];

        // Authorization Check
        if (session.user_id != req.user.id) {
            const adminCheck = await pool.query("SELECT role FROM users WHERE id = $1", [req.user.id]);
            const role = adminCheck.rows[0]?.role;
            if (!['admin', 'super_admin', 'org_admin'].includes(role)) {
                return res.status(403).json({ error: "Unauthorized" });
            }
        }

        res.json(session);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch session details" });
    }
});

// --- Get Questions Route ---
app.post('/api/get-questions', async (req, res) => {
    const { role, count } = req.body; 
    const limit = parseInt(count) || 5;
    try {
        const dbQuestions = await pool.query(
            "SELECT question_text FROM question_bank WHERE role ILIKE $1 ORDER BY id DESC LIMIT $2",
            [`%${role}%`, limit]
        );
        if (dbQuestions.rows.length > 0) {
            const uniqueQs = [...new Set(dbQuestions.rows.map(q => q.question_text))];
            return res.json({ source: "bank", questions: uniqueQs });
        }
        res.json({ source: "fallback", questions: BACKUP_QUESTIONS });
    } catch (err) { res.json({ source: "fallback", questions: BACKUP_QUESTIONS }); }
});

// --- Auth Routes ---
app.post('/api/auth/register', async (req, res) => {
    try {
        const { name, email, password } = req.body;
        const hashedPassword = await bcrypt.hash(password, 10);
        const result = await pool.query("INSERT INTO users (name, email, password_hash) VALUES ($1, $2, $3) RETURNING id, name, email", [name, email, hashedPassword]);
        const token = jwt.sign({ id: result.rows[0].id }, process.env.JWT_SECRET);
        res.json({ token, ...result.rows[0] });
    } catch (err) { res.status(500).json({ error: "Registration failed" }); }
});

app.post('/api/auth/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        const result = await pool.query("SELECT * FROM users WHERE email = $1", [email]);
        if (result.rows.length === 0) return res.status(401).json({ error: "Invalid credentials" });
        if (await bcrypt.compare(password, result.rows[0].password_hash)) {
            const token = jwt.sign({ id: result.rows[0].id }, process.env.JWT_SECRET);
            res.json({ 
                token, 
                id: result.rows[0].id, 
                name: result.rows[0].name,
                role: result.rows[0].role,
                subscription_tier: result.rows[0].subscription_tier
            });
        } else { res.status(401).json({ error: "Invalid credentials" }); }
    } catch (err) { res.status(500).json({ error: "Login failed" }); }
});

app.listen(PORT, () => console.log(`Server live at http://localhost:${PORT} 🚀`));
// --- TUTOR EXPLAIN ROUTE ---
app.post('/api/tutor/explain', authenticateToken, async (req, res) => {
    try {
        const { question, user_answer, ideal_answer } = req.body;
        
        const prompt = `
            As an AI Interview Tutor, analyze the following:
            
            Question: ${question}
            Candidate's Answer: ${user_answer}
            Ideal Industry Answer: ${ideal_answer}
            
            Task:
            1. Explain WHY the ideal answer is superior (be technical and specific).
            2. Provide a 3-step actionable study plan for the candidate to master this specific topic.
            
            Format:
            {
                "why": "string",
                "plan": ["step 1", "step 2", "step 3"]
            }
            Return ONLY JSON.
        `;
        
        const response = await generateAI(prompt, true);
        res.json(JSON.parse(response));
    } catch (err) {
        console.error("Tutor Error:", err);
        res.status(500).json({ error: "Tutor is currently unavailable" });
    }
});

// --- ANALYTICS BENCHMARKS ---
app.get('/api/analytics/benchmarks', authenticateToken, async (req, res) => {
    try {
        const { role } = req.query;
        if (!role) return res.status(400).json({ error: "Role is required" });

        const result = await pool.query(
            "SELECT avg_tech_score, total_sessions FROM industry_benchmarks WHERE role = $1",
            [role]
        );

        if (result.rows.length === 0) {
            // Return industry defaults if no local data yet
            return res.json({ avg_tech_score: 72, total_sessions: 0 });
        }

        res.json(result.rows[0]);
    } catch (err) {
        res.status(500).json({ error: "Failed to fetch benchmarks" });
    }
});
