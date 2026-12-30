import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { extname, join, resolve } from 'node:path';
import { GoogleGenAI, Type, type Content, type FunctionDeclaration } from '@google/genai';
import { z } from 'zod';
import {
  embedText,
  initDatabase,
  pool,
  seedIfEmpty,
  toVectorLiteral,
  type DbOrder,
  type DbProduct,
} from './step9-db.js';
import {
  isOdooConfigured,
  odooCreateCrmLead,
  odooCreateDraftVendorBill,
  odooSearchProducts,
} from './step10-odoo.js';

if (!process.env.GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY in .env!');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const MODEL = 'gemini-3.5-flash-lite';
const PORT = Number(process.env.PORT ?? 3000);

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
// 1) دوال PostgreSQL الحقيقية (بدل Arrays و orders.json و Map في الرام!)
// =========================================================================
function mapProduct(row: DbProduct) {
  return {
    id: row.id,
    name: row.name,
    category: row.category,
    price: row.price,
    inStock: row.in_stock,
  };
}

function mapOrder(row: DbOrder) {
  return {
    id: row.id,
    productName: row.product_name,
    price: row.price,
    customerName: row.customer_name,
    phone: row.phone,
    createdAt: row.created_at,
  };
}

async function listProducts() {
  if (isOdooConfigured()) {
    try {
      const odooProducts = await odooSearchProducts(50);
      return {
        source: 'odoo20',
        products: odooProducts.map((p) => ({
          id: p.id,
          name: p.name,
          category: 'odoo-catalog',
          price: p.list_price,
          inStock: true,
        })),
      };
    } catch (err) {
      console.error('[Odoo 20] Fallback to PostgreSQL for listProducts:', err instanceof Error ? err.message : err);
    }
  }
  const res = await pool.query<DbProduct>('SELECT id, name, category, price, in_stock FROM products ORDER BY id;');
  return { source: 'postgresql', products: res.rows.map(mapProduct) };
}

async function getProductPrice(productName: string) {
  const query = productName.trim().toLowerCase();

  if (isOdooConfigured()) {
    try {
      const allOdoo = await listProducts();
      const matches = allOdoo.products.filter((p) => p.name.toLowerCase().includes(query));
      if (matches.length === 1) return matches[0];
      if (matches.length > 1) return { source: 'odoo20', matches };
      return {
        error: 'Product not found in Odoo 20 catalog',
        availableProducts: allOdoo.products.slice(0, 15),
      };
    } catch (err) {
      console.error('[Odoo 20] Fallback to PostgreSQL for getProductPrice:', err instanceof Error ? err.message : err);
    }
  }

  const res = await pool.query<DbProduct>(
    `SELECT id, name, category, price, in_stock
     FROM products
     WHERE LOWER(name) LIKE $1 OR LOWER(category) LIKE $1
     ORDER BY id;`,
    [`%${query}%`]
  );

  if (res.rows.length === 1) return mapProduct(res.rows[0]);
  if (res.rows.length > 1) return { matches: res.rows.map(mapProduct) };

  const all = await listProducts();
  return {
    error: 'Product not found in our store catalog',
    availableProducts: all.products,
  };
}

// بحث RAG دلالي مباشر جوه PostgreSQL باستخدام pgvector (1 - cosine_distance)
async function searchPolicies(query: string) {
  const qVec = await embedText(ai, query);
  const res = await pool.query<{ title: string; content: string; score: number }>(
    `SELECT title, content, (1 - (embedding <=> $1::vector)) AS score
     FROM policy_chunks
     ORDER BY embedding <=> $1::vector
     LIMIT 2;`,
    [toVectorLiteral(qVec)]
  );

  return {
    topMatches: res.rows.map((r) => ({
      title: r.title,
      score: Number(Number(r.score).toFixed(4)),
      content: r.content,
    })),
  };
}

async function readOrders() {
  const res = await pool.query<DbOrder>(
    'SELECT id, product_name, price, customer_name, phone, created_at FROM orders ORDER BY created_at ASC;'
  );
  return res.rows.map(mapOrder);
}

// Fire-and-forget Webhook لـ n8n -> Telegram
function notifyN8nNewOrder(order: ReturnType<typeof mapOrder>) {
  const webhookUrl = process.env.N8N_ORDER_WEBHOOK_URL?.trim();
  if (!webhookUrl) return;

  fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'order.created', ...order }),
  })
    .then((res) => console.log(`[n8n] Sent order ${order.id} -> HTTP ${res.status}`))
    .catch((err: unknown) =>
      console.error(`[n8n] Failed to notify webhook for ${order.id}:`, err instanceof Error ? err.message : err)
    );
}

async function createOrder(
  productName: string,
  customerName: string,
  phone: string,
  userMessagesText: string
) {
  const query = productName.trim().toLowerCase();
  let matchedProduct: { name: string; price: number; inStock: boolean } | null = null;

  if (isOdooConfigured()) {
    try {
      const odooProducts = await odooSearchProducts(50);
      const found = odooProducts.find((p) => p.name.toLowerCase().includes(query));
      if (found) matchedProduct = { name: found.name, price: found.list_price, inStock: true };
    } catch (err) {
      console.error('[Odoo 20] Fallback to PostgreSQL for createOrder lookup:', err instanceof Error ? err.message : err);
    }
  }

  if (!matchedProduct) {
    const prodRes = await pool.query<DbProduct>(
      `SELECT id, name, category, price, in_stock
       FROM products
       WHERE LOWER(name) LIKE $1 OR LOWER(category) LIKE $1
       ORDER BY id
       LIMIT 1;`,
      [`%${query}%`]
    );
    const dbProd = prodRes.rows[0];
    if (dbProd) {
      matchedProduct = { name: dbProd.name, price: dbProd.price, inStock: dbProd.in_stock };
    }
  }

  if (!matchedProduct) return { success: false, error: 'Product not found' };
  if (!matchedProduct.inStock) return { success: false, error: `${matchedProduct.name} is out of stock` };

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

  const orderId = `ORD-${Date.now().toString().slice(-5)}`;
  const insertRes = await pool.query<DbOrder>(
    `INSERT INTO orders (id, product_name, price, customer_name, phone)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, product_name, price, customer_name, phone, created_at;`,
    [orderId, matchedProduct.name, matchedProduct.price, cleanName, cleanPhone]
  );

  const newOrder = mapOrder(insertRes.rows[0]);
  notifyN8nNewOrder(newOrder);
  if (isOdooConfigured()) {
    odooCreateCrmLead({
      orderId: newOrder.id,
      productName: newOrder.productName,
      price: newOrder.price,
      customerName: newOrder.customerName,
      phone: newOrder.phone,
    })
      .then((res) => console.log(`[Odoo 20] Created CRM Lead ${res.leadId} for order ${newOrder.id}`))
      .catch((err: unknown) =>
        console.error(`[Odoo 20] Failed to create CRM lead for ${newOrder.id}:`, err instanceof Error ? err.message : err)
      );
  }
  return { success: true, order: newOrder };
}

// =========================================================================
// 2) ذاكرة الشات المحفوظة في PostgreSQL (chat_messages) — تفضل بعد Restart!
// =========================================================================
async function loadSession(sessionId: string): Promise<{ history: Content[]; userMessages: string[] }> {
  const res = await pool.query<{ content_json: Content; raw_user_text: string | null }>(
    `SELECT content_json, raw_user_text
     FROM chat_messages
     WHERE session_id = $1
     ORDER BY id ASC;`,
    [sessionId]
  );
  return {
    history: res.rows.map((r) => r.content_json),
    userMessages: res.rows.map((r) => r.raw_user_text).filter((t): t is string => Boolean(t)),
  };
}

async function saveMessage(
  sessionId: string,
  role: string,
  content: Content,
  rawUserText?: string
) {
  await pool.query(
    `INSERT INTO chat_messages (session_id, role, content_json, raw_user_text)
     VALUES ($1, $2, $3::jsonb, $4);`,
    [sessionId, role, JSON.stringify(content), rawUserText ?? null]
  );
}

// =========================================================================
// 3) أدوات الشات وتعليمات الـ Agent
// =========================================================================
const chatTools: FunctionDeclaration[] = [
  {
    name: 'listProducts',
    description:
      'Returns ALL products, categories, prices, and stock status currently in the PostgreSQL store catalog. Call this when the customer asks what products/categories/brands are available.',
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: 'getProductPrice',
    description:
      'Checks the price and stock availability of a specific product or brand. Always call this or listProducts before mentioning any product, price, or availability.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        productName: {
          type: Type.STRING,
          description: 'Product name, brand, or category in English, e.g. laptop, iphone 16, samsung, mobile',
        },
      },
      required: ['productName'],
    },
  },
  {
    name: 'searchPolicies',
    description:
      'Searches store policies (shipping, delivery fees/time, returns, refunds, warranty, payment methods, installments, working hours, branch address) using pgvector semantic RAG. Always call this before answering any policy question.',
    parameters: {
      type: Type.OBJECT,
      properties: {
        query: { type: Type.STRING, description: 'The customer policy question in Arabic or English' },
      },
      required: ['query'],
    },
  },
  {
    name: 'createOrder',
    description:
      'Creates a customer order in PostgreSQL ONLY after the customer explicitly provides productName, customerName, and phone. NEVER invent a placeholder name or phone.',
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
  const { history, userMessages } = await loadSession(sessionId);

  const userTurn: Content = { role: 'user', parts: [{ text: message }] };
  history.push(userTurn);
  userMessages.push(message);
  await saveMessage(sessionId, 'user', userTurn, message);

  const userMessagesText = userMessages.join(' ');
  const toolCalls: Array<{ name: string; args: unknown; result: unknown }> = [];

  for (let step = 0; step < 5; step++) {
    const response = await generateWithRetry({
      model: MODEL,
      contents: history,
      config: {
        systemInstruction: CHAT_SYSTEM_INSTRUCTION,
        tools: [{ functionDeclarations: chatTools }],
      },
    });

    const modelContent = response.candidates?.[0]?.content;
    if (modelContent) {
      history.push(modelContent);
      await saveMessage(sessionId, 'model', modelContent);
    }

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
            ? await listProducts()
            : name === 'getProductPrice'
              ? await getProductPrice(String(args.productName ?? ''))
              : name === 'searchPolicies'
                ? await searchPolicies(String(args.query ?? ''))
                : name === 'createOrder'
                  ? await createOrder(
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

    const toolTurn: Content = { role: 'user', parts: responseParts };
    history.push(toolTurn);
    await saveMessage(sessionId, 'tool', toolTurn);
  }

  return { sessionId, reply: 'Could not complete request within tool loop limit.', toolCalls };
}

// =========================================================================
// 4) قارئ الفواتير (نفس منطق Step 4/5 مع Zod والتحقق الحسابي)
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
// 5) HTTP Server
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

  if (method === 'OPTIONS') return sendJson(res, 204, {});

  try {
    if (method === 'GET' && (url === '/' || url === '/index.html')) {
      const htmlPath = resolve('public', 'index.html');
      if (!existsSync(htmlPath)) return sendJson(res, 404, { error: 'public/index.html not found' });
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(readFileSync(htmlPath));
      return;
    }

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
      const dbOk = await pool.query('SELECT 1;');
      return sendJson(res, 200, {
        status: 'ok',
        storage: 'PostgreSQL + pgvector',
        dbConnected: dbOk.rowCount === 1,
        odooConfigured: isOdooConfigured(),
        model: MODEL,
      });
    }

    if (method === 'GET' && url === '/api/orders') {
      return sendJson(res, 200, { orders: await readOrders() });
    }

    if (method === 'GET' && url === '/api/products') {
      return sendJson(res, 200, await listProducts());
    }

    if (method === 'POST' && url === '/api/chat') {
      const body = await readJsonBody(req);
      const message = String(body.message ?? '').trim();
      const sessionId = String(body.sessionId ?? 'default').trim() || 'default';
      if (!message) return sendJson(res, 400, { error: 'message is required' });
      return sendJson(res, 200, await handleChat(sessionId, message));
    }

    if (method === 'POST' && url === '/api/odoo/sync-invoice') {
      const body = await readJsonBody(req);
      const parsed = InvoiceSchema.safeParse(body.invoice);
      if (!parsed.success) {
        return sendJson(res, 400, { error: 'Invalid invoice payload', issues: parsed.error.issues });
      }
      const result = await odooCreateDraftVendorBill(parsed.data);
      return sendJson(res, 200, { success: true, ...result });
    }

    if (method === 'POST' && url === '/api/invoice') {
      const body = await readJsonBody(req);
      return sendJson(
        res,
        200,
        await handleInvoice({
          text: typeof body.text === 'string' ? body.text : undefined,
          filePath: typeof body.filePath === 'string' ? body.filePath : undefined,
          base64: typeof body.base64 === 'string' ? body.base64 : undefined,
          mimeType: typeof body.mimeType === 'string' ? body.mimeType : undefined,
        })
      );
    }

    return sendJson(res, 404, { error: `Route not found: ${method} ${url}` });
  } catch (err: unknown) {
    const statusCode = (err as { statusCode?: number })?.statusCode ?? 500;
    const message = err instanceof Error ? err.message : 'Internal server error';
    console.error(`[${method} ${url}] Error:`, message);
    return sendJson(res, statusCode, { error: message });
  }
});

async function start() {
  await initDatabase();
  await seedIfEmpty(ai);
  server.listen(PORT, () => {
    console.log(`Step 9 AI Automation API (PostgreSQL + pgvector) running at http://localhost:${PORT}`);
    console.log('Endpoints: GET /health | GET /api/products | GET /api/orders | POST /api/chat | POST /api/invoice');
  });
}

start().catch((err) => {
  console.error('Startup error:', err);
  process.exit(1);
});
