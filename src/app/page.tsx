"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { getProductKey, type Product } from "@/lib/product";

type Message = {
  role: "user" | "assistant";
  content: string;
  toolCalls?: string[];
  products?: Product[];
  orderHistoryPagesChecked?: number;
  orderHistoryOrdersChecked?: number;
};

type Tool = {
  name: string;
  description?: string;
};

const suggestions = [
  "When did I last order creatine?",
  "Reorder my usual groceries",
  "Track my latest order",
];

const toolLabels: Record<string, string> = {
  get_past_order_items: "Usual items",
  search_products: "Product search",
  search_multiple_products: "Product search",
  list_order_history: "Order history",
  get_order_detail: "Order details",
  view_cart: "Cart",
  update_cart: "Cart updated",
  get_payment_methods: "Payment options",
  create_order: "Checkout",
  create_online_payment_order: "Payment",
  create_wallet_order: "Payment",
  create_upi_reserve_pay_order: "Payment",
};

function renderInline(text: string): ReactNode[] {
  const pattern =
    /(\*\*([^*]+)\*\*|__([^_]+)__|\*([^*]+)\*|_([^_]+)_|`([^`]+)`|\[([^\]]+)\]\((https?:\/\/[^)\s]+)\))/g;
  const nodes: ReactNode[] = [];
  let cursor = 0;

  for (const match of text.matchAll(pattern)) {
    const index = match.index ?? 0;
    if (index > cursor) nodes.push(text.slice(cursor, index));

    if (match[2] || match[3]) {
      nodes.push(<strong key={index}>{match[2] ?? match[3]}</strong>);
    } else if (match[4] || match[5]) {
      nodes.push(<em key={index}>{match[4] ?? match[5]}</em>);
    } else if (match[6]) {
      nodes.push(<code key={index}>{match[6]}</code>);
    } else if (match[7] && match[8]) {
      nodes.push(
        <a key={index} href={match[8]} target="_blank" rel="noreferrer">
          {match[7]}
        </a>,
      );
    }

    cursor = index + match[0].length;
  }

  if (cursor < text.length) nodes.push(text.slice(cursor));
  return nodes;
}

function renderMarkdown(content: string): ReactNode[] {
  const blocks = content.trim().split(/\n\s*\n/);

  return blocks.map((block, index) => {
    const lines = block.split("\n");
    const heading = lines[0].match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      const Heading = `h${heading[1].length}` as "h1" | "h2" | "h3";
      return <Heading key={index}>{renderInline(heading[2])}</Heading>;
    }

    if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
      return (
        <ul key={index}>
          {lines.map((line, lineIndex) => (
            <li key={lineIndex}>{renderInline(line.replace(/^\s*[-*]\s+/, ""))}</li>
          ))}
        </ul>
      );
    }

    if (lines.every((line) => /^\s*\d+[.)]\s+/.test(line))) {
      return (
        <ol key={index}>
          {lines.map((line, lineIndex) => (
            <li key={lineIndex}>{renderInline(line.replace(/^\s*\d+[.)]\s+/, ""))}</li>
          ))}
        </ol>
      );
    }

    if (lines.every((line) => /^\s*>\s?/.test(line))) {
      return (
        <blockquote key={index}>
          {lines.map((line) => line.replace(/^\s*>\s?/, "")).join(" ")}
        </blockquote>
      );
    }

    return (
      <p key={index}>
        {lines.map((line, lineIndex) => (
          <span key={lineIndex}>
            {lineIndex > 0 && <br />}
            {renderInline(line)}
          </span>
        ))}
      </p>
    );
  });
}

export default function Home() {
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [loading, setLoading] = useState(false);
  const [tools, setTools] = useState<Tool[]>([]);
  const [connected, setConnected] = useState(false);
  const [darkMode, setDarkMode] = useState(false);
  const [deviceId, setDeviceId] = useState<string | null>(null);
  const [cartStatus, setCartStatus] = useState<
    Record<string, { state: "adding" | "added" | "error"; message?: string }>
  >({});
  const bottomRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setDarkMode(window.localStorage.getItem("zepto-theme") === "dark");
    const savedDeviceId = window.localStorage.getItem("zepto-device-id");
    const nextDeviceId = savedDeviceId ?? window.crypto.randomUUID();
    window.localStorage.setItem("zepto-device-id", nextDeviceId);
    setDeviceId(nextDeviceId);
    fetch("/api/tools")
      .then((response) => response.json())
      .then((data) => {
        setConnected(Boolean(data.connected));
        setTools(data.tools ?? []);
      })
      .catch(() => setConnected(false));
  }, []);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, loading]);

  async function sendMessage(text: string) {
    const content = text.trim();
    if (!content || loading) return;

    const nextMessages: Message[] = [...messages, { role: "user", content }];
    setMessages(nextMessages);
    setInput("");
    setLoading(true);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ messages: nextMessages }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not reach the assistant");
      setMessages((current) => [
        ...current,
        {
          role: "assistant",
          content: data.message,
          toolCalls: data.toolCalls,
          products: Array.isArray(data.products) ? data.products : [],
          orderHistoryPagesChecked: data.orderHistoryPagesChecked,
          orderHistoryOrdersChecked: data.orderHistoryOrdersChecked,
        },
      ]);
    } catch (error) {
      setMessages((current) => [
        ...current,
        {
          role: "assistant",
          content: error instanceof Error ? error.message : "Something went wrong.",
        },
      ]);
    } finally {
      setLoading(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    void sendMessage(input);
  }

  function toggleTheme() {
    setDarkMode((current) => {
      const next = !current;
      window.localStorage.setItem("zepto-theme", next ? "dark" : "light");
      return next;
    });
  }

  async function addToCart(product: Product) {
    if (!deviceId) return;
    const productKey = getProductKey(product);
    setCartStatus((current) => ({
      ...current,
      [productKey]: { state: "adding" },
    }));

    try {
      const response = await fetch("/api/cart", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ deviceId, product }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "Could not add this product");
      setCartStatus((current) => ({
        ...current,
        [productKey]: { state: "added" },
      }));
    } catch (error) {
      setCartStatus((current) => ({
        ...current,
        [productKey]: {
          state: "error",
          message: error instanceof Error ? error.message : "Could not add this product",
        },
      }));
    }
  }

  function formatPrice(priceInPaise: number) {
    return new Intl.NumberFormat("en-IN", {
      style: "currency",
      currency: "INR",
      maximumFractionDigits: 0,
    }).format(priceInPaise / 100);
  }

  return (
    <main className={`chat-shell ${darkMode ? "dark-theme" : ""}`}>
      <header className="topbar">
        <div className="brand">
          <div className="brand-mark" aria-hidden="true">
            z
          </div>
          <span>zepto</span>
          <span className="brand-divider" />
          <span className="brand-caption">My personal assistant</span>
        </div>
        <div className="topbar-actions">
          <button
            className="theme-toggle"
            type="button"
            onClick={toggleTheme}
            aria-label={`Switch to ${darkMode ? "light" : "dark"} theme`}
            aria-pressed={darkMode}
            title={`Switch to ${darkMode ? "light" : "dark"} theme`}
          >
            {darkMode ? (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="4" />
                <path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M20.5 15.3A8.5 8.5 0 0 1 8.7 3.5 8.5 8.5 0 1 0 20.5 15.3Z" />
              </svg>
            )}
          </button>
          {messages.length > 0 && (
            <button className="new-chat" type="button" onClick={() => setMessages([])}>
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5v14M5 12h14" />
              </svg>
              <span>New chat</span>
            </button>
          )}
          <div className={`status ${connected ? "connected" : ""}`} title={`${tools.length} Zepto tools`}>
            <span className="status-dot" />
            {connected ? "Zepto ready" : "Zepto offline"}
          </div>
        </div>
      </header>

      <section className="chat">
        <div className="conversation">
          {messages.length === 0 && (
            <div className="welcome">
              <div className="welcome-kicker">
                <span className="sparkle" aria-hidden="true">✦</span>
                YOUR ZEPTO, A LITTLE EASIER
              </div>
              <h1>
                Your Zepto.
                <span> In one chat.</span>
              </h1>
              <p>
                Find products, manage your cart and place a Zepto order here. You can also
                check past orders or track delivery. You’ll review and confirm before checkout.
              </p>
              <div className="suggestions">
                {suggestions.map((suggestion) => (
                  <button key={suggestion} type="button" onClick={() => void sendMessage(suggestion)}>
                    <span className="suggestion-arrow" aria-hidden="true">↗</span>
                    {suggestion}
                  </button>
                ))}
              </div>
            </div>
          )}

          {messages.map((message, index) => (
            <div key={`${message.role}-${index}`} className={`message-row ${message.role}`}>
              {message.role === "assistant" && (
                <div className="assistant-avatar" aria-hidden="true">✦</div>
              )}
              <div className="message-column">
                <div className="message message-content">{renderMarkdown(message.content)}</div>
                {message.toolCalls?.length ? (
                  <div className="tool-used">
                    <span>Checked your Zepto account</span>
                    {message.toolCalls.map((tool, index) => (
                      <code key={`${tool}-${index}`}>
                        {tool === "list_order_history" && message.orderHistoryPagesChecked !== undefined
                          ? `Order history · ${message.orderHistoryPagesChecked} pages · ${message.orderHistoryOrdersChecked ?? 0} orders`
                          : toolLabels[tool] ?? "Zepto"}
                      </code>
                    ))}
                  </div>
                ) : null}
                {message.products?.length ? (
                  <div className="product-grid">
                    {message.products.map((product) => {
                      const productKey = getProductKey(product);
                      const status = cartStatus[productKey];
                      const imageUrl = product.imageUrl?.startsWith("https://")
                        ? product.imageUrl.replace(/["\\\n\r]/g, "")
                        : undefined;

                      return (
                        <article className="product-card" key={productKey}>
                          <div
                            className="product-image"
                            role="img"
                            aria-label={product.name}
                            style={imageUrl ? { backgroundImage: `url("${imageUrl}")` } : undefined}
                          />
                          <div className="product-card-body">
                            <h2>{product.name}</h2>
                            <p className="product-pack">
                              {product.packSize || "Product"}
                              {product.availableQuantity > 0
                                ? ` · ${product.availableQuantity} available`
                                : " · Out of stock"}
                            </p>
                            <div className="product-card-footer">
                              <strong>{formatPrice(product.price)}</strong>
                              <button
                                type="button"
                                disabled={!deviceId || product.availableQuantity < 1 || status?.state === "adding"}
                                onClick={() => void addToCart(product)}
                              >
                                {status?.state === "adding"
                                  ? "Adding..."
                                  : status?.state === "added"
                                    ? "Added ✓"
                                    : product.availableQuantity > 0
                                      ? "Add to cart"
                                      : "Unavailable"}
                              </button>
                            </div>
                            {status?.state === "error" && (
                              <p className="cart-error" role="alert">{status.message}</p>
                            )}
                          </div>
                        </article>
                      );
                    })}
                  </div>
                ) : null}
              </div>
            </div>
          ))}

          {loading && (
            <div className="message-row assistant">
              <div className="assistant-avatar" aria-hidden="true">✦</div>
              <div className="message typing" aria-label="Assistant is typing">
                <span />
                <span />
                <span />
              </div>
            </div>
          )}

          <div ref={bottomRef} />
        </div>

        <form className="composer" onSubmit={submit}>
          <input
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Ask about products or orders..."
            aria-label="Ask about Zepto products or orders"
          />
          <button className="send" type="submit" disabled={!input.trim() || loading} aria-label="Send message">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="m5 12 14-7-4.5 14-3.2-5.2L5 12Z" />
            </svg>
          </button>
        </form>
        <p className="composer-note">You’ll review your cart and confirm before an order is placed.</p>
      </section>
    </main>
  );
}
