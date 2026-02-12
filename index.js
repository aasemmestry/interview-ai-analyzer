require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const axios = require('axios');
const cors = require('cors');

// --- Google AI & File Handling Imports ---
const { GoogleGenerativeAI } = require("@google/generative-ai");
const { GoogleAIFileManager } = require("@google/generative-ai/server");
const fs = require('fs');
const path = require('path');
const https = require('https');

const app = express();

// Middlewares
app.use(cors());
app.use(express.json());
app.use(express.static(__dirname));

// PostgreSQL Connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const RECALL_API_URL = 'https://ap-northeast-1.recall.ai/api/v1/bot/';
const RECALL_API_KEY = process.env.RECALL_API_KEY;

// --- Initialize Google AI ---
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
const fileManager = new GoogleAIFileManager(process.env.GEMINI_API_KEY);

// Helper: Download Video File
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

// 2. Get All Jobs
app.get('/api/jobs', async (req, res) => {
  try {
    const result = await pool.query('SELECT * FROM jobs ORDER BY created_at DESC');
    res.json(result.rows);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Failed to fetch jobs' });
  }
});

// 3. Invite Bot
app.post('/api/invite-bot', async (req, res) => {
  const { meeting_url, candidate_name, job_id } = req.body; 
  try {
    const response = await axios.post(RECALL_API_URL, {
      meeting_url: meeting_url,
      bot_name: `AI Recruiter: ${candidate_name}`,
      recording_config: { transcript: { provider: { meeting_captions: {} } } }
    }, {
      headers: { 'Authorization': `Token ${RECALL_API_KEY}`, 'Content-Type': 'application/json' }
    });

    const bot_id = response.data.id;
    await pool.query(
      'INSERT INTO interviews (meeting_url, status, bot_id, job_id, candidate_name) VALUES ($1, $2, $3, $4, $5)',
      [meeting_url, 'recording', bot_id, job_id, candidate_name]
    );
    res.status(200).json({ message: 'Bot joining...', bot_id: bot_id });
  } catch (error) {
    res.status(500).json({ error: 'Failed to invite bot' });
  }
});

// 4. Webhook Receiver (Specialized V2 Transcript Parsing)
app.post('/webhook/recall', async (req, res) => {
  const { event, data, id } = req.body;
  const isMeetingDone = (event === 'bot.done') || (event === 'bot.status_change' && data?.status?.code === 'done');

  if (isMeetingDone) {
    const botId = id || data?.id || data?.bot?.id; 
    try {
      const metadataResp = await axios.get(`https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${botId}`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
      });
      const results = metadataResp.data.results;
      const fileResp = await axios.get(results[0].data?.download_url);
      const fullTranscript = fileResp.data.map(part => {
          let text = Array.isArray(part.words) ? part.words.map(w => w.text || w.word).join(' ') : part.text || "";
          return `${part.speaker || 'Candidate'}: ${text}`;
      }).join('\n');
      analyzeInterview(botId, fullTranscript);
    } catch (err) { console.error('Webhook Error', err.message); }
  }
  res.sendStatus(200);
});

// 5. Create Job
app.post('/api/jobs', async (req, res) => {
  const { title, technical_requirements, soft_skill_requirements } = req.body;
  try {
    const result = await pool.query(
      'INSERT INTO jobs (title, technical_requirements, soft_skill_requirements) VALUES ($1, $2, $3) RETURNING *',
      [title, technical_requirements, soft_skill_requirements]
    );
    res.json(result.rows[0]);
  } catch (err) { res.status(500).json({ error: 'Failed' }); }
});

// 6. Delete Job
app.delete('/api/jobs/:id', async (req, res) => {
    try {
        await pool.query('DELETE FROM jobs WHERE id = $1', [req.params.id]);
        res.sendStatus(200);
    } catch (err) { res.status(500).json({ error: 'Database error' }); }
});

// 7. Get All Candidates
app.get('/api/candidates', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT i.bot_id, i.candidate_name, i.status, i.analysis_results, i.created_at, j.title as job_title 
      FROM interviews i LEFT JOIN jobs j ON i.job_id = j.id ORDER BY i.created_at DESC`);
    res.json(result.rows);
  } catch (err) { res.status(500).json({ error: 'Failed' }); }
});

// 8. Context-Aware Analysis (Gemini 2.5 Flash)
async function analyzeInterview(botId, transcript) {
  try {
    const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;
    const prompt = `Evaluate this transcript for technical accuracy and confidence: ${transcript}`;
    const response = await axios.post(GEMINI_API_URL, { contents: [{ parts: [{ text: prompt }] }] });
    const aiText = response.data.candidates[0].content.parts[0].text;
    
    const botDetails = await axios.get(`${RECALL_API_URL}${botId}/`, { headers: { 'Authorization': `Token ${RECALL_API_KEY}` } });
    await pool.query('UPDATE interviews SET analysis_results = $1, recording_url = $2, status = $3 WHERE bot_id = $4', [{report: aiText}, botDetails.data.video_url, 'completed', botId]);
  } catch (err) { console.error('Gemini Analysis Error', err.message); }
}

// 9. Status Route
app.get('/api/interview-status/:botId', async (req, res) => {
  const result = await pool.query('SELECT i.*, j.title as job_title FROM interviews i LEFT JOIN jobs j ON i.job_id = j.id WHERE i.bot_id = $1', [req.params.botId]);
  res.json(result.rows[0] || { error: 'Not found' });
});

// 10. Force Video Sync
app.put('/api/sync-video/:botId', async (req, res) => {
  try {
    const botResp = await axios.get(`${RECALL_API_URL}${req.params.botId}/`, { headers: { 'Authorization': `Token ${RECALL_API_KEY}` } });
    if (botResp.data.video_url) {
        await pool.query('UPDATE interviews SET recording_url = $1 WHERE bot_id = $2', [botResp.data.video_url, req.params.botId]);
        return res.json({ message: "Synced" });
    }
    res.status(400).json({ error: "Still processing" });
  } catch (err) { res.status(500).json({ error: "Fail" }); }
});

// 11. Visual Integrity (Gemini 2.5 Flash)
app.post('/api/analyze-visuals/:botId', async (req, res) => {
    const { botId } = req.params;
    try {
        const result = await pool.query('SELECT recording_url FROM interviews WHERE bot_id = $1', [botId]);
        const videoUrl = result.rows[0]?.recording_url;
        const tempFile = path.join(__dirname, `temp_${botId}.mp4`);
        await downloadVideo(videoUrl, tempFile);
        const upload = await fileManager.uploadFile(tempFile, { mimeType: "video/mp4" });
        
        let file = await fileManager.getFile(upload.file.name);
        while (file.state === "PROCESSING") { await new Promise(r => setTimeout(r, 5000)); file = await fileManager.getFile(upload.file.name); }

        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const resultAI = await model.generateContent([{ fileData: { mimeType: upload.file.mimeType, fileUri: upload.file.uri } }, { text: "Analyze body language and eye contact. Return JSON." }]);
        const visualData = JSON.parse(resultAI.response.text().replace(/```json|```/g, '').trim());
        await pool.query('UPDATE interviews SET visual_analysis_results = $1 WHERE bot_id = $2', [visualData, botId]);
        fs.unlinkSync(tempFile);
        res.json(visualData);
    } catch (err) { res.status(500).json({ error: "Visual fail" }); }
});

// 12. Comparison Route
app.get('/api/compare', async (req, res) => {
    const result = await pool.query('SELECT i.*, j.title as job_title FROM interviews i LEFT JOIN jobs j ON i.job_id = j.id WHERE i.bot_id IN ($1, $2)', [req.query.id1, req.query.id2]);
    res.json(result.rows);
});

// 13. AI Arbitrator (PIVOTED TO FLASH TO AVOID PRO QUOTA ISSUES)
app.post('/api/compare-ai', async (req, res) => {
    const { id1, id2 } = req.body;
    console.log("🤖 Decision engine starting using gemini-2.5-flash...");
    try {
        const result = await pool.query('SELECT i.*, j.title FROM interviews i LEFT JOIN jobs j ON i.job_id = j.id WHERE i.bot_id IN ($1, $2)', [id1, id2]);
        const c1 = result.rows[0]; const c2 = result.rows[1];

        // Using "gemini-2.5-flash" because "pro" has 0 quota on your project currently
        const model = genAI.getGenerativeModel({ model: "gemini-2.5-flash" });
        const prompt = `As a CTO, compare ${c1.candidate_name} and ${c2.candidate_name} for ${c1.job_title}. Data: ${JSON.stringify(c1.analysis_results)} and ${JSON.stringify(c2.analysis_results)}. Identify winner.`;

        const aiRes = await model.generateContent(prompt);
        res.json({ decision: aiRes.response.text() });
    } catch (err) {
        console.error("Verdict Error Details:", err.message);
        res.status(500).json({ error: "AI Verdict Failed - Check Quota" });
    }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running at http://localhost:${PORT}`));