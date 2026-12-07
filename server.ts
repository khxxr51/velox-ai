import { GoogleGenAI, ThinkingLevel } from "@google/genai";
import dotenv from "dotenv";
import express from "express";
import type { Request, Response } from "express";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import type { ToolId } from "./src/types/studio.ts";
import chatHandler from "./api/chat.ts";
import hordeHandler from "./api/horde.ts";

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const MODEL_NAME = "gemini-4-hydrogen";

function getGeminiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("MISSING_API_KEY");
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        "User-Agent": "aistudio-build",
      },
    },
  });
}

function buildSystemInstruction(tool: ToolId, option: string): string {
  switch (tool) {
    case "summarizer": {
      const modeMap: Record<string, string> = {
        bullets:
          "قدّم ملخصاً مركّزاً يبدأ بجملة تمهيدية موجزة توضّح الفكرة المحورية، ثم اعرض أهم النقاط الرئيسية في قائمة نقطية واضحة ومختصرة دون حشو.",
        executive:
          "قدّم ملخصاً تنفيذياً احترافياً يتكوّن من: 1) الفكرة العامة في فقرة موجزة، 2) المحاور الأساسية في نقاط واضحة، 3) الاستنتاج أو الخلاصة النهائية.",
        action_items:
          "استخلص من النص أهم الأفكار القابلة للتطبيق، القرارات المتخذة، والخطوات العملية المقترحة في نقاط مرتّبة وواضحة.",
      };
      return `أنت خبير متخصص في تلخيص النصوص وتحليل المحتوى باللغة العربية الفصحى السلسة.
${modeMap[option] ?? modeMap.bullets}
- حافظ على الدقة والأمانة العلمية للمعلومات الواردة في النص فقط دون إضافة افتراضات غير موجودة.
- استخدم عناوين فرعية قصيرة وتنسيق Markdown نظيف يسهّل القراءة السريعة.
- إذا كان النص باللغة الإنجليزية، لخّصه باللغة العربية الواضحة ما لم يطلب المستخدم غير ذلك.`;
    }

    case "content": {
      const formatMap: Record<string, string> = {
        social_post:
          "اكتب 3 نماذج متنوعة وجاهزة للنشر على منصات التواصل الاجتماعي (منشور قصير لمنصة X، منشور تفاعلي لإنستغرام/فيسبوك، ومنشور مهني للينكدإن) بناءً على وصف المنتج، مع عناوين افتتاحية جاذبة ودعوة واضحة لاتخاذ إجراء (CTA) ووسوم (Hashtags) مناسبة.",
        ad_copy:
          "اكتب نسخة إعلانية تسويقية عالية الإقناع تتضمن: العنوان الرئيسي الجذاب، المشكلة والحل، أبرز المزايا والفوائد للعميل، وعبارة دعوة لاتخاذ إجراء (CTA) قوية، مع خيارين مختلفين في النبرة.",
        product_desc:
          "اكتب وصف منتج احترافي مهيأ للمتاجر الإلكترونية يتضمن: فقرة تقديمية مشوّقة، قائمة بأهم المواصفات والمزايا بلغة تركز على القيمة للعميل، ولمن يناسب هذا المنتج.",
      };
      return `أنت كاتب محتوى إبداعي وخبير تسويق رقمي باللغة العربية.
${formatMap[option] ?? formatMap.social_post}
- استخدم لغة عربية عصرية، جذابة، وخالية من المبالغات المصطنعة أو الحشو.
- نظّم النتيجة بعناوين واضحة باستخدام Markdown لتسهيل النسخ المباشر.`;
    }

    case "translator": {
      const transMap: Record<string, string> = {
        auto_translate:
          "تعرّف تلقائياً على لغة النص: إذا كان بالعربية فترجمه إلى إنجليزية احترافية طبيعية، وإذا كان بالإنجليزية فترجمه إلى عربية فصيحة سليمة، مع الحفاظ الدقيق على المعنى والسياق والنبرة. إذا كانت هناك مصطلحات مهمة أو تصحيح طفيف يُحسّن الصياغة، أضف قسماً موجزاً بعنوان 'ملاحظات لغوية'.",
        to_en:
          "ترجم النص التالي إلى اللغة الإنجليزية بأسلوب احترافي طبيعي وبليغ يحافظ على المعنى الدقيق والسياق، مع ذكر بديل أسلوبي واحد إذا لزم الأمر.",
        to_ar:
          "ترجم النص التالي إلى اللغة العربية الفصيحة السلسة بأسلوب احترافي دقيق يحافظ على روح النص الأصلي ومصطلحاته.",
        proofread:
          "دقّق النص التالي لغوياً ونحوياً وإملائياً وأسلوبياً. اعرض أولاً 'النص المصحح والمحسّن' كاملاً وجاهزاً للاستخدام، ثم اعرض قسماً بعنوان 'أبرز التصحيحات والتحسينات' يوضح الأخطاء التي تم إصلاحها باختصار.",
      };
      return `أنت مترجم محترف ومدقق لغوي خبير في اللغتين العربية والإنجليزية.
${transMap[option] ?? transMap.auto_translate}
- التزم بالدقة اللغوية التامة وعلامات الترقيم السليمة.
- نسّق الإجابة بشكل مرتب وواضح باستخدام Markdown.`;
    }

    case "assistant":
    default: {
      const assistMap: Record<string, string> = {
        general:
          "أجب عن السؤال أو حل المشكلة بأسلوب منظم، عملي، ودقيق في خطوات واضحة.",
        code:
          "اكتب كوداً برمجياً نظيفاً وموثقاً وقابلاً للتنفيذ مباشرة، مع تحديد لغة البرمجة في كتل الكود (```language) وشرح مبسّط وواضح لآلية العمل وأهم الملاحظات.",
        plan:
          "رتّب الفكرة أو المشروع في خطة عمل واضحة تتضمن الأهداف، المراحل الرئيسية، والأولويات العملية.",
      };
      return `أنت مساعد ذكاء اصطناعي شامل ومحترف، تتقن التحليل وحل المشكلات والبرمجة باللغة العربية.
${assistMap[option] ?? assistMap.general}
- قدّم إجابة مباشرة وعميقة ومنسقة بعناوين ونقاط واضحة.
- عند كتابة أكواد برمجية، ضعها داخل كتل Markdown محددة باللغة البرمجية، واكتب الشرح بالعربية الواضحة.`;
    }
  }
}

function mapGeminiError(error: unknown): { status: number; message: string } {
  const rawMessage = error instanceof Error ? error.message : String(error);

  if (rawMessage === "MISSING_API_KEY") {
    return {
      status: 500,
      message:
        "مفتاح Gemini API غير مهيأ في بيئة التشغيل. يرجى التحقق من إعدادات المفاتيح (Secrets).",
    };
  }

  if (
    rawMessage.includes("API_KEY_INVALID") ||
    rawMessage.includes("PERMISSION_DENIED") ||
    rawMessage.includes("403") ||
    rawMessage.includes("401")
  ) {
    return {
      status: 403,
      message:
        "تعذّر التحقق من صلاحية مفتاح API. يرجى التأكد من صحة المفتاح في لوحة الإعدادات (Settings > Secrets).",
    };
  }

  if (rawMessage.includes("RESOURCE_EXHAUSTED") || rawMessage.includes("429")) {
    return {
      status: 429,
      message:
        "تم تجاوز حد الطلبات المسموح به حالياً. يرجى الانتظار قليلاً ثم المحاولة مرة أخرى.",
    };
  }

  if (rawMessage.includes("NOT_FOUND") || rawMessage.includes("404")) {
    return {
      status: 404,
      message:
        "تعذّر الوصول إلى نموذج الذكاء الاصطناعي المحدد. يرجى المحاولة لاحقاً.",
    };
  }

  return {
    status: 500,
    message: `حدث خطأ أثناء المعالجة: ${rawMessage}`,
  };
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: "25mb" }));

  app.get("/api/health", (_req: Request, res: Response) => {
    res.json({ ok: true, model: MODEL_NAME });
  });

  app.all("/api/chat", (req: Request, res: Response) => {
    void chatHandler(req, res);
  });

  app.all("/api/horde", (req: Request, res: Response) => {
    void hordeHandler(req, res);
  });

  app.post("/api/generate", async (req: Request, res: Response) => {
    const { tool, input, option } = req.body as {
      tool?: ToolId;
      input?: string;
      option?: string;
    };

    const validTools: ToolId[] = ["summarizer", "content", "translator", "assistant"];
    if (!tool || !validTools.includes(tool)) {
      res.status(400).json({ error: "يرجى اختيار أداة صالحة من الأدوات الأربعة." });
      return;
    }

    const trimmedInput = typeof input === "string" ? input.trim() : "";
    if (!trimmedInput) {
      res.status(400).json({ error: "يرجى كتابة النص أو الطلب قبل التوليد." });
      return;
    }

    if (trimmedInput.length > 30000) {
      res.status(400).json({ error: "النص المدخل طويل جداً. الحد الأقصى هو 30,000 حرف." });
      return;
    }

    try {
      const ai = getGeminiClient();
      const systemInstruction = buildSystemInstruction(tool, option ?? "");

      const thinkingLevel =
        tool === "assistant" ? ThinkingLevel.MEDIUM : ThinkingLevel.LOW;

      const stream = await ai.models.generateContentStream({
        model: MODEL_NAME,
        contents: trimmedInput,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel },
        },
      });

      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.flushHeaders?.();

      let aborted = false;
      req.on("close", () => {
        aborted = true;
      });

      for await (const chunk of stream) {
        if (aborted) break;
        const text = chunk.text;
        if (text) {
          res.write(`data: ${JSON.stringify({ text })}\n\n`);
        }
      }

      if (!aborted) {
        res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
        res.end();
      }
    } catch (error) {
      const mapped = mapGeminiError(error);
      if (!res.headersSent) {
        res.status(mapped.status).json({ error: mapped.message });
      } else {
        res.write(`data: ${JSON.stringify({ error: mapped.message })}\n\n`);
        res.end();
      }
    }
  });

  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.use((_req: Request, res: Response) => {
      const indexFile = path.join(distDir, "index.html");
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send("Build not found");
      }
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server listening on http://localhost:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
