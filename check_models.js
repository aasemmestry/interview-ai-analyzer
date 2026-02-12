require('dotenv').config();
const axios = require('axios');

async function checkModels() {
  const key = process.env.GEMINI_API_KEY;
  const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${key}`;

  console.log("🔍 Checking available models for your API Key...");

  try {
    const response = await axios.get(url);
    const models = response.data.models;
    
    // Filter for models that support "generateContent" (chat)
    const chatModels = models.filter(m => m.supportedGenerationMethods.includes('generateContent'));

    if (chatModels.length === 0) {
        console.log("⚠️  No chat models found. Your API key might be invalid or restricted.");
    } else {
        console.log("✅  SUCCESS! Your API Key supports these models:");
        chatModels.forEach(m => console.log(`   👉 ${m.name.replace('models/', '')}`)); // clean name
    }

  } catch (error) {
    console.error("❌ Error:", error.response?.data || error.message);
  }
}

checkModels();