// Vercel serverless entry point (used when the kiosk app is hosted on Vercel).
import { chatHandler } from "../lib/chat.js";

export const config = { maxDuration: 60 };
export default chatHandler;
