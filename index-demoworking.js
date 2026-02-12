require('dotenv').config();
const express = require('express');
const { Pool } = require('pg');
const axios = require('axios');
const cors = require('cors');

const app = express();

// Middlewares
app.use(cors());
app.use(express.json());

// PostgreSQL Connection
const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
});

const RECALL_API_URL = 'https://ap-northeast-1.recall.ai/api/v1/bot/';
const RECALL_API_KEY = process.env.RECALL_API_KEY;

// 1. Test Route
app.get('/', (req, res) => {
  res.send('Interview AI Analyzer Server is Running 🚀');
});

// 2. Route to Invite Bot to a Meeting
app.post('/api/invite-bot', async (req, res) => {
  const { meeting_url, candidate_name } = req.body;
  console.log(`🚀 Inviting bot for: ${candidate_name}`);

  try {
    const response = await axios.post(RECALL_API_URL, {
      meeting_url: meeting_url,
      bot_name: `AI Interviewer for ${candidate_name}`,
      recording_config: {
        transcript: {
          provider: {
            meeting_captions: {} 
          }
        }
      }
    }, {
      headers: {
        'Authorization': `Token ${RECALL_API_KEY}`,
        'Content-Type': 'application/json'
      }
    });

    const bot_id = response.data.id;

    await pool.query(
      'INSERT INTO interviews (meeting_url, status, bot_id) VALUES ($1, $2, $3)',
      [meeting_url, 'recording', bot_id]
    );

    res.status(200).json({
      message: 'Bot is joining the meeting...',
      bot_id: bot_id
    });
  } catch (error) {
    console.log("❌ Invite Error:", JSON.stringify(error.response?.data, null, 2));
    res.status(500).json({ error: 'Failed to invite bot' });
  }
});

// 3. Webhook Receiver (The Fix for "botId not defined" & "Unknown Text")
app.post('/webhook/recall', async (req, res) => {
  const { event, data, id } = req.body;
  console.log(`📩 Webhook Arrived: ${event}`);

  // Check for End of Meeting
  const isMeetingDone = (event === 'bot.done') || 
                        (event === 'bot.status_change' && data?.status?.code === 'done');

  if (isMeetingDone) {
    // 1. Secure the Bot ID (Fixes "botId not defined" error)
    const botId = id || data?.id || data?.bot?.id || data?.bot_id; 
    
    if (!botId) {
        console.error("❌ Error: Could not find Bot ID in webhook.");
        return res.sendStatus(400);
    }

    console.log(`✅ Meeting Complete for Bot: ${botId}. Fetching Transcript...`);

    try {
      // 2. Fetch Metadata to find the Download URL (Tokyo V2 Fix)
      const metadataResp = await axios.get(`https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${botId}`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
      });

      // 3. Extract Download URL from the results array
      const results = metadataResp.data.results;
      if (!results || results.length === 0) throw new Error("No transcript records found.");

      const downloadUrl = results[0].data?.download_url;
      if (!downloadUrl) throw new Error("Transcript record found, but S3 link is missing.");

      console.log("🔗 Downloading transcript file from S3...");

      // 4. Download the File
      const fileResp = await axios.get(downloadUrl);
      const transcriptArray = fileResp.data;

      // 5. Parse the Words (Universal Parser)
      const fullTranscript = transcriptArray.map(part => {
          let text = "";
          if (Array.isArray(part.words)) {
              text = part.words.map(w => w.text || w.word).join(' ');
          } else {
              text = part.words || part.text || "";
          }
          return `${part.speaker || 'Candidate'}: ${text}`;
      }).join('\n');

      console.log(`📝 Transcript Extracted (${fullTranscript.length} chars). Saving...`);

      // 6. Database Upsert (Create if missing)
      const check = await pool.query('SELECT id FROM interviews WHERE bot_id = $1', [botId]);
      if (check.rows.length === 0) {
        await pool.query(
          'INSERT INTO interviews (bot_id, status, meeting_url) VALUES ($1, $2, $3)',
          [botId, 'processing', 'Manual Recovery']
        );
      } else {
        await pool.query('UPDATE interviews SET status = $1 WHERE bot_id = $2', ['processing', botId]);
      }

      // 7. Trigger AI Analysis
      analyzeInterview(botId, fullTranscript);

    } catch (err) {
      console.error('❌ Processing Error Details:', err.message);
    }
  }
  res.sendStatus(200);
});

// 4. Gemini Analysis Function
async function analyzeInterview(botId, transcript) {
  console.log(`🧠 Sending transcript to Gemini 2.5 Flash...`);

  try {
    // Using the 2.5 Flash model which your key supports
    const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;

    const prompt = `
        You are a Senior Technical Recruiter. Analyze this transcript.
        Provide a structured evaluation with:
        1. Technical Proficiency (1-10)
        2. Communication Score (1-10)
        3. Key Strengths & Weaknesses
        4. Final Recommendation (Shortlist / Hold / Reject)
        
        Transcript:
        ${transcript}
    `;

    const response = await axios.post(GEMINI_API_URL, {
      contents: [{ parts: [{ text: prompt }] }]
    });

    const aiText = response.data.candidates[0].content.parts[0].text;

    // Wrap in JSON for the Database
    const jsonResult = { report: aiText };

    // Fetch Video URL
    const botDetails = await axios.get(`${RECALL_API_URL}${botId}/`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
    });
    const videoUrl = botDetails.data.video_url;

    // Save to DB
    await pool.query(
      'UPDATE interviews SET analysis_results = $1, recording_url = $2, status = $3, processed_at = NOW() WHERE bot_id = $4',
      [jsonResult, videoUrl, 'completed', botId]
    );

    console.log(`✨ Analysis saved to database for Bot ${botId}`);
  } catch (error) {
    console.error('Gemini Analysis Error:', error.response?.data || error.message);
  }
}

// 5. Get Interview Status
app.get('/api/interview-status/:botId', async (req, res) => {
  const { botId } = req.params;
  try {
    const result = await pool.query(
      'SELECT status, analysis_results, recording_url FROM interviews WHERE bot_id = $1',
      [botId]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Not found' });
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: 'Database error' });
  }
});

// 6. Get Latest Interview (REQUIRED for your new Dashboard)
app.get('/api/latest-interview', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT bot_id, status, analysis_results, recording_url FROM interviews ORDER BY id DESC LIMIT 1'
    );
    res.json(result.rows[0] || {});
  } catch (err) {
    res.status(500).json({ error: 'Database error' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});