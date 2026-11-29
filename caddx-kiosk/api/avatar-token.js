// Vercel serverless entry point for the HeyGen LiveAvatar session token.
import { avatarTokenHandler } from "../lib/liveavatar.js";

export const config = { maxDuration: 20 };
export default avatarTokenHandler;
