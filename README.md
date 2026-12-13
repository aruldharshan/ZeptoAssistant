My Personal Assistant is a Zepto-focused shopping chat that connects to Zepto's MCP tools. Ask about products, carts, order status, deliveries, or order history. Status questions retrieve the latest order, shipment details, placement time, and delivery location when Zepto provides them; history searches continue through pages until Zepto returns an empty page and show how many pages and orders were checked. The assistant can help build a cart and start checkout. It must show the exact items, total, and payment method and receive your confirmation before placing an order.

Copy `.env.example` to `.env.local` and add your model provider credentials:

```bash
cp .env.example .env.local
```

The app uses `ZEPTO_MCP_URL` for the MCP endpoint. For Azure OpenAI v1, set `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT` (the `/openai/v1` base URL or the full `/openai/v1/responses` URL), and `AZURE_OPENAI_DEPLOYMENT`. Azure uses the Responses API and takes precedence when configured.

Alternatively, set `OPENAI_API_KEY` for an OpenAI-compatible chat completions provider; `OPENAI_MODEL` and `OPENAI_BASE_URL` are optional. Keep `.env.local` private and restart the server after changing it. The shared MCP connection and API routes are intended for local, trusted use; do not expose this app publicly without authentication and per-user authorization.

## Getting Started

First, run the development server:

```bash
npm run dev
# or
yarn dev
# or
pnpm dev
# or
bun dev
```

Open [http://localhost:3000](http://localhost:3000) with your browser to see the result.

You can start editing the page by modifying `app/page.tsx`. The page auto-updates as you edit the file.

This project uses [`next/font`](https://nextjs.org/docs/app/building-your-application/optimizing/fonts) to automatically optimize and load [Geist](https://vercel.com/font), a new font family for Vercel.
