import 'dotenv/config';
import { existsSync, readFileSync } from 'node:fs';
import { Pool } from 'pg';
import { GoogleGenAI } from '@google/genai';

const DATABASE_URL =
  process.env.DATABASE_URL ?? 'postgres://lab:lab_password@localhost:5432/ai_lab';

export const pool = new Pool({ connectionString: DATABASE_URL });

const EMBED_MODEL = 'gemini-embedding-2';
const EMBEDDING_DIM = 3072; // مطابقة لأبعاد مخرجات gemini-embedding-2
const POLICIES_FILE = 'store-policies.md';

export type DbProduct = {
  id: number;
  name: string;
  category: string;
  price: number;
  in_stock: boolean;
};

export type DbOrder = {
  id: string;
  product_name: string;
  price: number;
  customer_name: string;
  phone: string;
  created_at: string;
};

function chunkMarkdown(content: string): string[] {
  return content
    .split(/^## /m)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `## ${part}`);
}

export async function embedText(ai: GoogleGenAI, text: string): Promise<number[]> {
  const res = await ai.models.embedContent({ model: EMBED_MODEL, contents: text });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length === 0) {
    throw new Error('Empty embedding returned from Gemini');
  }
  return values;
}

// تحويل Array أرقام لصيغة pgvector النصية: "[0.12,-0.04,...]"
export function toVectorLiteral(vec: number[]): string {
  return `[${vec.join(',')}]`;
}

// 1) إنشاء الإضافة (pgvector) والـ 4 جداول تلقائياً لو مش موجودة
export async function initDatabase() {
  await pool.query(`CREATE EXTENSION IF NOT EXISTS vector;`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS products (
      id SERIAL PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL,
      price INTEGER NOT NULL,
      in_stock BOOLEAN NOT NULL DEFAULT TRUE
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      product_name TEXT NOT NULL,
      price INTEGER NOT NULL,
      customer_name TEXT NOT NULL,
      phone TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS chat_messages (
      id SERIAL PRIMARY KEY,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content_json JSONB NOT NULL,
      raw_user_text TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
  `);

  await pool.query(`
    CREATE INDEX IF NOT EXISTS idx_chat_messages_session
    ON chat_messages (session_id, id);
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS policy_chunks (
      id SERIAL PRIMARY KEY,
      title TEXT NOT NULL UNIQUE,
      content TEXT NOT NULL,
      embedding vector(${EMBEDDING_DIM}) NOT NULL
    );
  `);
}

// 2) Seed أول مرة بس (لو جدول products أو policy_chunks فاضي)
export async function seedIfEmpty(ai: GoogleGenAI) {
  const prodCount = await pool.query<{ count: string }>('SELECT COUNT(*) FROM products;');
  if (Number(prodCount.rows[0].count) === 0) {
    const defaults = [
      { name: 'laptop', category: 'laptop', price: 35000, inStock: true },
      { name: 'iphone 16', category: 'mobile phone', price: 45000, inStock: true },
      { name: 'headphones', category: 'headphones audio', price: 2500, inStock: false },
    ];
    for (const p of defaults) {
      await pool.query(
        `INSERT INTO products (name, category, price, in_stock)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (name) DO NOTHING;`,
        [p.name, p.category, p.price, p.inStock]
      );
    }
    console.log('[DB] Seeded 3 default products.');
  }

  const policyCount = await pool.query<{ count: string }>('SELECT COUNT(*) FROM policy_chunks;');
  if (Number(policyCount.rows[0].count) === 0 && existsSync(POLICIES_FILE)) {
    const chunks = chunkMarkdown(readFileSync(POLICIES_FILE, 'utf8'));
    for (const text of chunks) {
      const title = text.split('\n')[0].replace('## ', '').trim();
      const vec = await embedText(ai, text);
      await pool.query(
        `INSERT INTO policy_chunks (title, content, embedding)
         VALUES ($1, $2, $3::vector)
         ON CONFLICT (title) DO UPDATE
           SET content = EXCLUDED.content,
               embedding = EXCLUDED.embedding;`,
        [title, text, toVectorLiteral(vec)]
      );
    }
    console.log(`[DB] Embedded & seeded ${chunks.length} policy chunks into pgvector.`);
  }
}

// تشغيل مباشر عبر: npm run step9:seed
if (process.argv[1]?.endsWith('step9-db.ts')) {
  (async () => {
    if (!process.env.GEMINI_API_KEY) {
      throw new Error('Missing GEMINI_API_KEY in .env');
    }
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    await initDatabase();
    await seedIfEmpty(ai);
    console.log('[DB] Database schema & seed ready!');
    await pool.end();
  })().catch((err) => {
    console.error('[DB] Error:', err);
    process.exit(1);
  });
}
