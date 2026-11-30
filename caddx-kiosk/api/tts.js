// Vercel entry: ElevenLabs text-to-speech (CaddX's voice).
import { ttsHandler } from "../lib/voice.js";
export const config = { maxDuration: 30 };
export default ttsHandler;
