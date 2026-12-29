import 'dotenv/config';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { stdin as input, stdout as output } from 'node:process';
import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';

// 1) الداتا الوهمية للمنتجات (بديل الداتابيز دلوقتي)
const products = [
  { name: 'laptop', price: 35000, inStock: true },
  { name: 'iphone 16', price: 45000, inStock: true },
  { name: 'headphones', price: 2500, inStock: false },
];

type Order = {
  id: string;
  productName: string;
  price: number;
  customerName: string;
  phone: string;
  createdAt: string;
};

const ORDERS_FILE = 'orders.json';
const CHAT_LOG_FILE = 'chat-log.txt';

// دالة القراءة: تجيب سعر وتوفر منتج
function getProductPrice(productName: string) {
  const found = products.find((p) =>
    p.name.toLowerCase().includes(productName.toLowerCase())
  );
  return found ?? { error: 'Product not found / المنتج غير موجود' };
}

// دالة الإجراء: تسجّل طلب شراء حقيقي في ملف orders.json (مع Guardrails في الكود!)
function createOrder(
  productName: string,
  customerName: string,
  phone: string,
  userMessagesText: string
) {
  const product = products.find((p) =>
    p.name.toLowerCase().includes(productName.toLowerCase())
  );

  if (!product) {
    return { success: false, error: 'Product not found / المنتج غير موجود' };
  }
  if (!product.inStock) {
    return { success: false, error: `${product.name} is currently out of stock / المنتج غير متوفر حالياً` };
  }

  const cleanName = customerName.trim();
  const cleanPhone = phone.trim();
  const normalizedUserText = userMessagesText.toLowerCase();

  // Guardrail 1: نتأكد إن الاسم فعلاً مكتوب من العميل نفسه مش متخمّن من الـ AI!
  const nameWords = cleanName.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const nameProvidedByUser =
    cleanName.length >= 2 &&
    nameWords.length > 0 &&
    nameWords.some((word) => normalizedUserText.includes(word));

  if (!nameProvidedByUser) {
    return {
      success: false,
      error:
        'Missing real customerName: the customer did NOT mention their name yet. Do NOT invent a name. Ask the customer for their real name.',
    };
  }

  // Guardrail 2: نتأكد إن رقم الموبايل فعلاً اتكتب من العميل
  const phoneDigits = cleanPhone.replace(/\D/g, '');
  const userDigits = userMessagesText.replace(/\D/g, '');
  if (phoneDigits.length < 8 || !userDigits.includes(phoneDigits)) {
    return {
      success: false,
      error:
        'Missing real phone: the customer did NOT provide a valid phone number yet. Ask the customer for their phone number.',
    };
  }

  const existing: Order[] = existsSync(ORDERS_FILE)
    ? JSON.parse(readFileSync(ORDERS_FILE, 'utf8'))
    : [];

  const newOrder: Order = {
    id: `ORD-${Date.now().toString().slice(-5)}`,
    productName: product.name,
    price: product.price,
    customerName: cleanName,
    phone: cleanPhone,
    createdAt: new Date().toISOString(),
  };

  existing.push(newOrder);
  writeFileSync(ORDERS_FILE, JSON.stringify(existing, null, 2), 'utf8');

  return { success: true, order: newOrder };
}

// 2) وصف الأدوات (Tools) لـ Gemini
const tools: FunctionDeclaration[] = [
  {
    name: 'getProductPrice',
    description:
      'Checks the price and stock availability of a product. Always call this before mentioning any price or availability.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: {
          type: Type.STRING,
          description: 'Product name in English, e.g. laptop, iphone 16, headphones',
        },
      },
      required: ['productName'],
    },
  },
  {
    name: 'createOrder',
    description:
      'Creates and saves a customer order ONLY after the customer explicitly provides productName, customerName, and phone. NEVER guess or invent a placeholder name (like Mohamed, Ahmed, John) or phone number. If any field is missing, ask the customer first.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: {
          type: Type.STRING,
          description: 'Product name in English, e.g. laptop or iphone 16',
        },
        customerName: {
          type: Type.STRING,
          description: 'Customer full name or first name',
        },
        phone: {
          type: Type.STRING,
          description: 'Customer phone number',
        },
      },
      required: ['productName', 'customerName', 'phone'],
    },
  },
];

// تنفيذ الأداة اللي طلبها Gemini
function executeTool(
  name: string,
  args: Record<string, unknown> | undefined,
  userMessagesText: string
) {
  if (name === 'getProductPrice') {
    return getProductPrice(String(args?.productName ?? ''));
  }
  if (name === 'createOrder') {
    return createOrder(
      String(args?.productName ?? ''),
      String(args?.customerName ?? ''),
      String(args?.phone ?? ''),
      userMessagesText
    );
  }
  return { error: `Unknown tool: ${name}` };
}

const SYSTEM_INSTRUCTION = `
You are a friendly sales assistant for an electronics store.
- Reply in the same language the customer uses (Egyptian Arabic if they write Arabic/Franco, English if they write English).
- NEVER invent prices or stock status. Always call getProductPrice first.
- To place an order, the customer MUST explicitly give you all 3: productName, customerName, and phone.
- NEVER guess, assume, or invent a customer name (e.g. Mohamed, Ahmed, John) or phone number if the customer didn't type it.
- If they give only the phone number without their name, ask specifically for their name. If they give only their name, ask specifically for their phone number.
- After createOrder succeeds, confirm the order ID, product, price, name, and phone.
`.trim();

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error('Missing GEMINI_API_KEY in .env!');
    process.exit(1);
  }

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const model = 'gemini-3.5-flash-lite';

  // 3) الذاكرة: هنا بنخزّن تاريخ المحادثة كله + نص رسائل العميل للتحقق
  const history: Content[] = [];
  const userMessages: string[] = [];

  writeFileSync(CHAT_LOG_FILE, `=== Step 2 Chat Log (${new Date().toISOString()}) ===\n\n`, 'utf8');

  const rl = createInterface({ input, output });
  console.log('=== Step 2: AI Sales Chat (type "exit" to quit) ===');
  console.log('Tip: In cmd.exe use English for readable text, or open chat-log.txt for Arabic.\n');

  while (true) {
    const userMessage = (await rl.question('You: ')).trim();
    if (!userMessage) continue;
    if (userMessage.toLowerCase() === 'exit') {
      console.log('Bye! Check orders.json and chat-log.txt.');
      break;
    }

    // نضيف رسالة المستخدم للذاكرة وملف اللوج
    history.push({ role: 'user', parts: [{ text: userMessage }] });
    userMessages.push(userMessage);
    appendFileSync(CHAT_LOG_FILE, `You: ${userMessage}\n`, 'utf8');

    // 4) Loop للتعامل مع الأدوات (ممكن يطلب أداة أو أكتر قبل ما يرد!)
    for (let step = 0; step < 5; step++) {
      const response = await ai.models.generateContent({
        model,
        contents: history,
        config: {
          systemInstruction: SYSTEM_INSTRUCTION,
          tools: [{ functionDeclarations: tools }],
        },
      });

      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) {
        // نحفظ رد الموديل الأصلي كما هو (عشان thoughtSignature في Gemini 3.x)
        history.push(modelContent);
      }

      const calls = response.functionCalls;
      if (!calls || calls.length === 0) {
        // مفيش أدوات مطلوبة -> ده الرد النهائي للعميل
        const reply = response.text ?? '';
        console.log(`AI: ${reply}\n`);
        appendFileSync(CHAT_LOG_FILE, `AI: ${reply}\n\n`, 'utf8');
        break;
      }

      // فيه أداة/أدوات مطلوبة -> ننفذها ونرجّع النتيجة للذاكرة
      const userMessagesText = userMessages.join(' ');
      const responseParts = calls.map((call) => {
        const result = executeTool(call.name ?? '', call.args, userMessagesText);
        console.log(`  [tool] ${call.name}(${JSON.stringify(call.args)}) -> ${JSON.stringify(result)}`);
        appendFileSync(
          CHAT_LOG_FILE,
          `  [tool] ${call.name}(${JSON.stringify(call.args)}) -> ${JSON.stringify(result)}\n`,
          'utf8'
        );
        return {
          functionResponse: {
            name: call.name,
            response: { result },
          },
        };
      });

      history.push({ role: 'user', parts: responseParts });
    }
  }

  rl.close();
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
