// Vercel function: every /api/* request is rewritten here (see vercel.json).
import { handle } from '../server/api.js';
export const config = { maxDuration: 15 };
export default function handler(req, res) { return handle(req, res); }
