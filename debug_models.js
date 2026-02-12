require('dotenv').config();
const axios = require('axios');

async function listMyModels() {
    console.log("🔍 Checking your API Key permissions...");
    const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${process.env.GEMINI_API_KEY}`;
    
    try {
        const response = await axios.get(url);
        console.log("✅ Connection Successful! Your available models are:");
        response.data.models.forEach(m => {
            console.log(` - ${m.name} (Supports: ${m.supportedGenerationMethods.join(', ')})`);
        });
    } catch (err) {
        console.error("❌ Failed to fetch models. Check your API Key in .env");
        console.error("Error Detail:", err.response?.data || err.message);
    }
}

listMyModels();