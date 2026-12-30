# AI Automation Lab

Step-by-step hands-on lab for building AI Agents, Tool Calling, and Full-Stack Automation workflows using TypeScript and free-tier LLM APIs.

## Step 1: Gemini Tool Calling (Function Calling)

Demonstrates how a TypeScript backend connects a Gemini model (`gemini-3.5-flash-lite`) to a local product lookup function using Tool Calling — keeping the model grounded in real data instead of hallucinating prices.

### Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and add your free API key from [Google AI Studio](https://aistudio.google.com/apikey):
   ```env
   GEMINI_API_KEY=your_api_key_here
   ```
3. Run Step 1:
   ```bash
   npm run step1
   ```
   The Arabic response is printed to the console and saved in UTF-8 to `output.txt`.

## Step 2: Multi-Turn AI Sales Chat + Order Creation

Builds on Step 1 with two core agent concepts:

- **Conversation Memory (`history`)**: Keeps full multi-turn context so follow-up messages remember earlier products.
- **Action Tool (`createOrder`)**: Collects `productName`, `customerName`, and `phone`, validates stock, and persists orders to `orders.json`.
- **Chat Log**: Saves the full transcript (including Arabic replies and tool calls) in UTF-8 to `chat-log.txt`.

Run Step 2:
```bash
npm run step2
```
Type `exit` to quit.

## Step 3: Structured Output + Zod + Math Verification (Invoice Extractor)

Extracts strict JSON from messy Arabic/English invoice text using Gemini `responseSchema`, validates types with **Zod**, and verifies all line totals, subtotal, and VAT math in TypeScript before marking the invoice `READY_TO_SYNC` or `NEEDS_REVIEW`.

Run Step 3:
```bash
npm run step3
```
Output is saved to `invoice-result.json`.

## Step 4: Invoice Vision (Real Image / PDF Extraction)

Reads a real Arabic or English invoice image (`.png`, `.jpg`, `.jpeg`, `.webp`) or `.pdf` using Gemini Vision (`inlineData`), validates the extracted JSON with **Zod**, checks all math in TypeScript, and retries automatically on temporary `503`/`429` spikes.

Sample test invoices are included in `sample-invoices/`:
- `invoice_en_clean.jpg` — Clean English invoice (`READY_TO_SYNC`)
- `invoice_ar_clean.jpg` — Clean Arabic invoice (`READY_TO_SYNC`)
- `invoice_en_messy.jpg` — Tilted/shadowed phone photo with deliberate math errors (`NEEDS_REVIEW`)

Run Step 4:
```bash
npm run step4 -- sample-invoices/invoice_en_clean.jpg
npm run step4 -- sample-invoices/invoice_ar_clean.jpg
npm run step4 -- sample-invoices/invoice_en_messy.jpg
```
Output is saved to `invoice-vision-result.json`.

## Step 5: HTTP API Server (`node:http`)

Wraps both the AI Sales Chat Agent (with per-`sessionId` memory & guarded tools) and the Invoice Vision/Text Extractor (with Zod, math verification & retry) into a lightweight HTTP API on `http://localhost:3000`:

- `GET /health` — Server status & endpoint list
- `GET /api/orders` — List saved orders from `orders.json`
- `POST /api/chat` — `{ "sessionId": "user1", "message": "..." }`
- `POST /api/invoice` — `{ "text": "..." }` or `{ "filePath": "sample-invoices/invoice_ar_clean.jpg" }` or `{ "base64": "...", "mimeType": "image/jpeg" }`

Run Step 5:
```bash
npm run step5
```

## Step 6: Web Dashboard (Live Sales Chat & Split-Screen Invoice Reviewer)

Served directly from `step5-server.ts` at **`http://localhost:3000`** (`public/index.html`):

- **Sales Chat Tab**: RTL Arabic/English chat UI with animated typing indicator, live tool-call badges (`listProducts`, `getProductPrice`, `createOrder`), catalog-aware fallback replies, and a live orders sidebar.
- **Invoice Vision Tab**: Split-screen viewer to test the 3 sample invoices in one click or upload any image/PDF invoice, showing extracted line items, totals, and `READY_TO_SYNC` / `NEEDS_REVIEW` math alerts.

Run Step 6:
```bash
npm run step6
```
(Same server as `npm run step5`.) Then open **`http://localhost:3000`**.

## Step 7: Semantic RAG (Store Policies with `gemini-embedding-2`)

Adds Retrieval-Augmented Generation (RAG) over `store-policies.md`:

- **Standalone demo (`step7-rag.ts`)**: Splits markdown policies into chunks, embeds them with `gemini-embedding-2`, computes cosine similarity scores, and sends only the top matching policy chunk to `gemini-3.5-flash-lite`.
- **Integrated into the Web Dashboard (`step5-server.ts`)**: Adds a `searchPolicies(query)` tool with in-memory vector caching so the live chat answers product, order, and policy questions together.

Run the standalone RAG demo:
```bash
npm run step7
npm run step7 -- "الشحن للمنصورة بكام؟"
```

## Step 8: Local `n8n` Webhook Automation

Connects `createOrder` in `step5-server.ts` to a self-hosted **`n8n`** workflow via a fire-and-forget `POST` webhook (`N8N_ORDER_WEBHOOK_URL`):

1. Start local `n8n`:
   ```bash
   docker compose up -d
   ```
   Open **`http://localhost:5678`**.
2. Import **`n8n/new-order-workflow.json`** via `Import JSON`.
3. Set `N8N_ORDER_WEBHOOK_URL` in `.env` (use `/webhook-test/new-order` while testing, or `/webhook/new-order` once published).
4. Place an order in **`http://localhost:3000`** and watch `n8n` receive and format the Arabic order notification!
5. *(Optional)* Attach a **Telegram (`Send a text message`)** node after `Format Order Message` using `{{ $json.notificationText }}` (with `Append n8n Attribution` disabled) to receive instant real-time order alerts on your phone.
6. Publish/Activate the workflow in `n8n` and switch `.env` to `/webhook/new-order` so alerts fire automatically without manual test runs.

## Step 9: PostgreSQL + `pgvector` Persistence

Replaces the in-memory session map, `products` array, `orders.json`, and in-RAM RAG vectors with a real **PostgreSQL 16 + `pgvector`** database:

- **`products`**: Store catalog (seeded automatically on first run)
- **`orders`**: Persistent customer orders (still triggers `n8n` -> Telegram webhook!)
- **`chat_messages`**: Persistent per-`sessionId` conversation history (survives server restarts!)
- **`policy_chunks`**: Policy chunks + `vector(3072)` embeddings from `gemini-embedding-2`, queried via SQL cosine distance (`<=>`)

Run Step 9:
```bash
docker compose up -d
npm run step9:seed
npm run step9
```
Then open **`http://localhost:3000`** (same Web Dashboard — now backed by PostgreSQL + `pgvector`!).

## Step 10: Odoo 20 ERP Integration (`External JSON-2 API`)

Connects the AI platform directly to a self-hosted **`Odoo 20`** (`odoo:20.0`) instance via the new **`POST /json/2/<model>/<method>`** API with Bearer API Key authentication:

- **Products (`product.template`)**: `npm run step10:test` reads live saleable products & prices from Odoo 20.
- **CRM Leads (`crm.lead`)**: Orders placed in the AI Sales Chat automatically create a Lead/Opportunity in Odoo 20 CRM.
- **Draft Vendor Bills (`account.move`)**: `POST /api/odoo/sync-invoice` (and the **`إرسال كـ Draft Bill إلى Odoo 20`** button in **Invoice Vision**) finds/creates the vendor in `res.partner` and inserts a Draft Vendor Bill with all line items.

Setup:
1. `docker compose up -d odoo` and create database `odoo_lab` at **`http://localhost:8069`**.
2. Install **CRM**, **Sales**, and **Invoicing**, then generate an API key under `Account Security`.
3. Add `ODOO_URL`, `ODOO_DB`, and `ODOO_API_KEY` to `.env`, then run `npm run step10:test`.
