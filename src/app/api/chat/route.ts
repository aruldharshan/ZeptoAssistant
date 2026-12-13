import OpenAI from "openai";
import { NextRequest, NextResponse } from "next/server";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getMcpClient } from "@/lib/mcpClient";
import { getProductKey, isProduct, type Product } from "@/lib/product";

type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

const MAX_TOOL_CALLS = 4;
const MCP_TOOL_TIMEOUT_MS = 25_000;
const MAX_MCP_READ_RETRIES = 3;
const ORDER_HISTORY_PAGE_SIZE = 50;
const MAX_ORDER_HISTORY_PAGES = 100;
const RETRYABLE_READ_TOOLS = new Set(["list_order_history", "get_order_detail"]);
const ORDER_CREATION_TOOLS = new Set([
  "create_order",
  "create_online_payment_order",
  "create_wallet_order",
  "create_upi_reserve_pay_order",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function getErrorMessage(error: unknown) {
  if (error instanceof Error) return error.message;
  return isRecord(error) && typeof error.message === "string" ? error.message : "Tool execution failed";
}

function getRetryAfterSeconds(error: unknown) {
  const message = typeof error === "string" ? error : getErrorMessage(error);
  const match = /retry[_-]after(?:[_-]seconds)?["'\s:=]+(\d+(?:\.\d+)?)/i.exec(message);
  const seconds = match ? Number(match[1]) : NaN;
  return Number.isFinite(seconds) && seconds > 0 ? seconds : undefined;
}

function isTransientServerError(error: unknown) {
  const message = typeof error === "string" ? error : getErrorMessage(error);
  return /\b(?:internal server error|(?:http|status(?:\s+code)?)\s*5\d{2})\b/i.test(message);
}

async function callMcpToolWithRetry(client: Client, name: string, args: Record<string, unknown>) {
  for (let retry = 0; ; retry += 1) {
    let result;
    try {
      result = await client.callTool(
        { name, arguments: args },
        undefined,
        { timeout: MCP_TOOL_TIMEOUT_MS },
      );
    } catch (error) {
      const retryAfter = getRetryAfterSeconds(error);
      const canRetry =
        RETRYABLE_READ_TOOLS.has(name) &&
        retry < MAX_MCP_READ_RETRIES &&
        (retryAfter !== undefined || isTransientServerError(error));
      if (!canRetry) throw error;
      const delayMs = Math.min((retryAfter ?? 5 * 2 ** retry) * 1000, 60_000);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      continue;
    }

    if (result.isError) {
      const message = Array.isArray(result.content)
        ? result.content
            .filter((item): item is { type: "text"; text: string } =>
              isRecord(item) && item.type === "text" && typeof item.text === "string",
            )
            .map((item) => item.text)
            .join("\n")
        : "";
      const retryAfter = getRetryAfterSeconds(message);
      const canRetry =
        RETRYABLE_READ_TOOLS.has(name) &&
        retry < MAX_MCP_READ_RETRIES &&
        (retryAfter !== undefined || isTransientServerError(message));
      if (canRetry) {
        const delayMs = Math.min((retryAfter ?? 5 * 2 ** retry) * 1000, 60_000);
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        continue;
      }
      throw new Error(message || `Zepto tool ${name} returned an error`);
    }

    return result;
  }
}

function isOrderHistoryQuestion(messages: ChatMessage[]) {
  const latestUserMessage = [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
  return (
    /\b(order|purchase)\s+history\b|\b(past|previous|recent|last)\s+orders?\b|\btrack my order\b|\borders?\s+(?:i|we)\b/i.test(
      latestUserMessage,
    ) ||
    /\b(?:when|what date|what day|how often|did|have)\b[^.!?]{0,60}\b(?:i|my)\b[^.!?]{0,60}\b(?:orders?|ordered|buy|bought|purchase|purchased|got|get)\b/i.test(
      latestUserMessage,
    ) ||
    /\b(?:did|have)\s+i\b[^.!?]{0,60}\b(?:order|buy|bought|purchase|purchased|get|got)\b/i.test(latestUserMessage)
  );
}

function isOrderStatusQuestion(messages: ChatMessage[]) {
  const latestUserMessage =
    [...messages].reverse().find((message) => message.role === "user")?.content ?? "";
  return (
    /\b(?:order|delivery)\s+status\b|\bstatus\s+(?:of|for)\s+(?:my|the|this|that|order|delivery)\b|\bwhere\s+is\s+(?:my|the)\s+(?:order|delivery)\b|\b(?:track|check|show)\s+(?:my\s+)?(?:(?:latest|last|current|recent)\s+)?(?:zepto\s+)?(?:order|delivery)\b|\bhas\s+my\s+order\b/i.test(
      latestUserMessage,
    )
  );
}

function hasConfirmedOrderSummary(messages: ChatMessage[], toolName: string) {
  const userIndex = messages.map((message) => message.role).lastIndexOf("user");
  if (userIndex < 1) return false;

  const confirmation = messages[userIndex].content.trim();
  if (!/^(?:yes|yeah|yep|confirm|confirmed|go ahead|place it|place the order|proceed)\b/i.test(confirmation)) {
    return false;
  }

  const previousAssistant = messages
    .slice(0, userIndex)
    .reverse()
    .find((message) => message.role === "assistant")?.content;
  if (!previousAssistant) return false;

  const paymentMethodMatches: Record<string, RegExp> = {
    create_order: /\b(cash on delivery|cod)\b/i,
    create_online_payment_order: /\b(online payment|upi|card|net banking)\b/i,
    create_wallet_order: /\b(wallet|zepto cash)\b/i,
    create_upi_reserve_pay_order: /\bupi reserve pay\b/i,
  };

  return (
    /\b(confirm|proceed|place this order|place your order)\b/i.test(previousAssistant) &&
    /(?:₹|rs\.?|total)/i.test(previousAssistant) &&
    paymentMethodMatches[toolName]?.test(previousAssistant)
  );
}

async function getCompleteOrderHistory(client: Client) {
  const orders: Record<string, unknown>[] = [];
  const seenPages = new Set<string>();

  for (let pageNumber = 1; pageNumber <= MAX_ORDER_HISTORY_PAGES; pageNumber += 1) {
    const page = await getOrderHistoryPage(client, pageNumber);

    if (page.orders.length === 0) {
      return { pagesChecked: pageNumber, orders };
    }

    const pageSignature = JSON.stringify(page.orders);
    if (seenPages.has(pageSignature)) {
      throw new Error(`Zepto repeated an order-history page (${pageNumber}); completeness cannot be confirmed`);
    }
    seenPages.add(pageSignature);
    orders.push(...page.orders);
  }

  throw new Error(`Order history exceeds the ${MAX_ORDER_HISTORY_PAGES}-page safety limit`);
}

async function getOrderHistoryPage(client: Client, pageNumber: number) {
  const result = await callMcpToolWithRetry(
    client,
    "list_order_history",
    { limit: ORDER_HISTORY_PAGE_SIZE, pageNumber },
  );
  const page = result.structuredContent;
  if (!isRecord(page) || !Array.isArray(page.orders) || !page.orders.every(isRecord)) {
    throw new Error(`Zepto returned an invalid order-history page (${pageNumber})`);
  }
  return { orders: page.orders };
}

function getOrderDetailSummary(value: unknown) {
  if (!isRecord(value)) return undefined;
  const summary: Record<string, unknown> = {};
  for (const key of [
    "code",
    "orderType",
    "formattedStatus",
    "placedTime",
    "userAddressFormatted",
    "grandTotalAmount",
    "itemQuantityCount",
  ]) {
    if (value[key] !== undefined) summary[key] = value[key];
  }
  if (Array.isArray(value.shipments)) {
    summary.shipments = value.shipments.filter(isRecord).map((shipment) => {
      const result: Record<string, unknown> = {};
      for (const key of ["status", "estimatedDeliveryTime", "totalArrivalTimeInMinutes"]) {
        if (shipment[key] !== undefined) result[key] = shipment[key];
      }
      if (Array.isArray(shipment.products)) {
        result.products = shipment.products.filter(isRecord).map((product) => {
          const item: Record<string, unknown> = {};
          for (const key of ["productName", "status", "quantity", "price", "totalPrice"]) {
            if (product[key] !== undefined) item[key] = product[key];
          }
          return item;
        });
      }
      return result;
    });
  }
  return summary;
}

async function callMcpTool(
  client: Client,
  name: string,
  argumentsJson: string,
  orderHistory: Record<string, unknown>[] = [],
) {
  try {
    const args: unknown = JSON.parse(argumentsJson);
    if (!isRecord(args)) {
      throw new Error("Tool arguments must be a JSON object");
    }

    if (name === "get_order_detail") {
      const requestedOrderId =
        typeof args.orderId === "string" || typeof args.orderId === "number"
          ? String(args.orderId)
          : undefined;
      const order = orderHistory.find(
        (candidate) =>
          candidate.id !== undefined &&
          (String(candidate.id) === requestedOrderId || String(candidate.code) === requestedOrderId),
      );
      if (order && order.id !== undefined) {
        args.orderId = String(order.id);
      }
    }

    const result = await callMcpToolWithRetry(client, name, args);
    const products: Product[] = [];
    if (name === "search_products" || name === "search_multiple_products") {
      const productKeys = new Set<string>();
      const collect = (value: unknown) => {
        if (Array.isArray(value)) {
          value.forEach(collect);
        } else if (value && typeof value === "object") {
          if (isProduct(value)) {
            const key = getProductKey(value);
            if (!productKeys.has(key)) {
              products.push(value);
              productKeys.add(key);
            }
          } else {
            Object.values(value).forEach(collect);
          }
        }
      };
      collect(result.structuredContent);
    }

    return {
      output: JSON.stringify({
        isError: result.isError,
        content: result.content,
        ...(name === "get_order_detail"
          ? { orderDetails: getOrderDetailSummary(result.structuredContent) }
          : {}),
      }),
      products,
    };
  } catch (error) {
    return {
      output: JSON.stringify({
        isError: true,
        content: [{ type: "text", text: getErrorMessage(error) }],
      }),
      products: [],
    };
  }
}

function appendUniqueProducts(target: Product[], additions: Product[]) {
  const productKeys = new Set(target.map(getProductKey));
  for (const product of additions) {
    const key = getProductKey(product);
    if (!productKeys.has(key)) {
      target.push(product);
      productKeys.add(key);
    }
  }
}

export async function POST(request: NextRequest) {
  const azureKey = process.env.AZURE_OPENAI_API_KEY;
  const azureEndpoint = process.env.AZURE_OPENAI_ENDPOINT;
  const azureDeployment = process.env.AZURE_OPENAI_DEPLOYMENT;
  const azureConfigured = Boolean(azureKey || azureEndpoint || azureDeployment);

  if (azureConfigured && (!azureKey || !azureEndpoint || !azureDeployment)) {
    return NextResponse.json(
      { error: "AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, and AZURE_OPENAI_DEPLOYMENT must all be configured" },
      { status: 503 },
    );
  }
  if (!azureConfigured && !process.env.OPENAI_API_KEY) {
    return NextResponse.json(
      { error: "Configure Azure OpenAI or OPENAI_API_KEY" },
      { status: 503 },
    );
  }

  try {
    const body = (await request.json()) as { messages?: ChatMessage[] };
    const messages = Array.isArray(body.messages) ? body.messages : [];
    if (!messages.length) {
      return NextResponse.json({ error: "A message is required" }, { status: 400 });
    }

    const client = await getMcpClient();
    const toolResult = await client.listTools();
    const orderStatusQuestion = isOrderStatusQuestion(messages);
    const orderHistoryQuestion = isOrderHistoryQuestion(messages);
    const latestOrderQuestion = orderStatusQuestion && !orderHistoryQuestion;
    const orderHistory = orderHistoryQuestion
      ? await getCompleteOrderHistory(client)
      : latestOrderQuestion
        ? { pagesChecked: 1, orders: (await getOrderHistoryPage(client, 1)).orders }
        : undefined;
    const orderHistoryMetadata = orderHistory
      ? {
          orderHistoryPagesChecked: orderHistory.pagesChecked,
          orderHistoryOrdersChecked: orderHistory.orders.length,
        }
      : {};
    const needsOrderContext = orderHistoryQuestion || orderStatusQuestion;
    const availableTools = needsOrderContext
      ? toolResult.tools.filter((tool) => tool.name === "get_order_detail")
      : toolResult.tools.filter((tool) => tool.name !== "zepto_shop");
    const tools = availableTools.map((tool) => ({
      type: "function" as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
      },
    }));

    if (azureKey && azureEndpoint && azureDeployment) {
      const baseURL = azureEndpoint.replace(/\/+$/, "").replace(/\/responses$/, "");
      const openai = new OpenAI({ apiKey: azureKey, baseURL });
      const input: OpenAI.Responses.ResponseInput = messages.map((message) => ({
        role: message.role,
        content: message.content,
      }));
      if (orderHistory) {
        const callId = "complete-order-history";
        input.push(
          {
            type: "function_call",
            name: "list_order_history",
            call_id: callId,
            arguments: JSON.stringify({ limit: ORDER_HISTORY_PAGE_SIZE, pagesChecked: orderHistory.pagesChecked }),
          },
          {
            type: "function_call_output",
            call_id: callId,
            output: JSON.stringify(orderHistory),
          },
        );
      }
      const responseTools: OpenAI.Responses.FunctionTool[] = availableTools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        strict: false,
      }));
      const toolCallsUsed: string[] = orderHistory ? ["list_order_history"] : [];
      const products: Product[] = [];
      const executedToolCalls = new Set<string>();
      const instructions = orderStatusQuestion
        ? "You are the user's personal Zepto shopping assistant. The order-history result contains recent orders, newest first. For a general status question, use the first order as the latest order; if the user gives an order code or asks about an older order, match that code in the supplied history. Call get_order_detail with the matched history record's internal id (not its display code). Use the returned structured orderDetails fields to report the verified status and relevant item names. Always include the order's placedTime (converted to the user's local timezone when possible) and userAddressFormatted delivery location when those fields are present; do not omit them. If a field is unavailable, say it was not provided. If no order is present or the detail lookup fails, say so plainly and do not invent details."
        : orderHistoryQuestion
        ? "You are the user's personal Zepto shopping assistant. Search every order in the complete order-history tool result provided in this conversation. Look for the requested product and reasonable name variations. If found, use the date or timestamp in the matching history record when present; call get_order_detail only if the record has no usable date. If detail lookup fails, say you found the order but could not verify its date; never claim it was absent or invent a date. If not found in the complete history result, say that. Do not query order history again."
        : "You are the user's personal Zepto shopping assistant. Keep conversations focused on products, groceries, carts, orders, and deliveries; politely redirect unrelated questions. Help the user find products, add requested items to their cart, check the cart, and guide checkout with as few unnecessary questions as possible. Use tools for current product and account information, and never invent results. When product-search tools return results, give a short introduction because the app displays the matching products as cards. Before any order-creation or payment tool, get available payment methods, show the exact items, quantities, total, and selected payment method, then ask the user to confirm that exact order. Never submit an order or start payment before the user explicitly confirms that summary. Do not claim an order was placed unless the tool confirms success.";

      for (let turn = 0; turn < 6; turn += 1) {
        const response = await openai.responses.create({
          model: azureDeployment,
          instructions,
          input,
          tools: responseTools,
          store: false,
          include: ["reasoning.encrypted_content"],
        });
        if (response.status !== "completed") {
          throw new Error(`The model response was ${response.status}: ${response.incomplete_details?.reason ?? response.error?.message ?? "no details available"}`);
        }

        const calls = response.output.filter((item) => item.type === "function_call");
        if (!calls.length) {
          if (!response.output_text) throw new Error("The model returned an empty response");
          return NextResponse.json({
            message: response.output_text,
            toolCalls: toolCallsUsed,
            products,
            ...orderHistoryMetadata,
          });
        }
        input.push(...response.output.filter(
          (item) => item.type === "message" || item.type === "function_call" || item.type === "reasoning",
        ));
        for (const call of calls) {
          if (toolCallsUsed.length >= MAX_TOOL_CALLS) {
            input.push({
              type: "function_call_output",
              call_id: call.call_id,
              output: "The tool-call limit was reached. Answer using the results already available.",
            });
            continue;
          }
          const callKey = `${call.name}:${call.arguments}`;
          if (executedToolCalls.has(callKey)) {
            input.push({
              type: "function_call_output",
              call_id: call.call_id,
              output: "This exact tool request has already been made. Use its existing result without repeating it.",
            });
            continue;
          }
          executedToolCalls.add(callKey);
          toolCallsUsed.push(call.name);
          const toolResult =
            ORDER_CREATION_TOOLS.has(call.name) && !hasConfirmedOrderSummary(messages, call.name)
              ? {
                  output: JSON.stringify({
                  isError: true,
                  content: [{
                    type: "text",
                    text: "Order not placed. First show the user the exact items, total, and payment method, then request explicit confirmation.",
                  }],
                  }),
                  products: [],
                }
              : await callMcpTool(client, call.name, call.arguments, orderHistory?.orders);
          appendUniqueProducts(products, toolResult.products);
          input.push({
            type: "function_call_output",
            call_id: call.call_id,
            output: toolResult.output,
          });
        }
      }

      return NextResponse.json({
        message: "I reached the tool-execution limit before finishing. Please narrow the request.",
        toolCalls: toolCallsUsed,
        products,
        ...orderHistoryMetadata,
      });
    }

    const openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      baseURL: process.env.OPENAI_BASE_URL,
    });

    const systemPrompt = orderStatusQuestion
      ? "You are the user's personal Zepto shopping assistant. The order-history result contains recent orders, newest first. For a general status question, use the first order as the latest order; if the user gives an order code or asks about an older order, match that code in the supplied history. Call get_order_detail with the matched history record's internal id (not its display code). Use the returned structured orderDetails fields to report the verified status and relevant item names. Always include the order's placedTime (converted to the user's local timezone when possible) and userAddressFormatted delivery location when those fields are present; do not omit them. If a field is unavailable, say it was not provided. If no order is present or the detail lookup fails, say so plainly and do not invent details."
      : orderHistoryQuestion
      ? "You are the user's personal Zepto shopping assistant. Search every order in the complete order-history tool result provided in this conversation. Look for the requested product and reasonable name variations. If found, use the date or timestamp in the matching history record when present; call get_order_detail only if the record has no usable date. If detail lookup fails, say you found the order but could not verify its date; never claim it was absent or invent a date. If not found in the complete history result, say that. Do not query order history again."
      : "You are the user's personal Zepto shopping assistant. Keep conversations focused on products, groceries, carts, orders, and deliveries; politely redirect unrelated questions. Help the user find products, add requested items to their cart, check the cart, and guide checkout with as few unnecessary questions as possible. Use tools for current product and account information, and never invent results. When product-search tools return results, give a short introduction because the app displays the matching products as cards. Before any order-creation or payment tool, get available payment methods, show the exact items, quantities, total, and selected payment method, then ask the user to confirm that exact order. Never submit an order or start payment before the user explicitly confirms that summary. Do not claim an order was placed unless the tool confirms success.";
    const conversation: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
      {
        role: "system",
        content: systemPrompt,
      },
      ...messages.map((message) => ({
        role: message.role,
        content: message.content,
      })),
    ];
    if (orderHistory) {
      const callId = "complete-order-history";
      conversation.push(
        {
          role: "assistant",
          tool_calls: [{
            id: callId,
            type: "function",
            function: {
              name: "list_order_history",
              arguments: JSON.stringify({
                limit: ORDER_HISTORY_PAGE_SIZE,
                pagesChecked: orderHistory.pagesChecked,
              }),
            },
          }],
        },
        {
          role: "tool",
          tool_call_id: callId,
          content: JSON.stringify(orderHistory),
        },
      );
    }

    const toolCallsUsed: string[] = orderHistory ? ["list_order_history"] : [];
    const products: Product[] = [];
    let totalToolCalls = 0;

    for (let turn = 0; turn < 6; turn += 1) {
      const completion = await openai.chat.completions.create({
        model: process.env.OPENAI_MODEL ?? "gpt-4.1-mini",
        messages: conversation,
        tools: tools.length ? tools : undefined,
        tool_choice: tools.length ? "auto" : undefined,
      });

      const choice = completion.choices[0];
      if (!choice) {
        return NextResponse.json({ error: "The model returned no response" }, { status: 502 });
      }

      if (!choice.message.tool_calls?.length) {
        return NextResponse.json({
          message: choice.message.content ?? "",
          toolCalls: toolCallsUsed,
          products,
          ...orderHistoryMetadata,
        });
      }

      conversation.push(choice.message);

      for (const toolCall of choice.message.tool_calls) {
        if (!("function" in toolCall)) continue;

        if (totalToolCalls >= MAX_TOOL_CALLS) {
          conversation.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: "The tool-call limit was reached. Answer using the results already available.",
          });
          continue;
        }
        totalToolCalls += 1;
        toolCallsUsed.push(toolCall.function.name);

        if (
          ORDER_CREATION_TOOLS.has(toolCall.function.name) &&
          !hasConfirmedOrderSummary(messages, toolCall.function.name)
        ) {
          conversation.push({
            role: "tool",
            tool_call_id: toolCall.id,
            content: JSON.stringify({
              isError: true,
              content: [{
                type: "text",
                text: "Order not placed. First show the user the exact items, total, and payment method, then request explicit confirmation.",
              }],
            }),
          });
          continue;
        }

        const toolResult =
          ORDER_CREATION_TOOLS.has(toolCall.function.name) &&
          !hasConfirmedOrderSummary(messages, toolCall.function.name)
            ? {
                output: JSON.stringify({
                  isError: true,
                  content: [{
                    type: "text",
                    text: "Order not placed. First show the user the exact items, total, and payment method, then request explicit confirmation.",
                  }],
                }),
                products: [],
              }
            : await callMcpTool(
                client,
                toolCall.function.name,
                toolCall.function.arguments || "{}",
                orderHistory?.orders,
              );
        appendUniqueProducts(products, toolResult.products);
        conversation.push({
          role: "tool",
          tool_call_id: toolCall.id,
          content: toolResult.output,
        });
      }
    }

    return NextResponse.json({
      message: "I reached the tool-execution limit before finishing. Please narrow the request.",
      toolCalls: toolCallsUsed,
      products,
      ...orderHistoryMetadata,
    });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "The chat request failed" },
      { status: 500 },
    );
  }
}
