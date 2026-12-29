import 'dotenv/config';
import { writeFileSync } from 'node:fs';
import { GoogleGenAI, Type } from '@google/genai';
import { z } from 'zod';

// 1) نص فاتورة تجريبي به خطآن حسابيان متعمدان لاختبار الـ Guardrail:
//    - إجمالي الكيبورد: مكتوب 1200 (بينما 5 × 200 = 1000)
//    - الإجمالي النهائي: مكتوب 5900 (بينما 5000 + 700 = 5700)
//    غيّرهم إلى 1000 و5700 عشان تشوف النتيجة تتحول إلى READY_TO_SYNC!
const rawInvoiceText = `
فاتورة ضريبية - شركة النيل للتوريدات المكتبية
رقم الفاتورة: INV-2026-042
التاريخ: 2026-12-28
الرقم الضريبي للمورد: 123-456-789
العملة: EGP

الأصناف:
- عدد 2 شاشة Dell مقاس 24 بوصة، سعر الواحدة 2000 جنيه = 4000 جنيه
- عدد 5 كيبورد لاسلكي، سعر الواحد 200 جنيه = 1200 جنيه

الإجمالي قبل الضريبة: 5000 جنيه
ضريبة القيمة المضافة (14%): 700 جنيه
الإجمالي النهائي المطلوب سداده: 5900 جنيه
`;

// 2) الـ Schema اللي هنحقق بيها البيانات في كود TypeScript باستخدام Zod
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
  invoiceDate: z.string().min(1), // YYYY-MM-DD
  currency: z.string().min(1),
  items: z.array(InvoiceItemSchema).min(1),
  subtotal: z.number().nonnegative(),
  vatAmount: z.number().nonnegative(),
  grandTotal: z.number().nonnegative(),
});

type Invoice = z.infer<typeof InvoiceSchema>;

// 3) وصف نفس الـ Schema لـ Gemini عشان نجبره يرد JSON بالشكل ده بالظبط
const geminiInvoiceSchema = {
  type: Type.OBJECT,
  properties: {
    vendorName: { type: Type.STRING },
    vendorTaxId: { type: Type.STRING, nullable: true },
    invoiceNumber: { type: Type.STRING },
    invoiceDate: { type: Type.STRING, description: 'ISO format YYYY-MM-DD' },
    currency: { type: Type.STRING, description: 'e.g. EGP, SAR, USD' },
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

// 4) Guardrail حسابي: عمرنا ما نثق في حسابات الـ AI لوحدها!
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

  const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const model = 'gemini-3.5-flash-lite';

  console.log('1) Extracting structured JSON from messy invoice text...');

  const response = await ai.models.generateContent({
    model,
    contents: `Extract the invoice data from the following text:\n\n${rawInvoiceText}`,
    config: {
      systemInstruction:
        'You are an accurate accounting data extractor. Extract ONLY values explicitly written in the invoice. Do NOT fix math errors—copy the numbers exactly as shown.',
      responseMimeType: 'application/json',
      responseSchema: geminiInvoiceSchema,
    },
  });

  const rawJsonText = response.text ?? '';
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawJsonText);
  } catch {
    throw new Error(`Model did not return valid JSON:\n${rawJsonText}`);
  }

  // 5) نتحقق من أنواع وشكل البيانات بـ Zod
  const validation = InvoiceSchema.safeParse(parsedJson);
  if (!validation.success) {
    console.error('2) Zod validation FAILED:', validation.error.format());
    process.exit(1);
  }

  const invoice = validation.data;
  console.log('2) Zod validation PASSED! Invoice:', invoice.invoiceNumber, `(${invoice.grandTotal} ${invoice.currency})`);

  // 6) نتحقق حسابياً من الأرقام
  const mathCheck = verifyInvoiceMath(invoice);
  console.log(`3) Math verification status: ${mathCheck.status}`);
  if (mathCheck.issues.length > 0) {
    console.log('   Issues found:');
    for (const issue of mathCheck.issues) {
      console.log('   -', issue);
    }
  }

  const outputData = {
    status: mathCheck.status,
    issues: mathCheck.issues,
    invoice,
  };

  writeFileSync('invoice-result.json', JSON.stringify(outputData, null, 2), 'utf8');
  console.log('4) Saved clean result to invoice-result.json');
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
