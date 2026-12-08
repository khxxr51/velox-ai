// Text-to-image has no provider connected right now. This endpoint stays in place as the single
// stable contract for the client and the next image engine: POST { prompt } -> { image }.
// Until a provider is wired, every request answers 503 with a user-facing notice.

type HandlerRequest = {
  method?: string;
};

type HandlerResponse = {
  status: (code: number) => HandlerResponse;
  json: (body: unknown) => unknown;
  setHeader?: (name: string, value: string) => unknown;
};

export default async function handler(req: HandlerRequest, res: HandlerResponse) {
  if (req.method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  return res.status(503).json({
    error: 'ميزة توليد الصور قيد التحديث حالياً. ستعود قريباً بمحرك صور جديد.',
  });
}
