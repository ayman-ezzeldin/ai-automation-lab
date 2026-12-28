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
