import 'dotenv/config';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';

// 1) بنحدد مسار الملف من التيرمينال (مثلاً: npm run step4 -- sample-invoices/invoice_en_clean.png)
const inputArg = process.argv[2];
if (!inputArg) {
  console.error('Usage: npm run step4 -- <path-to-invoice-image-or-pdf>');
  console.error('Example: npm run step4 -- sample-invoices/invoice_en_clean.png');
  process.exit(1);
}

const filePath = resolve(inputArg);
if (!existsSync(filePath)) {
  console.error(`File not found: ${filePath}`);
  process.exit(1);
}

// تحديد نوع الملف (MIME Type) عشان Gemini يعرف يقراه
const MIME_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

const ext = extname(filePath).toLowerCase();
const mimeType = MIME_TYPES[ext];
if (!mimeType) {
  console.error(`Unsupported file type: ${ext}. Use .png, .jpg, .jpeg, .webp, or .pdf`);
  process.exit(1);
}

// 2) Zod Schema للتحقق من شكل وأنواع البيانات في TypeScript
const InvoiceItemSchema = z.object({
  description: z.string().min(1),
  quantity: z.number().positive(),
  unitPrice: z.number().nonnegative(),
  lineTotal: z.number().nonnegative(),
});

const InvoiceSchema = z.object({
  vendorName: z.string().min(1),
  vendorTaxId: z.string().nullable(),
  invoiceNumber: z.string().min(1),
  invoiceDate: z.string().min(1),
  currency: z.string().min(1),
  items: z.array(InvoiceItemSchema).min(1),
  subtotal: z.number().nonnegative(),
  vatAmount: z.number().nonnegative(),
  grandTotal: z.number().nonnegative(),
});

type Invoice = z.infer<typeof InvoiceSchema>;

// 3) نفس الـ Schema لـ Gemini عشان يرجّع JSON صارم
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

// 4) Guardrail حسابي (نفس منطق Step 3!)
function verifyInvoiceMath(invoice: Invoice) {
  const issues: string[] = [];
  const tolerance = 0.01;

  for (const item of invoice.items) {
    const expectedLine = item.quantity * item.unitPrice;
    if (Math.abs(expectedLine - item.lineTotal) > tolerance) {
      issues.push(
        `Line math mismatch for "${item.description}": ${item.quantity} * ${item.unitPrice} = ${expectedLine}, got ${item.lineTotal}`
      );
    }
  }

  const itemsSum = invoice.items.reduce((sum, item) => sum + item.lineTotal, 0);
  if (Math.abs(itemsSum - invoice.subtotal) > tolerance) {
    issues.push(`Subtotal mismatch: items sum = ${itemsSum}, subtotal = ${invoice.subtotal}`);
  }

  const expectedGrandTotal = invoice.subtotal + invoice.vatAmount;
  if (Math.abs(expectedGrandTotal - invoice.grandTotal) > tolerance) {
    issues.push(
      `Grand total mismatch: subtotal (${invoice.subtotal}) + VAT (${invoice.vatAmount}) = ${expectedGrandTotal}, got ${invoice.grandTotal}`
    );
  }

  return {
    status: issues.length === 0 ? 'READY_TO_SYNC' : 'NEEDS_REVIEW',
    issues,
  };
}

async function main() {
  if (!process.env.GEMINI_API_KEY) {
    console.error('Missing GEMINI_API_KEY in .env!');
    process.exit(1);
  }

  // 5) نحول ملف الصورة أو الـ PDF إلى Base64 عشان نبعته جوه inlineData
  const fileBase64 = readFileSync(filePath).toString('base64');

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const model = 'gemini-3.5-flash-lite';

  console.log(`1) Reading invoice file: ${inputArg} (${mimeType})`);

  // Retry بسيط لو سيرفر Gemini المجاني رجّع 503 (ضغط لحظي)
  let response;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [
              {
                inlineData: {
                  mimeType,
                  data: fileBase64,
                },
              },
              {
                text: 'Extract all invoice fields and line items from this document accurately. Do NOT fix math errors—copy numbers exactly as printed.',
              },
            ],
          },
        ],
        config: {
          systemInstruction:
            'You are an accurate accounting OCR & data extractor supporting Arabic and English invoices. Copy numbers exactly as printed on the document without guessing or fixing math errors.',
          responseMimeType: 'application/json',
          responseSchema: geminiInvoiceSchema,
        },
      });
      break;
    } catch (err: unknown) {
      const status = (err as { status?: number })?.status;
      if ((status === 503 || status === 429) && attempt < 3) {
        console.log(`   [retry] Temporary ${status}, retrying (${attempt}/3) in 2s...`);
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      throw err;
    }
  }
  if (!response) throw new Error('No response from Gemini after retries');

  const rawJsonText = response.text ?? '';
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJsonText);
  } catch {
    throw new Error(`Model did not return valid JSON:\n${rawJsonText}`);
  }

  // 6) Zod validation + Math check
  const validation = InvoiceSchema.safeParse(parsedJson);
  if (!validation.success) {
    console.error('2) Zod validation FAILED:', validation.error.format());
    writeFileSync(
      'invoice-vision-result.json',
      JSON.stringify({ file: inputArg, status: 'INVALID_SCHEMA', raw: parsedJson }, null, 2),
      'utf8'
    );
    process.exit(1);
  }

  const invoice = validation.data;
  console.log(`2) Zod PASSED: ${invoice.invoiceNumber} | ${invoice.grandTotal} ${invoice.currency}`);

  const mathCheck = verifyInvoiceMath(invoice);
  console.log(`3) Math verification: ${mathCheck.status}`);
  for (const issue of mathCheck.issues) {
    console.log('   -', issue);
  }

  const outputData = {
    file: inputArg,
    status: mathCheck.status,
    issues: mathCheck.issues,
    invoice,
  };

  writeFileSync('invoice-vision-result.json', JSON.stringify(outputData, null, 2), 'utf8');
  console.log('4) Saved result to invoice-vision-result.json');
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
