require('dotenv').config();
const axios = require('axios');

const BOT_ID = 'f5f4b5dc-516b-4793-92f5-d449da5d55e9'; // Your specific bot ID
const API_KEY = process.env.RECALL_API_KEY;

async function inspectTranscript() {
  console.log(`🔍 Inspecting Bot: ${BOT_ID}...`);

  try {
    // Try the standard Tokyo V2 Endpoint
    const url = `https://ap-northeast-1.recall.ai/api/v1/transcript/?bot_id=${BOT_ID}`;
    
    const response = await axios.get(url, {
      headers: { 'Authorization': `Token ${API_KEY}` }
    });

    console.log("\n✅ CONNECTION SUCCESSFUL!");
    console.log("------------------------------------------------");
    
    // Check if it's an array or object
    const data = response.data;
    if (Array.isArray(data)) {
        console.log("Type: Array");
        console.log("First Item RAW:", JSON.stringify(data[0], null, 2));
    } else {
        console.log("Type: Object");
        console.log("Root Keys:", Object.keys(data));
        if (data.transcript) {
            console.log("Found 'transcript' key. First Item:", JSON.stringify(data.transcript[0], null, 2));
        } else if (data.results) {
            console.log("Found 'results' key. First Item:", JSON.stringify(data.results[0], null, 2));
        } else {
            console.log("RAW DATA DUMP (First 500 chars):", JSON.stringify(data).substring(0, 500));
        }
    }
    console.log("------------------------------------------------");

  } catch (error) {
    console.error("❌ Error:", error.response?.data || error.message);
  }
}

inspectTranscript();