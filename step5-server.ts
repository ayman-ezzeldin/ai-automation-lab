import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import { z } from 'zod';

if (!process.env.GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY in .env!');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = 'gemini-3.5-flash-lite';
const EMBED_MODEL = 'gemini-embedding-2';
const PORT = Number(process.env.PORT ?? 3000);
const ORDERS_FILE = 'orders.json';
const POLICIES_FILE = 'store-policies.md';

// =========================================================================
// Helper: Retry بسيط لو سيرفر Gemini المجاني رجّع 503 أو 429
// =========================================================================
async function generateWithRetry(params: Parameters<typeof ai.models.generateContent>[0]) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      return await ai.models.generateContent(params);
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      if ((status === 503 || status === 429) && attempt < 3) {
        console.log(`[retry] Temporary ${status}, retrying (${attempt}/3) in 2s...`);
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }
  throw new Error('Failed after retries');
}

// =========================================================================
// 1) بيانات وذاكرة الشات (لكل عميل sessionId منفصل زي رقم الواتساب!)
// =========================================================================
const products = [
  { name: 'laptop', category: 'laptop', price: 35000, inStock: true },
  { name: 'iphone 16', category: 'mobile phone', price: 45000, inStock: true },
  { name: 'headphones', category: 'headphones audio', price: 2500, inStock: false },
];

type Order = {
  id: string;
  productName: string;
  price: number;
  customerName: string;
  phone: string;
  createdAt: string;
};

type ChatSession = {
  history: Content[];
  userMessages: string[];
};

const sessions = new Map<string, ChatSession>();

function getSession(sessionId: string): ChatSession {
  let session = sessions.get(sessionId);
  if (!session) {
    session = { history: [], userMessages: [] };
    sessions.set(sessionId, session);
  }
  return session;
}

function readOrders(): Order[] {
  if (!existsSync(ORDERS_FILE)) return [];
  return JSON.parse(readFileSync(ORDERS_FILE, 'utf8'));
}

function listProducts() {
  return { products };
}

// =========================================================================
// 1b) RAG خفيف لسياسات المتجر (store-policies.md + gemini-embedding-2)
// =========================================================================
type PolicyChunk = {
  title: string;
  text: string;
  vector: number[];
};

let cachedPolicyChunks: PolicyChunk[] | null = null;

function chunkMarkdown(content: string): string[] {
  return content
    .split(/^## /m)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `## ${part}`);
}

function cosineSimilarity(a: number[], b: number[]): number {
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

async function embedText(text: string): Promise<number[]> {
  const res = await ai.models.embedContent({ model: EMBED_MODEL, contents: text });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length === 0) {
    throw new Error('Empty embedding returned from Gemini');
  }
  return values;
}

async function loadPolicyChunks(): Promise<PolicyChunk[]> {
  if (cachedPolicyChunks) return cachedPolicyChunks;
  if (!existsSync(POLICIES_FILE)) return [];
  const chunks = chunkMarkdown(readFileSync(POLICIES_FILE, 'utf8'));
  cachedPolicyChunks = await Promise.all(
    chunks.map(async (text) => ({
      title: text.split('\n')[0].replace('## ', '').trim(),
      text,
      vector: await embedText(text),
    }))
  );
  console.log(`[RAG] Embedded and cached ${cachedPolicyChunks.length} policy chunks.`);
  return cachedPolicyChunks;
}

async function searchPolicies(query: string) {
  const chunks = await loadPolicyChunks();
  if (chunks.length === 0) {
    return { error: 'No store policies file found' };
  }
  const qVec = await embedText(query);
  const ranked = chunks
    .map((c) => ({
      title: c.title,
      score: Number(cosineSimilarity(qVec, c.vector).toFixed(4)),
      content: c.text,
    }))
    .sort((a, b) => b.score - a.score);

  return {
    topMatches: ranked.slice(0, 2),
  };
}

function getProductPrice(productName: string) {
  const query = productName.trim().toLowerCase();
  const matches = products.filter(
    (p) =>
      p.name.toLowerCase().includes(query) ||
      p.category.toLowerCase().includes(query)
  );
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) return { matches };

  // نرجّع الكتالوج الفعلي عشان الـ AI يعرف إن الماركة دي مش عندنا أصلاً ويقترح البدائل الحقيقية!
  return {
    error: 'Product not found in our store catalog',
    availableProducts: products,
  };
}

function createOrder(
  productName: string,
  customerName: string,
  phone: string,
  userMessagesText: string
) {
  const product = products.find((p) =>
    p.name.toLowerCase().includes(productName.toLowerCase())
  );
  if (!product) return { success: false, error: 'Product not found' };
  if (!product.inStock) return { success: false, error: `${product.name} is out of stock` };

  const cleanName = customerName.trim();
  const cleanPhone = phone.trim();
  const normalizedUserText = userMessagesText.toLowerCase();

  // Guardrail 1: الاسم لازم يكون مكتوب فعلاً من العميل
  const nameWords = cleanName.toLowerCase().split(/\s+/).filter((w) => w.length >= 2);
  const nameProvided =
    cleanName.length >= 2 &&
    nameWords.length > 0 &&
    nameWords.some((word) => normalizedUserText.includes(word));

  if (!nameProvided) {
    return {
      success: false,
      error: 'Missing real customerName. Do NOT invent a name. Ask the customer for their real name.',
    };
  }

  // Guardrail 2: رقم الموبايل لازم يكون مكتوب فعلاً من العميل
  const phoneDigits = cleanPhone.replace(/\D/g, '');
  const userDigits = userMessagesText.replace(/\D/g, '');
  if (phoneDigits.length < 8 || !userDigits.includes(phoneDigits)) {
    return {
      success: false,
      error: 'Missing real phone. Ask the customer for their phone number.',
    };
  }

  const existing = readOrders();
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

  // إرسال الأوردر تلقائياً إلى n8n لو N8N_ORDER_WEBHOOK_URL متعرّف في .env
  notifyN8nNewOrder(newOrder);

  return { success: true, order: newOrder };
}

// Fire-and-forget Webhook لـ n8n (عشان لو n8n مقفولة، الشات ميعطلش!)
function notifyN8nNewOrder(order: Order) {
  const webhookUrl = process.env.N8N_ORDER_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;

  fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'order.created', ...order }),
  })
    .then((res) => {
      console.log(`[n8n] Sent order ${order.id} -> HTTP ${res.status}`);
    })
    .catch((err: unknown) => {
      console.error(`[n8n] Failed to notify webhook for ${order.id}:`, err instanceof Error ? err.message : err);
    });
}

const chatTools: FunctionDeclaration[] = [
  {
    name: 'listProducts',
    description:
      'Returns ALL products, categories, prices, and stock status currently in the store catalog. Call this when the customer asks what products/categories/brands are available.',
    parameters: {
      type: Type.OBJECT,
      properties: {},
    },
  },
  {
    name: 'getProductPrice',
    description:
      'Checks the price and stock availability of a specific product or brand. Always call this or listProducts before mentioning any product, price, or availability.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: { type: Type.STRING, description: 'Product name, brand, or category in English, e.g. laptop, iphone 16, samsung, mobile' },
      },
      required: ['productName'],
    },
  },
  {
    name: 'searchPolicies',
    description:
      'Searches store policies (shipping, delivery fees/time, returns, refunds, warranty, payment methods, installments, working hours, branch address) using semantic RAG. Always call this before answering any policy question.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: {
          type: Type.STRING,
          description: 'The customer policy question in Arabic or English',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'createOrder',
    description:
      'Creates a customer order ONLY after the customer explicitly provides productName, customerName, and phone. NEVER invent a placeholder name or phone.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: { type: Type.STRING },
        customerName: { type: Type.STRING },
        phone: { type: Type.STRING },
      },
      required: ['productName', 'customerName', 'phone'],
    },
  },
];

const CHAT_SYSTEM_INSTRUCTION = `
You are a friendly sales assistant for an electronics store.
- Reply in the same language the customer uses (Egyptian Arabic if Arabic/Franco, English if English).
- Format replies in clean plain text (do NOT use **markdown** asterisks).
- Whenever the customer asks what products/brands/categories you have, call listProducts first.
- Whenever the customer asks about a specific product or brand (like Samsung, iPhone, laptop), call getProductPrice first.
- Whenever the customer asks about shipping, returns, refunds, warranty, payment, installments, working hours, or store address, call searchPolicies first and answer ONLY from its returned policy text.
- Before claiming we do NOT sell a category (like mobiles), check the actual catalog: if "iphone 16" has category "mobile phone", then we DO sell mobiles (specifically iPhone 16 only!).
- NEVER invent prices, stock status, or models we do not sell (e.g. do NOT ask for "Galaxy S24" or "A55" if Samsung is not in our catalog).
- If a requested brand/product is not in the catalog, clearly say we don't carry it and list the real available alternatives (noting if any item is out of stock).
- NEVER guess a customer name or phone number. Ask for the missing field.
- After createOrder succeeds, confirm order ID, product, price, name, and phone.
`.trim();

async function handleChat(sessionId: string, message: string) {
  const session = getSession(sessionId);
  session.history.push({ role: 'user', parts: [{ text: message }] });
  session.userMessages.push(message);

  const userMessagesText = session.userMessages.join(' ');
  const toolCalls: Array<{ name: string; args: unknown; result: unknown }> = [];

  for (let step = 0; step < 5; step++) {
    const response = await generateWithRetry({
      model: MODEL,
      contents: session.history,
      config: {
        systemInstruction: CHAT_SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations: chatTools }],
      },
    });

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) session.history.push(modelContent);

    const calls = response.functionCalls;
    if (!calls || calls.length === 0) {
      return { sessionId, reply: response.text ?? '', toolCalls };
    }

    const responseParts = await Promise.all(
      calls.map(async (call) => {
        const name = call.name ?? '';
        const args = (call.args ?? {}) as Record<string, unknown>;
        const result =
          name === 'listProducts'
            ? listProducts()
            : name === 'getProductPrice'
              ? getProductPrice(String(args.productName ?? ''))
              : name === 'searchPolicies'
                ? await searchPolicies(String(args.query ?? ''))
                : name === 'createOrder'
                  ? createOrder(
                      String(args.productName ?? ''),
                      String(args.customerName ?? ''),
                      String(args.phone ?? ''),
                      userMessagesText
                    )
                  : { error: `Unknown tool: ${name}` };

        toolCalls.push({ name, args, result });
        return { functionResponse: { name, response: { result } } };
      })
    );

    session.history.push({ role: 'user', parts: responseParts });
  }

  return { sessionId, reply: 'Could not complete request within tool loop limit.', toolCalls };
}

// =========================================================================
// 2) قارئ الفواتير (نص أو صورة/PDF) مع Zod والتحقق الحسابي
// =========================================================================
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

const InvoiceSchema = z.object({
  vendorName: z.string().min(1),
  vendorTaxId: z.string().nullable(),
  invoiceNumber: z.string().min(1),
  invoiceDate: z.string().min(1),
  currency: z.string().min(1),
  items: z
    .array(
      z.object({
        description: z.string().min(1),
        quantity: z.number().positive(),
        unitPrice: z.number().nonnegative(),
        lineTotal: z.number().nonnegative(),
      })
    )
    .min(1),
  subtotal: z.number().nonnegative(),
  vatAmount: z.number().nonnegative(),
  grandTotal: z.number().nonnegative(),
});

type Invoice = z.infer<typeof InvoiceSchema>;

const geminiInvoiceSchema = {
  type: Type.OBJECT,
  properties: {
    vendorName: { type: Type.STRING },
    vendorTaxId: { type: Type.STRING, nullable: true },
    invoiceNumber: { type: Type.STRING },
    invoiceDate: { type: Type.STRING, description: 'ISO format YYYY-MM-DD' },
    currency: { type: Type.STRING, description: 'e.g. EGP, SAR, USD, EUR' },
    items: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          description: { type: Type.STRING },
          quantity: { type: Type.NUMBER },
          unitPrice: { type: Type.NUMBER },
          lineTotal: { type: Type.NUMBER },
        },
        required: ['description', 'quantity', 'unitPrice', 'lineTotal'],
      },
    },
    subtotal: { type: Type.NUMBER },
    vatAmount: { type: Type.NUMBER },
    grandTotal: { type: Type.NUMBER },
  },
  required: [
    'vendorName',
    'invoiceNumber',
    'invoiceDate',
    'currency',
    'items',
    'subtotal',
    'vatAmount',
    'grandTotal',
  ],
};

function verifyInvoiceMath(invoice: Invoice) {
  const issues: string[] = [];
  const tolerance = 0.01;

  for (const item of invoice.items) {
    const expected = item.quantity * item.unitPrice;
    if (Math.abs(expected - item.lineTotal) > tolerance) {
      issues.push(`Line mismatch "${item.description}": ${item.quantity}*${item.unitPrice}=${expected}, got ${item.lineTotal}`);
    }
  }

  const itemsSum = invoice.items.reduce((sum, i) => sum + i.lineTotal, 0);
  if (Math.abs(itemsSum - invoice.subtotal) > tolerance) {
    issues.push(`Subtotal mismatch: items sum=${itemsSum}, subtotal=${invoice.subtotal}`);
  }

  const expectedTotal = invoice.subtotal + invoice.vatAmount;
  if (Math.abs(expectedTotal - invoice.grandTotal) > tolerance) {
    issues.push(`Grand total mismatch: ${invoice.subtotal}+${invoice.vatAmount}=${expectedTotal}, got ${invoice.grandTotal}`);
  }

  return { status: issues.length === 0 ? 'READY_TO_SYNC' : 'NEEDS_REVIEW', issues };
}

async function handleInvoice(body: { text?: string; filePath?: string; base64?: string; mimeType?: string }) {
  const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [];

  if (body.text) {
    parts.push({ text: `Extract invoice data accurately. Do NOT fix math errors:\n\n${body.text}` });
  } else if (body.filePath) {
    const fullPath = resolve(body.filePath);
    if (!existsSync(fullPath)) throw Object.assign(new Error(`File not found: ${body.filePath}`), { statusCode: 404 });
    const mimeType = MIME_TYPES[extname(fullPath).toLowerCase()];
    if (!mimeType) throw Object.assign(new Error('Unsupported file type'), { statusCode: 400 });
    parts.push({ inlineData: { mimeType, data: readFileSync(fullPath).toString('base64') } });
    parts.push({ text: 'Extract all invoice fields and line items accurately. Do NOT fix math errors.' });
  } else if (body.base64 && body.mimeType) {
    parts.push({ inlineData: { mimeType: body.mimeType, data: body.base64 } });
    parts.push({ text: 'Extract all invoice fields and line items accurately. Do NOT fix math errors.' });
  } else {
    throw Object.assign(
      new Error('Send either { text }, { filePath }, or { base64, mimeType }'),
      { statusCode: 400 }
    );
  }

  const response = await generateWithRetry({
    model: MODEL,
    contents: [{ role: 'user', parts }],
    config: {
      systemInstruction:
        'You are an accurate accounting OCR & data extractor supporting Arabic and English invoices. Copy numbers exactly as shown without guessing or fixing math errors.',
      responseMimeType: 'application/json',
      responseSchema: geminiInvoiceSchema,
    },
  });

  const parsed = JSON.parse(response.text ?? '');
  const validation = InvoiceSchema.safeParse(parsed);
  if (!validation.success) {
    return { status: 'INVALID_SCHEMA', issues: validation.error.issues, raw: parsed };
  }

  const invoice = validation.data;
  const math = verifyInvoiceMath(invoice);
  return { status: math.status, issues: math.issues, invoice };
}

// =========================================================================
// 3) دوال مساعدة لـ HTTP Server (بدون Express — node:http المدمجة في Node!)
// =========================================================================
function sendJson(res: ServerResponse, statusCode: number, data: unknown) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(data, null, 2));
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw ? JSON.parse(raw) : {};
}

const server = createServer(async (req, res) => {
  const method = req.method ?? 'GET';
  const url = (req.url ?? '/').split('?')[0];

  if (method === 'OPTIONS') {
    return sendJson(res, 204, {});
  }

  try {
    // واجهة الويب (Step 6): Chat + Invoice Split-Screen Reviewer
    if (method === 'GET' && (url === '/' || url === '/index.html')) {
      const htmlPath = resolve('public', 'index.html');
      if (!existsSync(htmlPath)) return sendJson(res, 404, { error: 'public/index.html not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(htmlPath));
      return;
    }

    // تقديم صور الفواتير التجريبية للعرض داخل الواجهة
    if (method === 'GET' && url.startsWith('/sample-invoices/')) {
      const fileName = url.replace('/sample-invoices/', '');
      if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\')) {
        return sendJson(res, 400, { error: 'Invalid file name' });
      }
      const imgPath = join(resolve('sample-invoices'), fileName);
      if (!existsSync(imgPath)) return sendJson(res, 404, { error: 'Sample invoice not found' });
      const mime = MIME_TYPES[extname(imgPath).toLowerCase()] ?? 'application/octet-stream';
      res.writeHead(200, { 'Content-Type': mime });
      res.end(readFileSync(imgPath));
      return;
    }

    if (method === 'GET' && url === '/health') {
      return sendJson(res, 200, {
        status: 'ok',
        model: MODEL,
        endpoints: ['GET /health', 'GET /api/orders', 'POST /api/chat', 'POST /api/invoice'],
      });
    }

    if (method === 'GET' && url === '/api/orders') {
      return sendJson(res, 200, { orders: readOrders() });
    }

    if (method === 'POST' && url === '/api/chat') {
      const body = await readJsonBody(req);
      const message = String(body.message ?? '').trim();
      const sessionId = String(body.sessionId ?? 'default').trim() || 'default';
      if (!message) return sendJson(res, 400, { error: 'message is required' });

      const result = await handleChat(sessionId, message);
      return sendJson(res, 200, result);
    }

    if (method === 'POST' && url === '/api/invoice') {
      const body = await readJsonBody(req);
      const result = await handleInvoice({
        text: typeof body.text === 'string' ? body.text : undefined,
        filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
        base64: typeof body.base64 === 'string' ? body.base64 : undefined,
        mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
      });
      return sendJson(res, 200, result);
    }

    return sendJson(res, 404, { error: `Route not found: ${method} ${url}` });
  } catch (err: unknown) {
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error(`[${method} ${url}] Error:`, message);
    return sendJson(res, statusCode, { error: message });
  }
});

server.listen(PORT, () => {
  console.log(`AI Automation API running at http://localhost:${PORT}`);
  console.log('Endpoints:');
  console.log('  GET  /health');
  console.log('  GET  /api/orders');
  console.log('  POST /api/chat     { "sessionId": "user1", "message": "..." }');
  console.log('  POST /api/invoice  { "filePath": "sample-invoices/invoice_ar_clean.jpg" }');
});
