import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { GoogleGenAI } from '@google/genai';

if (!process.env.GEMINI_API_KEY) {
  console.error('Missing GEMINI_API_KEY in .env!');
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const EMBED_MODEL = 'gemini-embedding-2';
const CHAT_MODEL = 'gemini-3.5-flash-lite';

// 1) تقطيع الملف لفقرات (Chunks) — كل قسم يبدأ بـ "## " يبقى Chunk لوحده
function chunkMarkdown(content: string): string[] {
  return content
    .split(/^## /m)
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => `## ${part}`);
}

// 2) تحويل أي نص لـ Vector (مصفوفة أرقام تمثل "معنى" النص)
async function embedText(text: string): Promise<number[]> {
  const res = await ai.models.embedContent({
    model: EMBED_MODEL,
    contents: text,
  });
  const values = res.embeddings?.[0]?.values;
  if (!values || values.length === 0) {
    throw new Error('Empty embedding returned from Gemini');
  }
  return values;
}

// 3) قياس مدى قرب المعنى بين سؤال العميل وكل فقرة (من -1 إلى 1)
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

async function main() {
  const question =
    process.argv.slice(2).join(' ').trim() ||
    'لو اشتريت جهاز وطلع فيه مشكلة وعاوز فلوسي تاني، أعمل إيه؟';

  // الخطوة A: قراءة وتقطيع ملف السياسات
  const raw = readFileSync('store-policies.md', 'utf8');
  const chunks = chunkMarkdown(raw);
  console.log(`1) Split store-policies.md into ${chunks.length} chunks.`);

  // الخطوة B: تحويل كل Chunk إلى Vector (في المشاريع الحقيقية بتتحفظ في PostgreSQL + pgvector)
  console.log(`2) Embedding chunks using ${EMBED_MODEL}...`);
  const chunkVectors = await Promise.all(
    chunks.map(async (text) => ({
      title: text.split('\n')[0].replace('## ', ''),
      text,
      vector: await embedText(text),
    }))
  );

  // الخطوة C: تحويل سؤال العميل لـ Vector
  console.log(`3) Embedding question: "${question}"`);
  const questionVector = await embedText(question);

  // الخطوة D: حساب التشابه واختيار أقرب فقرة (Top 1)
  const ranked = chunkVectors
    .map((item) => ({
      title: item.title,
      text: item.text,
      score: cosineSimilarity(questionVector, item.vector),
    }))
    .sort((a, b) => b.score - a.score);

  console.log('\n4) Similarity scores (higher = closer meaning):');
  for (const r of ranked) {
    console.log(`   ${r.score.toFixed(4)}  |  ${r.title}`);
  }

  const bestChunk = ranked[0];
  console.log(`\n5) Sending ONLY top chunk to ${CHAT_MODEL}...`);

  // الخطوة E: نبعت الفقرة المطلوبة بس لـ Gemini عشان يجاوب منها بدون هلوسة
  const answer = await ai.models.generateContent({
    model: CHAT_MODEL,
    contents: `السؤال: ${question}\n\nالسياسة المرجعية:\n${bestChunk.text}`,
    config: {
      systemInstruction:
        'أنت مساعد خدمة عملاء ودود تتحدث بالعامية المصرية. أجب على سؤال العميل اعتماداً فقط على السياسة المرجعية المرسلة لك، ولا تضف أي معلومات من عندك.',
    },
  });

  console.log('\n=== Final Answer ===');
  console.log(answer.text);
}

main().catch((err) => {
  console.error('Error:', err);
  process.exit(1);
});
