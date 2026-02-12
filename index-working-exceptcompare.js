require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const axios = require('axios');
const cors = require('cors');

// --- [NEW] Google AI & File Handling Imports ---
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { GoogleAIFileManager } = require("@google/generative-ai/server");
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();

// Middlewares
app.use(cors());
app.use(express.json());
// Serve static files (HTML, CSS, JS) from the current folder
// CRITICAL for Admin & Report pages to load
app.use(express.static(__dirname));

// PostgreSQL Connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const RECALL_API_URL = 'https://ap-northeast-1.recall.ai/api/v1/bot/';
const RECALL_API_KEY = process.env.RECALL_API_KEY;

// --- [NEW] Initialize Google AI ---
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const fileManager = new GoogleAIFileManager(process.env.GEMINI_API_KEY);

// --- [NEW] Helper: Download Video File ---
async function downloadVideo(url, dest) {
    return new Promise((resolve, reject) => {
        const file = fs.createWriteStream(dest);
        https.get(url, (response) => {
            response.pipe(file);
            file.on('finish', () => {
                file.close(resolve);
            });
        }).on('error', (err) => {
            fs.unlink(dest, () => {});
            reject(err);
        });
    });
}

// 1. Test Route
app.get('/', (req, res) => {
  res.send('Interview AI Enterprise Server Running 🚀');
});

// 2. [FIXED] Get All Jobs (Selects * to fix "undefined" text in Admin)
app.get('/api/jobs', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM jobs ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch jobs' });
  }
});

// 3. [FIXED] Invite Bot (Saves candidate_name to DB)
app.post('/api/invite-bot', async (req, res) => {
  const { meeting_url, candidate_name, job_id } = req.body; 
  console.log(`🚀 Inviting bot for: ${candidate_name} (Job ID: ${job_id})`);

  try {
    const response = await axios.post(RECALL_API_URL, {
      meeting_url: meeting_url,
      bot_name: `AI Recruiter: ${candidate_name}`,
      recording_config: {
        transcript: {
          provider: { meeting_captions: {} }
        }
      }
    }, {
      headers: {
        'Authorization': `Token ${RECALL_API_KEY}`,
        'Content-Type': 'application/json'
      }
    });

    const bot_id = response.data.id;

    // Store job_id AND candidate_name in the interview record
    await pool.query(
      'INSERT INTO interviews (meeting_url, status, bot_id, job_id, candidate_name) VALUES ($1, $2, $3, $4, $5)',
      [meeting_url, 'recording', bot_id, job_id, candidate_name]
    );

    res.status(200).json({
      message: 'Bot is joining...',
      bot_id: bot_id
    });
  } catch (error) {
    console.error("❌ Invite Error:", error.response?.data || error.message);
    res.status(500).json({ error: 'Failed to invite bot' });
  }
});

// 4. Webhook Receiver (Standard V2 Logic with Specialized Universal Parser)
app.post('/webhook/recall', async (req, res) => {
  const { event, data, id } = req.body;
  console.log(`📩 Webhook: ${event}`);

  const isMeetingDone = (event === 'bot.done') || 
                        (event === 'bot.status_change' && data?.status?.code === 'done');

  if (isMeetingDone) {
    const botId = id || data?.id || data?.bot?.id || data?.bot_id; 
    if (!botId) return res.sendStatus(400);

    console.log(`✅ Meeting Complete: ${botId}. Fetching Transcript...`);

    try {
      // Fetch V2 Transcript
      const metadataResp = await axios.get(`https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${botId}`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
      });

      const results = metadataResp.data.results;
      if (!results || results.length === 0) throw new Error("No transcript found.");

      const downloadUrl = results[0].data?.download_url;
      if (!downloadUrl) throw new Error("Missing S3 link.");

      const fileResp = await axios.get(downloadUrl);
      
      // Universal Parser for Tokyo API Structure
      const fullTranscript = fileResp.data.map(part => {
          let text = "";
          if (Array.isArray(part.words)) text = part.words.map(w => w.text || w.word).join(' ');
          else text = part.words || part.text || "";
          return `${part.speaker || 'Candidate'}: ${text}`;
      }).join('\n');

      console.log(`📝 Transcript Extracted. Analyzing...`);

      // Trigger Smart Analysis
      analyzeInterview(botId, fullTranscript);

    } catch (err) {
      console.error('❌ Processing Error:', err.message);
    }
  }
  res.sendStatus(200);
});

// 5. Create a Job Role (Admin Feature)
app.post('/api/jobs', async (req, res) => {
  const { title, description, technical_requirements, soft_skill_requirements } = req.body;
  
  try {
    const result = await pool.query(
      'INSERT INTO jobs (title, description, technical_requirements, soft_skill_requirements) VALUES ($1, $2, $3, $4) RETURNING *',
      [title, description, technical_requirements, soft_skill_requirements]
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to create job' });
  }
});

// 6. Delete a Job (Admin Feature)
app.delete('/api/jobs/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM jobs WHERE id = $1', [req.params.id]);
        res.sendStatus(200);
    } catch (err) {
        res.status(500).json({ error: 'Database error' });
    }
});

// 7. [FIXED] Get All Candidates (For Admin Pipeline)
app.get('/api/candidates', async (req, res) => {
  try {
    // This query joins interviews with jobs to show full details
    const query = `
      SELECT i.bot_id, i.candidate_name, i.status, i.analysis_results, i.created_at, j.title as job_title 
      FROM interviews i 
      LEFT JOIN jobs j ON i.job_id = j.id 
      ORDER BY i.created_at DESC
    `;
    const result = await pool.query(query);
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch candidates' });
  }
});

// 8. Context-Aware Analysis (Text & Behavioral)
async function analyzeInterview(botId, transcript) {
  try {
    // A. Fetch the Job Details for this specific interview
    const interviewData = await pool.query(
        `SELECT i.job_id, j.title, j.technical_requirements, j.soft_skill_requirements 
         FROM interviews i 
         LEFT JOIN jobs j ON i.job_id = j.id 
         WHERE i.bot_id = $1`,
        [botId]
    );

    const job = interviewData.rows[0];
    let systemPrompt = "You are a Senior Technical Recruiter.";

    // B. Inject Job-Specific Criteria into the Prompt
    if (job && job.title) {
        console.log(`🎯 Applying Custom Rubric for: ${job.title}`);
        systemPrompt += `
        You are hiring for the role of: ${job.title}.
        
        CRITICAL EVALUATION CRITERIA:
        - Technical Must-Haves: ${job.technical_requirements}
        - Soft Skills to Look For: ${job.soft_skill_requirements}
        
        Evaluate the candidate STRICTLY against these requirements.
        If they miss the 'Must-Haves', mark them down significantly.
        `;
    } else {
        console.log("⚠️ No specific job found. Using generic criteria.");
        systemPrompt += "Evaluate general technical proficiency and communication.";
    }

    const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-1.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;

    const prompt = `
        ${systemPrompt}

        Analyze the transcript for both TECHNICAL ACCURACY and BEHAVIORAL SIGNALS.

        ---
        SECTION 1: TECHNICAL EVALUATION
        1. Match Score (1-10): Strictly based on the job requirements.
        2. Technical Analysis: Did they mention the required tech stack?
        3. Missing Skills: specific requirements they failed to demonstrate.

        ---
        SECTION 2: BEHAVIORAL INTELLIGENCE (The "Soft" Signals)
        4. Confidence Score (1-10): 
           - Look for hesitation words ("umm", "maybe", "I guess"). 
           - High Score = Direct, assertive answers. 
           - Low Score = Hedging, stalling, or uncertain language.
        5. Communication Style: (e.g., "Concise & Structured" vs "Rambling & Vague").
        6. Red Flags: (e.g., "Defensive when challenged", "Blaming others", "Buzzword stuffing").

        ---
        SECTION 3: FINAL VERDICT
        7. Final Recommendation (Shortlist / Hold / Reject)
        
        Transcript:
        ${transcript}
    `;

    const response = await axios.post(GEMINI_API_URL, {
      contents: [{ parts: [{ text: prompt }] }]
    });

    const aiText = response.data.candidates[0].content.parts[0].text;
    const jsonResult = { report: aiText };

    // Fetch Video & Update DB
    const botDetails = await axios.get(`${RECALL_API_URL}${botId}/`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
    });
    
    await pool.query(
      'UPDATE interviews SET analysis_results = $1, recording_url = $2, status = $3, processed_at = NOW() WHERE bot_id = $4',
      [jsonResult, botDetails.data.video_url, 'completed', botId]
    );

    console.log(`✨ Enterprise Analysis saved for ${botId}`);

  } catch (error) {
    console.error('Gemini Analysis Error:', error.response?.data || error.message);
  }
}

// 9. [FIXED] Get Single Interview (For Report Page - Selects ALL columns)
app.get('/api/interview-status/:botId', async (req, res) => {
  const { botId } = req.params;
  try {
    const query = `
      SELECT i.*, j.title as job_title 
      FROM interviews i 
      LEFT JOIN jobs j ON i.job_id = j.id 
      WHERE i.bot_id = $1
    `;
    const result = await pool.query(query, [botId]);
    
    if (result.rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Database error' });
  }
});

// 10. Get Latest Interview (For Index Dashboard Auto-Load)
app.get('/api/latest-interview', async (req, res) => {
  const result = await pool.query('SELECT bot_id, status, analysis_results, recording_url FROM interviews ORDER BY id DESC LIMIT 1');
  res.json(result.rows[0] || {});
});

// 11. [IMPROVED] Force Video Sync with Better Error Logs
app.put('/api/sync-video/:botId', async (req, res) => {
  const { botId } = req.params;
  console.log(`🔄 Attempting to Sync Video for Bot ID: ${botId}`);

  // 1. Block Dummy Bots immediately
  if (botId.includes('dummy')) {
      return res.status(404).json({ error: "Cannot sync dummy data. Please run a real interview." });
  }

  try {
    const botResponse = await axios.get(`${RECALL_API_URL}${botId}/`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
    });

    const bot = botResponse.data;
    console.log(`🔍 Recall Status: ${bot.status.code}`);

    // 2. Handle specific Recall errors
    if (bot.status.code === 'fatal' || bot.status.code === 'error') {
        return res.status(400).json({ error: `Recall Error: ${bot.status.message}` });
    }

    // 3. Success - Video Found
    if (bot.video_url) {
        await pool.query(
            'UPDATE interviews SET recording_url = $1 WHERE bot_id = $2',
            [bot.video_url, botId]
        );
        console.log("✅ Video Synced Successfully!");
        return res.json({ message: "Video synced!", video_url: bot.video_url });
    }

    // 4. Meeting Done but No Video (Short meeting?)
    if (bot.status.code === 'done' && !bot.video_url) {
        return res.status(400).json({ error: "Meeting recorded, but Recall has not generated a video file yet." });
    }

    // 5. Still Processing
    res.status(202).json({ error: `Video is still processing (Status: ${bot.status.code}). Try again in 60 seconds.` });

  } catch (err) {
    // Log the EXACT error from Recall
    const status = err.response?.status;
    const data = err.response?.data;
    console.error("❌ Sync Failed:", status, data);

    if (status === 404) {
        return res.status(404).json({ error: "Bot ID not found in Recall cloud (Are you syncing a dummy candidate?)" });
    }
    if (status === 401) {
        return res.status(401).json({ error: "API Key Invalid or Expired." });
    }

    res.status(500).json({ error: "Server Connection Error" });
  }
});

// --- [NEW] 12. Visual Integrity Analysis (Cheating Detector) ---
app.post('/api/analyze-visuals/:botId', async (req, res) => {
    const { botId } = req.params;
    console.log(`👁️ Starting Visual Analysis for ${botId}...`);

    try {
        // 1. Get Video URL from DB
        const result = await pool.query('SELECT recording_url, candidate_name FROM interviews WHERE bot_id = $1', [botId]);
        const videoUrl = result.rows[0]?.recording_url;
        const candidateName = result.rows[0]?.candidate_name || "Candidate";

        if (!videoUrl) return res.status(400).json({ error: "No video URL found. Please 'Sync Video' first." });

        // 2. Download Video Temporarily
        const tempFilePath = path.join(__dirname, `temp_${botId}.mp4`);
        console.log("⬇️ Downloading video...");
        await downloadVideo(videoUrl, tempFilePath);

        // 3. Upload to Gemini
        console.log("⬆️ Uploading to Gemini (this may take a moment)...");
        const uploadResult = await fileManager.uploadFile(tempFilePath, {
            mimeType: "video/mp4",
            displayName: `Interview - ${candidateName}`,
        });

        // 4. Wait for processing (Gemini needs a few seconds to process video)
        let file = await fileManager.getFile(uploadResult.file.name);
        while (file.state === "PROCESSING") {
            console.log("⏳ Processing video on Google Cloud...");
            await new Promise((resolve) => setTimeout(resolve, 5000)); // Wait 5s
            file = await fileManager.getFile(uploadResult.file.name);
        }

        if (file.state === "FAILED") throw new Error("Video processing failed on Google Cloud.");

        // 5. Ask Gemini to Judge Integrity
        console.log("🕵️‍♀️ Analyzing Visuals...");
        const model = genAI.getGenerativeModel({ model: "gemini-1.5-flash" }); 
        const prompt = `
            Analyze this interview video for VISUAL INTEGRITY and BODY LANGUAGE.
            
            Focus on:
            1. **Eye Contact:** Is the candidate looking at the camera/screen, or constantly looking off to the side (indicating a second monitor/script)?
            2. **Suspicious Behavior:** Are there signs of reading? (linear eye movements, pausing to read).
            3. **Engagement:** Are they slouched, disinterested, or distracted?

            Return the result as valid JSON:
            {
                "eye_contact_score": (1-10, where 10 is perfect contact, 1 is constantly looking away),
                "suspicion_flag": (true/false - set to true if they are likely reading a script),
                "observations": "Short summary of what you saw (e.g., 'Candidate frequently looked to the left when asked technical questions.')"
            }
        `;

        const resultAI = await model.generateContent([
            { fileData: { mimeType: uploadResult.file.mimeType, fileUri: uploadResult.file.uri } },
            { text: prompt },
        ]);

        const textResponse = resultAI.response.text();
        // Clean JSON (remove markdown formatting if present)
        const cleanJson = textResponse.replace(/```json|```/g, '').trim();
        const visualData = JSON.parse(cleanJson);

        // 6. Save to DB
        await pool.query('UPDATE interviews SET visual_analysis_results = $1 WHERE bot_id = $2', [visualData, botId]);
        
        // Cleanup: Delete temp file
        try { fs.unlinkSync(tempFilePath); } catch(e) {}

        console.log("✅ Visual Analysis Complete!");
        res.json(visualData);

    } catch (err) {
        console.error("Visual Analysis Error:", err);
        res.status(500).json({ error: "Visual analysis failed" });
    }
});

// 13. [NEW] Get Two Candidates for Comparison
app.get('/api/compare', async (req, res) => {
  const { id1, id2 } = req.query;
  try {
    const query = `
      SELECT i.*, j.title as job_title 
      FROM interviews i 
      LEFT JOIN jobs j ON i.job_id = j.id 
      WHERE i.bot_id IN ($1, $2)
    `;
    const result = await pool.query(query, [id1, id2]);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch comparison data' });
  }
});

// 14. [NEW] AI Decision Arbitrator
app.post('/api/compare-ai', async (req, res) => {
    const { id1, id2 } = req.body;

    try {
        // Fetch full data for both
        const result = await pool.query(`
            SELECT i.*, j.title as job_title, j.technical_requirements 
            FROM interviews i 
            LEFT JOIN jobs j ON i.job_id = j.id 
            WHERE i.bot_id IN ($1, $2)
        `, [id1, id2]);

        if (result.rows.length < 2) return res.status(400).json({ error: "Need two candidates" });

        const c1 = result.rows[0];
        const c2 = result.rows[1];

        // Using gemini-1.5-pro for high-level decision making
        const model = genAI.getGenerativeModel({ model: "gemini-1.5-pro" });
        const prompt = `
            You are a Chief Technology Officer (CTO) making a final hiring decision.
            Compare these two candidates for the role: ${c1.job_title}.

            Candidate 1 (${c1.candidate_name}):
            - Technical/Behavioral Report: ${JSON.stringify(c1.analysis_results)}
            - Visual Integrity: ${JSON.stringify(c1.visual_analysis_results)}

            Candidate 2 (${c2.candidate_name}):
            - Technical/Behavioral Report: ${JSON.stringify(c2.analysis_results)}
            - Visual Integrity: ${JSON.stringify(c2.visual_analysis_results)}

            Instructions:
            1. Provide a "Winner" recommendation.
            2. Justify it based on Technical vs. Cultural vs. Integrity trade-offs.
            3. Highlight one specific "Risk" for each candidate.
            Keep the tone professional and decisive.
        `;

        const aiRes = await model.generateContent(prompt);
        res.json({ decision: aiRes.response.text() });

    } catch (err) {
        console.error(err);
        res.status(500).json({ error: "Decision engine failed" });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});