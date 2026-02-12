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

  try {
      // 1. Fetch from Tokyo V2 Endpoint
      const transcriptResp = await axios.get(`https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${botId}`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
      });
      
      // 2. Get the raw list
      const transcriptArray = transcriptResp.data.transcript || transcriptResp.data.results || transcriptResp.data;

      if (!Array.isArray(transcriptArray)) {
        throw new Error("Transcript data is not in an expected array format");
      }

      // 3. THE FIX: Universal Parser for V2/V3 structures
      const fullTranscript = transcriptArray.map(part => {
          // Get Speaker Name
          const speaker = part.speaker || part.speaker_name || part.name || 'Unknown';

          // Get Text (Handle both simple strings AND arrays of word objects)
          let text = "";
          if (typeof part.words === 'string') {
              text = part.words; // Simple string
          } else if (Array.isArray(part.words)) {
              // V2 Complex: Join the list of word objects: [{text: "Hello"}, {text: "World"}]
              text = part.words.map(w => w.text || w.word || w.punct).join(' ');
          } else if (part.text) {
              text = part.text;
          }

          return `${speaker}: ${text}`;
      }).join('\n');

      console.log("📝 Transcript extracted successfully (First 50 chars):", fullTranscript.substring(0, 50) + "...");

      // 4. Wrap & Save
      const jsonResult = { report: "" }; // Placeholder until Gemini finishes

      // Database Logic
      const check = await pool.query('SELECT id FROM interviews WHERE bot_id = $1', [botId]);
      if (check.rows.length === 0) {
        await pool.query(
          'INSERT INTO interviews (bot_id, status, meeting_url) VALUES ($1, $2, $3)',
          [botId, 'processing', 'Manual Recovery']
        );
      } else {
        await pool.query('UPDATE interviews SET status = $1 WHERE bot_id = $2', ['processing', botId]);
      }

      // 5. Run Analysis
      analyzeInterview(botId, fullTranscript);

    } catch (err) {
      console.error('❌ Processing Error Details:', err.response?.data || err.message);
    }
});

// 3. Webhook Receiver: Listens for the end of the meeting
app.post('/webhook/recall', async (req, res) => {
  const { event, data, id } = req.body;
  console.log(`📩 Webhook Arrived: ${event}`);

  const isMeetingDone = (event === 'bot.done') || 
                        (event === 'bot.status_change' && data?.status?.code === 'done');

  if (isMeetingDone) {
    const botId = id || data?.id || data?.bot?.id || data?.bot_id; 
    console.log(`✅ Meeting Complete for Bot: ${botId}. fetching Metadata...`);

    try {
      // 1. Get the Metadata List
      const metadataResp = await axios.get(`https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${botId}`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
      });

      // 2. THE FIX: Access the first item in the 'results' array
      const results = metadataResp.data.results;
      if (!results || results.length === 0) {
          throw new Error("No transcript records found for this Bot ID.");
      }

      const transcriptRecord = results[0]; // Grab the first record
      const downloadUrl = transcriptRecord.data?.download_url;
      
      if (!downloadUrl) {
          throw new Error("Transcript record found, but download_url is missing.");
      }

      console.log("🔗 Found S3 URL. Downloading transcript...");

      // 3. Download the ACTUAL Transcript File
      const fileResp = await axios.get(downloadUrl);
      const transcriptArray = fileResp.data; 

      // 4. Universal Parser (Stitches words together)
      const fullTranscript = transcriptArray.map(part => {
          let text = "";
          // Handle complex V2 word structures
          if (Array.isArray(part.words)) {
              text = part.words.map(w => w.text || w.word).join(' ');
          } else {
              text = part.words || part.text || "";
          }
          return `${part.speaker || 'Candidate'}: ${text}`;
      }).join('\n');

      console.log(`📝 Transcript Extracted (${fullTranscript.length} chars). Sending to Gemini...`);

      // 5. Save & Analyze
      // Upsert Logic (Create if missing)
      const check = await pool.query('SELECT id FROM interviews WHERE bot_id = $1', [botId]);
      if (check.rows.length === 0) {
        await pool.query(
          'INSERT INTO interviews (bot_id, status, meeting_url) VALUES ($1, $2, $3)',
          [botId, 'processing', 'Manual Recovery']
        );
      } else {
        await pool.query('UPDATE interviews SET status = $1 WHERE bot_id = $2', ['processing', botId]);
      }

      // Trigger Gemini
      analyzeInterview(botId, fullTranscript);

    } catch (err) {
      console.error('❌ Processing Error:', err.message);
    }
  }
  res.sendStatus(200);
});

// 4. Analysis Logic using Gemini
async function analyzeInterview(botId, transcript) {
  console.log(`🧠 Sending transcript to Gemini...`);

  try {
    // 1. Use the working model we found
    const GEMINI_API_URL = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${process.env.GEMINI_API_KEY}`;

    const prompt = `
        You are a Senior Technical Recruiter. Analyze this transcript.
        Provide a structured evaluation with:
        1. Technical Proficiency (1-10)
        2. Communication Score (1-10)
        3. Key Strengths & Weaknesses
        4. Final Recommendation
        
        Transcript:
        ${transcript}
    `;

    const response = await axios.post(GEMINI_API_URL, {
      contents: [{ parts: [{ text: prompt }] }]
    });

    const aiText = response.data.candidates[0].content.parts[0].text;

    // 2. THE FIX: Wrap the text in an object so PostgreSQL accepts it as JSON
    const jsonResult = { report: aiText };

    // 3. Get Video URL
    const botDetails = await axios.get(`${RECALL_API_URL}${botId}/`, {
        headers: { 'Authorization': `Token ${RECALL_API_KEY}` }
    });
    const videoUrl = botDetails.data.video_url;

    // 4. Update DB
    await pool.query(
      'UPDATE interviews SET analysis_results = $1, recording_url = $2, status = $3, processed_at = NOW() WHERE bot_id = $4',
      [jsonResult, videoUrl, 'completed', botId]
    );

    console.log(`✨ Analysis saved to database for Bot ${botId}`);
  } catch (error) {
    console.error('Gemini Analysis Error:', error.response?.data || error.message);
  }
}

// 5. Fetch Interview Status and Results
app.get('/api/interview-status/:botId', async (req, res) => {
  const { botId } = req.params;

  try {
    const result = await pool.query(
      'SELECT status, analysis_results, recording_url FROM interviews WHERE bot_id = $1',
      [botId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Interview not found' });
    }

    res.json(result.rows[0]);
  } catch (err) {
    console.error('Error fetching status:', err.message);
    res.status(500).json({ error: 'Database error' });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`Server running at http://localhost:${PORT}`);
});
// 6. Get the most recent interview (For Dashboard Auto-Load)
app.get('/api/latest-interview', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT bot_id, status, analysis_results, recording_url FROM interviews ORDER BY id DESC LIMIT 1'
    );
    res.json(result.rows[0] || {});
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: 'Database error' });
  }
});