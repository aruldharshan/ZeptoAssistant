import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/app/api/chat/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;

function loadRoute(env, options = {}) {
  const requests = [];
  const calls = [];
  const configurations = [];
  const client = {
    listTools: async () => ({
      tools: [
        { name: "search", inputSchema: { type: "object", properties: {} } },
        { name: "search_products", inputSchema: { type: "object", properties: { query: { type: "string" } } } },
        { name: "list_order_history", inputSchema: { type: "object", properties: {} } },
        { name: "get_order_detail", inputSchema: { type: "object", properties: { orderId: { type: "string" } } } },
        { name: "create_order", inputSchema: { type: "object", properties: {} } },
      ],
    }),
    callTool: async (params) => {
      calls.push(params);
      const transientErrors = options.transientErrors?.[params.name];
      if (transientErrors?.length) throw transientErrors.shift();
      if (params.name === "list_order_history") {
        return {
          structuredContent: {
            orders: options.historyPages?.[params.arguments.pageNumber - 1] ?? [],
          },
        };
      }
      if (params.name === "search_products") {
        return {
          structuredContent: { products: options.products ?? [] },
          content: [{ type: "text", text: "Catalog search completed." }],
        };
      }
      if (params.name === "get_order_detail" && options.orderDetails) {
        return {
          structuredContent: options.orderDetails,
          content: [{ type: "text", text: "Order detail loaded." }],
        };
      }
      return { content: [{ type: "text", text: "found" }] };
    },
  };
  class OpenAI {
    constructor(config) {
      configurations.push(config);
      this.responses = {
        create: async (params) => {
          requests.push(structuredClone(params));
          return options.responses.shift();
        },
      };
      this.chat = {
        completions: {
          create: async (params) => {
            requests.push(structuredClone(params));
            return { choices: [{ message: { content: "Hello" } }] };
          },
        },
      };
    }
  }
  const exports = {};
  const modules = {
    openai: { __esModule: true, default: OpenAI },
    "next/server": {
      NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) },
    },
    "@/lib/mcpClient": { getMcpClient: async () => client },
    "@/lib/product": {
      getProductKey: (product) => JSON.stringify([product.productVariantId, product.storeProductId]),
      isProduct: (value) =>
        Boolean(
          value &&
            typeof value.productVariantId === "string" &&
            typeof value.storeProductId === "string" &&
            typeof value.name === "string" &&
            typeof value.price === "number" &&
            typeof value.availableQuantity === "number",
        ),
    },
  };
  vm.runInNewContext(compiled, {
    exports,
    require: (id) => {
      if (!(id in modules)) throw new Error(`Unexpected module: ${id}`);
      return modules[id];
    },
    process: { env },
    setTimeout: options.setTimeout ?? setTimeout,
  });
  return { post: exports.POST, requests, calls, configurations };
}

function request() {
  return { json: async () => ({ messages: [{ role: "user", content: "Find groceries" }] }) };
}

test("Azure Responses uses the supplied deployment and completes MCP tool calls", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1/responses",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      responses: [
        {
          status: "completed",
          output: [{ type: "function_call", name: "search", call_id: "call-1", arguments: '{"query":"milk"}' }],
        },
        { status: "completed", output: [], output_text: "Found milk" },
      ],
    },
  );
  const result = await route.post(request());
  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Found milk");
  assert.equal(route.configurations[0].baseURL, "https://example.invalid/openai/v1");
  assert.equal(route.requests[0].model, "test-deployment");
  assert.equal(route.requests[0].store, false);
  assert.equal(route.calls[0].name, "search");
  assert.equal(route.calls[0].arguments.query, "milk");
  const output = route.requests[1].input.find((item) => item.type === "function_call_output");
  assert.equal(output.call_id, "call-1");
  assert.equal(JSON.parse(output.output).content[0].text, "found");
});

test("incomplete Azure configuration is rejected", async () => {
  const route = loadRoute({ AZURE_OPENAI_API_KEY: "test-key", OPENAI_API_KEY: "fallback" });
  const result = await route.post(request());
  assert.equal(result.status, 503);
  assert.match(result.body.error, /AZURE_OPENAI_ENDPOINT/);
});

test("order-history questions continue past a partial page until the empty terminal page", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      historyPages: [
        Array.from({ length: 50 }, (_, index) => ({ id: `order-${index}`, productsNamesAndCounts: [] })),
        [{ id: "last-order", productsNamesAndCounts: [] }],
        [],
      ],
      responses: [{ status: "completed", output: [], output_text: "You ordered it on May 4." }],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "When did I get creatine?" }],
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.message, "You ordered it on May 4.");
  assert.deepEqual(Array.from(result.body.toolCalls), ["list_order_history"]);
  assert.equal(result.body.orderHistoryPagesChecked, 3);
  assert.equal(result.body.orderHistoryOrdersChecked, 51);
  assert.deepEqual(
    Array.from(route.requests[0].tools, (tool) => tool.name),
    ["get_order_detail"],
  );
  assert.equal(route.calls.length, 3);
  assert.equal(route.calls[0].name, "list_order_history");
  assert.equal(route.calls[0].arguments.limit, 50);
  assert.equal(route.calls[0].arguments.pageNumber, 1);
  assert.equal(route.calls[1].arguments.pageNumber, 2);
  assert.equal(route.calls[2].arguments.pageNumber, 3);
  const historyOutput = route.requests[0].input.find(
    (item) => item.type === "function_call_output" && item.call_id === "complete-order-history",
  );
  const historyData = JSON.parse(historyOutput.output);
  assert.equal(historyData.pagesChecked, 3);
  assert.equal(historyData.orders.length, 51);
});

test("order history continues beyond four partial pages and does not infer completion from page length", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      historyPages: [
        [{ id: "order-1" }, { id: "order-2" }],
        [{ id: "order-3" }, { id: "order-4" }],
        [{ id: "order-5" }, { id: "order-6" }],
        [{ id: "order-7" }, { id: "order-8" }],
        [{ id: "order-9" }, { id: "order-10" }],
        [{ id: "order-11" }, { id: "order-12" }],
        [],
      ],
      responses: [{ status: "completed", output: [], output_text: "I checked your order history." }],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "When did I get creatine?" }],
    }),
  });

  assert.equal(result.status, 200);
  assert.equal(route.calls.length, 7);
  assert.deepEqual(
    Array.from(route.calls, (call) => call.arguments.pageNumber),
    [1, 2, 3, 4, 5, 6, 7],
  );
  assert.equal(result.body.orderHistoryPagesChecked, 7);
  assert.equal(result.body.orderHistoryOrdersChecked, 12);
  const historyOutput = route.requests[0].input.find(
    (item) => item.type === "function_call_output" && item.call_id === "complete-order-history",
  );
  assert.equal(JSON.parse(historyOutput.output).orders.length, 12);
});

test("repeated order-history pages fail instead of claiming the history is complete", async () => {
  const repeatedPage = [{ id: "same-order" }];
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    { historyPages: [repeatedPage, repeatedPage] },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "When did I get creatine?" }],
    }),
  });

  assert.equal(result.status, 500);
  assert.match(result.body.error, /repeated an order-history page/);
  assert.equal(route.requests.length, 0);
});

test("order detail resolves display codes and retries rate limits using Zepto's retry delay", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      historyPages: [[{ id: "internal-order", code: "DISPLAY-CODE" }], []],
      transientErrors: {
        get_order_detail: [
          new Error('MCP error: {"error":"rate_limit_exceeded","retry_after_seconds":0.001}'),
        ],
      },
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "get_order_detail",
            call_id: "detail-1",
            arguments: '{"orderId":"DISPLAY-CODE"}',
          }],
        },
        { status: "completed", output: [], output_text: "Your last order was on May 4." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "When did I get creatine?" }],
    }),
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Your last order was on May 4.");
  assert.equal(route.calls.filter((call) => call.name === "get_order_detail").length, 2);
  assert.deepEqual(
    route.calls.filter((call) => call.name === "get_order_detail").map((call) => call.arguments.orderId),
    ["internal-order", "internal-order"],
  );
});

test("order-detail internal server errors retry with exponential delay", async () => {
  const retryDelays = [];
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      historyPages: [[], []],
      transientErrors: {
        get_order_detail: [new Error("API request failed: Internal Server Error")],
      },
      setTimeout: (callback, delay) => {
        retryDelays.push(delay);
        callback();
        return 0;
      },
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "get_order_detail",
            call_id: "detail-1",
            arguments: '{"orderId":"matching-order"}',
          }],
        },
        { status: "completed", output: [], output_text: "Your last order was on May 4." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "When did I get creatine?" }],
    }),
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Your last order was on May 4.");
  assert.deepEqual(retryDelays, [5000]);
  assert.equal(route.calls.filter((call) => call.name === "get_order_detail").length, 2);
});

test("general delivery questions use shopping tools without the order-history-only prompt", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      responses: [
        { status: "completed", output: [], output_text: "Zepto delivery usually takes around 10 minutes." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "How long does Zepto delivery usually take?" }],
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Zepto delivery usually takes around 10 minutes.");
  assert.equal(route.requests[0].tools.length, 5);
  assert.doesNotMatch(route.requests[0].instructions, /past purchase/);
});

test("order-status questions load the latest order and resolve its internal ID", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      historyPages: [[{
        id: "internal-latest-order",
        code: "DISPLAY-LATEST",
        formattedStatus: "DELIVERED",
      }]],
      orderDetails: {
        id: "internal-latest-order",
        code: "DISPLAY-LATEST",
        formattedStatus: "DELIVERED",
        placedTime: "2026-06-03T14:06:53.384Z",
        grandTotalAmount: 25000,
        userAddressFormatted: "123 Demo Street, Hyderabad",
        shipments: [{
          status: "DELIVERED",
          products: [
            { productName: "Creatine", status: "DELIVERED", quantity: 1 },
          ],
        }],
      },
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "get_order_detail",
            call_id: "status-1",
            arguments: '{"orderId":"DISPLAY-LATEST"}',
          }],
        },
        { status: "completed", output: [], output_text: "Your latest order is delivered." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "What is my order status?" }],
    }),
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Your latest order is delivered.");
  assert.deepEqual(
    Array.from(route.calls, (call) => [call.name, call.arguments.pageNumber ?? call.arguments.orderId]),
    [["list_order_history", 1], ["get_order_detail", "internal-latest-order"]],
  );
  assert.deepEqual(
    Array.from(route.requests[0].tools, (tool) => tool.name),
    ["get_order_detail"],
  );
  assert.match(route.requests[0].instructions, /newest first/);
  assert.match(route.requests[0].instructions, /Always include the order's placedTime/);
  assert.match(route.requests[0].instructions, /userAddressFormatted delivery location/);
  const detailOutput = route.requests[1].input.find(
    (item) => item.type === "function_call_output" && item.call_id === "status-1",
  );
  const detailData = JSON.parse(detailOutput.output);
  assert.equal(detailData.orderDetails.formattedStatus, "DELIVERED");
  assert.equal(detailData.orderDetails.placedTime, "2026-06-03T14:06:53.384Z");
  assert.equal(detailData.orderDetails.userAddressFormatted, "123 Demo Street, Hyderabad");
  assert.equal(detailData.orderDetails.shipments[0].products[0].productName, "Creatine");
  assert.equal(result.body.orderHistoryPagesChecked, 1);
});

test("product searches return structured catalog cards after past-order lookup", async () => {
  const product = {
    productVariantId: "variant-creatine",
    storeProductId: "store-creatine",
    name: "Big Muscles Nutrition Creatine",
    price: 18400,
    imageUrl: "https://cdn.example.test/creatine.jpg",
    packSize: "102 g",
    availableQuantity: 4,
  };
  const sameVariantAtAnotherStore = {
    ...product,
    storeProductId: "another-store-creatine",
    price: 19000,
  };
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      products: [product, sameVariantAtAnotherStore, product],
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "get_past_order_items",
            call_id: "past-1",
            arguments: "{}",
          }],
        },
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "search_products",
            call_id: "search-1",
            arguments: '{"query":"creatine"}',
          }],
        },
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "search_products",
            call_id: "search-2",
            arguments: '{"query":"creatine monohydrate"}',
          }],
        },
        { status: "completed", output: [], output_text: "Here are the creatine options." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "Search for creatine." }],
    }),
  });

  assert.equal(result.status, 200);
  assert.deepEqual(Array.from(result.body.toolCalls), [
    "get_past_order_items",
    "search_products",
    "search_products",
  ]);
  assert.equal(result.body.products.length, 2);
  assert.equal(result.body.products[0].name, "Big Muscles Nutrition Creatine");
  assert.equal(result.body.products[0].price, 18400);
  assert.deepEqual(
    Array.from(result.body.products, (item) => item.storeProductId),
    ["store-creatine", "another-store-creatine"],
  );
});

test("order placement is blocked until the user confirms a priced payment summary", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "create_order",
            call_id: "order-1",
            arguments: "{}",
          }],
        },
        { status: "completed", output: [], output_text: "Please confirm the cart and payment method first." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [{ role: "user", content: "Order the items in my cart." }],
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(route.calls.length, 0);
  const output = route.requests[1].input.find((item) => item.type === "function_call_output");
  assert.match(JSON.parse(output.output).content[0].text, /Order not placed/);
});

test("order placement proceeds only after explicit confirmation of the exact summary", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "create_order",
            call_id: "order-2",
            arguments: "{}",
          }],
        },
        { status: "completed", output: [], output_text: "Zepto confirmed the order." },
      ],
    },
  );
  const result = await route.post({
    json: async () => ({
      messages: [
        { role: "user", content: "Add rice to my cart." },
        { role: "assistant", content: "Rice, 1 bag. Total ₹100. Cash on delivery. Reply confirm to place this order." },
        { role: "user", content: "Yes, place the order." },
      ],
    }),
  });
  assert.equal(result.status, 200);
  assert.equal(route.calls.length, 1);
  assert.equal(route.calls[0].name, "create_order");
});

test("order placement is blocked when the selected payment method does not match", async () => {
  const route = loadRoute(
    {
      AZURE_OPENAI_API_KEY: "test-key",
      AZURE_OPENAI_ENDPOINT: "https://example.invalid/openai/v1",
      AZURE_OPENAI_DEPLOYMENT: "test-deployment",
    },
    {
      responses: [
        {
          status: "completed",
          output: [{
            type: "function_call",
            name: "create_order",
            call_id: "order-3",
            arguments: "{}",
          }],
        },
        { status: "completed", output: [], output_text: "I couldn’t use the selected payment method." },
      ],
    },
  );
  await route.post({
    json: async () => ({
      messages: [
        { role: "assistant", content: "Total ₹100. UPI online payment selected. Confirm and I’ll place this order." },
        { role: "user", content: "Yes, place the order." },
      ],
    }),
  });
  assert.equal(route.calls.length, 0);
});

test("OpenAI chat completions remain available without Azure settings", async () => {
  const route = loadRoute({ OPENAI_API_KEY: "test-key" });
  const result = await route.post(request());
  assert.equal(result.status, 200);
  assert.equal(result.body.message, "Hello");
  assert.equal(route.requests[0].model, "gpt-4.1-mini");
});
