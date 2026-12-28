import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { GoogleGenAI, Type } from '@google/genai';

// 1) الداتا الوهمية بتاعتنا (بديل الداتابيز دلوقتي)
const products = [
  { name: 'laptop', price: 35000, inStock: true },
  { name: 'iphone 16', price: 45000, inStock: true },
  { name: 'headphones', price: 2500, inStock: false },
];

// الدالة العادية اللي بتدوّر في الـ Array
function getProductPrice(productName: string) {
  const found = products.find((p) =>
    p.name.toLowerCase().includes(productName.toLowerCase())
  );
  return found ?? { error: 'المنتج غير موجود' };
}

// 2) وصف الأداة عشان Gemini يفهم إمتى يطلبها
const getProductPriceTool = {
  name: 'getProductPrice',
  description: 'يبحث عن سعر منتج وتوفره في المتجر. استخدمها دائماً قبل ذكر أي سعر.',
  parameters: {
    type: Type.OBJECT,
    properties: {
      productName: {
        type: Type.STRING,
        description: 'اسم المنتج بالإنجليزية مثل laptop أو iphone 16 أو headphones',
      },
    },
    required: ['productName'],
  },
};

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error('من فضلك حط GEMINI_API_KEY جوه ملف .env الأول!');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY }); // نمرر المفتاح من .env مباشرة
  const model = 'gemini-3.5-flash-lite';
  const userQuestion = 'السلام عليكم، عندكم سماعات وبكام؟';

  // 3) الطلعة الأولى: نبعت السؤال + وصف الأداة
  const firstResponse = await ai.models.generateContent({
    model,
    contents: userQuestion,
    config: {
      systemInstruction:
        'أنت مساعد مبيعات ودود تتحدث بالعامية المصرية. إذا ذكر العميل أي منتج (مثل لابتوب أو آيفون أو سماعة)، استدعِ أداة getProductPrice فوراً قبل أي رد ولا تذكر أي سعر من عندك.',
      tools: [{ functionDeclarations: [getProductPriceTool] }],
    },
  });

  // نشوف هل Gemini طلب تشغيل أداة؟
  const call = firstResponse.functionCalls?.[0];
  if (!call) {
    console.log('Direct reply (check output.txt for Arabic):', firstResponse.text);
    writeFileSync('output.txt', `Direct reply:\n${firstResponse.text ?? ''}\n`, 'utf8');
    return;
  }

  console.log('1) Gemini requested tool:', call.name, call.args);

  // نشغّل الدالة عندنا إحنا
  const productName = String(call.args?.productName ?? '');
  const result = getProductPrice(productName);
  console.log('2) Local function result:', result);

  // 4) الطلعة التانية: نرجّع رد الموديل الأصلي (عشان يحتوي thoughtSignature) + نتيجة الدالة
  const modelContent = firstResponse.candidates?.[0]?.content;
  if (!modelContent) {
    throw new Error('Missing model content from firstResponse');
  }

  const finalResponse = await ai.models.generateContent({
    model,
    contents: [
      { role: 'user', parts: [{ text: userQuestion }] },
      modelContent,
      {
        role: 'user',
        parts: [
          {
            functionResponse: {
              name: call.name,
              response: { result },
            },
          },
        ],
      },
    ],
    config: {
      systemInstruction:
        'أنت مساعد مبيعات ودود تتحدث بالعامية المصرية. اعتمد فقط على النتيجة المرسلة لك.',
    },
  });

  const finalText = finalResponse.text ?? '';
  console.log('3) Final reply saved to output.txt ->', finalText);
  writeFileSync(
    'output.txt',
    `Question: ${userQuestion}\nTool called: ${call.name}(${JSON.stringify(call.args)})\nResult: ${JSON.stringify(result)}\n\nFinal Reply:\n${finalText}\n`,
    'utf8'
  );
}

main().catch((err) => {
  console.error('حدث خطأ:', err);
});
