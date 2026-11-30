// Vercel entry: ElevenLabs speech-to-text (what the guest said).
import { sttHandler } from "../lib/voice.js";
export const config = { maxDuration: 30 };
export default sttHandler;
