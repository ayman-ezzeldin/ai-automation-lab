import 'dotenv/config';

const ODOO_URL = (process.env.ODOO_URL ?? 'http://localhost:8069').replace(/\/$/, '');
const ODOO_DB = process.env.ODOO_DB?.trim() ?? '';
const ODOO_API_KEY = process.env.ODOO_API_KEY?.trim() ?? '';

export function isOdooConfigured(): boolean {
  return Boolean(ODOO_URL && ODOO_DB && ODOO_API_KEY);
}

// عميل عام لـ Odoo 20 External JSON-2 API: POST /json/2/<model>/<method>
export async function callOdooJson2<T = unknown>(
  model: string,
  method: string,
  body: Record<string, unknown> = {}
): Promise<T> {
  if (!isOdooConfigured()) {
    throw new Error('Odoo is not configured. Set ODOO_URL, ODOO_DB, and ODOO_API_KEY in .env');
  }

  const res = await fetch(`${ODOO_URL}/json/2/${model}/${method}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${ODOO_API_KEY}`,
      'X-Odoo-Database': ODOO_DB,
    },
    body: JSON.stringify(body),
  });

  const text = await res.text();
  if (!res.ok) {
    throw new Error(`Odoo JSON-2 error (${res.status} on ${model}/${method}): ${text}`);
  }
  return (text ? JSON.parse(text) : null) as T;
}

// 1) قراءة المنتجات والأسعار من Odoo
export async function odooSearchProducts(limit = 20) {
  return callOdooJson2<
    Array<{ id: number; name: string; list_price: number; qty_available?: number }>
  >('product.template', 'search_read', {
    domain: [['sale_ok', '=', true]],
    fields: ['id', 'name', 'list_price', 'qty_available'],
    limit,
  });
}

// 2) إنشاء Lead في Odoo CRM عند تأكيد أوردر من الشات
export async function odooCreateCrmLead(input: {
  orderId: string;
  productName: string;
  price: number;
  customerName: string;
  phone: string;
}) {
  const created = await callOdooJson2<number[]>('crm.lead', 'create', {
    vals_list: [
      {
        name: `[AI Chat] ${input.orderId} - ${input.productName}`,
        contact_name: input.customerName,
        phone: input.phone,
        expected_revenue: input.price,
        description: `Order created via AI Sales Chat\nOrder ID: ${input.orderId}\nProduct: ${input.productName}\nPrice: ${input.price} EGP`,
      },
    ],
  });
  const leadId = Array.isArray(created) ? created[0] : (created as unknown as number);
  return { leadId };
}

// 3) البحث عن المورد أو إنشاؤه + إنشاء فاتورة مورد مسودة (Draft Vendor Bill) في account.move
export async function odooCreateDraftVendorBill(invoice: {
  vendorName: string;
  vendorTaxId?: string | null;
  invoiceNumber: string;
  invoiceDate: string;
  items: Array<{ description: string; quantity: number; unitPrice: number }>;
}) {
  // ابحث عن المورد بالاسم
  const partners = await callOdooJson2<Array<{ id: number; name: string }>>(
    'res.partner',
    'search_read',
    {
      domain: [['name', 'ilike', invoice.vendorName]],
      fields: ['id', 'name'],
      limit: 1,
    }
  );

  let partnerId: number;
  if (partners.length > 0) {
    partnerId = partners[0].id;
  } else {
    const created = await callOdooJson2<number[]>('res.partner', 'create', {
      vals_list: [
        {
          name: invoice.vendorName,
          vat: invoice.vendorTaxId ?? undefined,
          supplier_rank: 1,
        },
      ],
    });
    partnerId = Array.isArray(created) ? created[0] : (created as unknown as number);
  }

  // إنشاء Draft Vendor Bill (move_type: 'in_invoice') مع البنود
  const invoiceLines = invoice.items.map((item) => [
    0,
    0,
    {
      name: item.description,
      quantity: item.quantity,
      price_unit: item.unitPrice,
    },
  ]);

  const createdBill = await callOdooJson2<number[]>('account.move', 'create', {
    vals_list: [
      {
        move_type: 'in_invoice',
        partner_id: partnerId,
        ref: invoice.invoiceNumber,
        invoice_date: invoice.invoiceDate,
        invoice_line_ids: invoiceLines,
      },
    ],
  });

  const billId = Array.isArray(createdBill) ? createdBill[0] : (createdBill as unknown as number);
  return { partnerId, billId };
}

// اختبار سريع مباشر: npm run step10:test
if (process.argv[1]?.endsWith('step10-odoo.ts')) {
  (async () => {
    if (!isOdooConfigured()) {
      console.error('Set ODOO_URL, ODOO_DB, and ODOO_API_KEY in .env first!');
      process.exit(1);
    }
    const products = await odooSearchProducts(10);
    console.log(`[Odoo 20] Connected! Found ${products.length} saleable products:`);
    console.log(products);
  })().catch((err) => {
    console.error('[Odoo 20] Error:', err);
    process.exit(1);
  });
}
