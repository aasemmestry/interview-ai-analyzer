require('dotenv').config();

const apiKey = process.env.GEMINI_API_KEY;
const url = `https://generativelanguage.googleapis.com/v1beta/models?key=${apiKey}`;

console.log("🔍 Querying Google API for available models...");

fetch(url)
  .then(res => res.json())
  .then(data => {
    if (data.error) {
      console.error("❌ API Error:", data.error.message);
    } else {
      console.log("\n✅ AVAILABLE MODELS FOR YOUR KEY:");
      const models = data.models || [];
      const generateModels = models.filter(m => m.supportedGenerationMethods.includes("generateContent"));
      
      generateModels.forEach(m => {
        console.log(`   - ${m.name.replace('models/', '')}`);
      });
      
      if (generateModels.length === 0) {
        console.log("⚠️ No generation models found. Check your API Key permissions.");
      }
    }
  })
  .catch(err => console.error("Network Error:", err));