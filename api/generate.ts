import { GoogleGenAI } from '@google/genai';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : (req.body || {});
    const { prompt, contents, text, input, message, query, model, systemInstruction } = body;
    const finalContents = contents || prompt || text || input || message || query || (typeof body === 'string' ? body : '');

    const response = await ai.models.generateContent({
      model: model || 'gemini-2.5-flash',
      contents: finalContents,
      config: systemInstruction ? { systemInstruction } : undefined,
    });
    return res.status(200).json({ text: response.text });
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Server error' });
  }
}
