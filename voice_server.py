from fastapi import FastAPI
from TTS.api import TTS
import torch
import os
import uvicorn

app = FastAPI()

# Force CPU for initial stability on your MacBook
device = "cpu" 
print("Wait... Loading the Human Voice Model (this takes a minute the first time)...")
tts = TTS("tts_models/multilingual/multi-dataset/xtts_v2").to(device)

@app.post("/generate-voice")
async def generate_voice(data: dict):
    text = data.get("text")
    # Using a unique name so files don't overwrite during testing
    output_path = "output_voice.wav"
    
    if not os.path.exists("ref.wav"):
        return {"error": "Missing ref.wav file! Please record a 6s clip and save it as ref.wav in this folder."}

    tts.tts_to_file(
        text=text,
        file_path=output_path,
        speaker_wav="ref.wav", 
        language="en"
    )
    return {"audio_url": f"http://localhost:8000/download/{output_path}"}

# This part allows the browser to actually play the file
from fastapi.responses import FileResponse
@app.get("/download/{file_name}")
async def download_file(file_name: str):
    return FileResponse(file_name)

if __name__ == "__main__":
    uvicorn.run(app, host="0.0.0.0", port=8000)