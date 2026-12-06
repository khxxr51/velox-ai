import { GoogleGenAI } from '@google/genai';

export default async function handler(req: any, res: any) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const { prompt, model, contents, systemInstruction } = req.body || {};
    const response = await ai.models.generateContent({
      model: model || 'gemini-2.5-flash',
      contents: contents || prompt,
      config: systemInstruction ? { systemInstruction } : undefined,
    });
    return res.status(200).json({ text: response.text });
  } catch (error: any) {
    return res.status(500).json({ error: error.message || 'Server error' });
  }
}
