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
