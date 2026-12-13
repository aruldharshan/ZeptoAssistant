import { NextRequest, NextResponse } from "next/server";
import { getMcpClient } from "@/lib/mcpClient";
import { isProduct } from "@/lib/product";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function POST(request: NextRequest) {
  try {
    const body: unknown = await request.json();
    if (!isRecord(body) || typeof body.deviceId !== "string" || !isProduct(body.product)) {
      return NextResponse.json({ error: "A device ID and valid product are required" }, { status: 400 });
    }

    const { deviceId, product } = body;
    if (!deviceId.trim() || deviceId.length > 200) {
      return NextResponse.json({ error: "Invalid device ID" }, { status: 400 });
    }
    if (product.availableQuantity < 1) {
      return NextResponse.json({ error: "This product is out of stock" }, { status: 409 });
    }

    const client = await getMcpClient();
    const result = await client.callTool(
      {
        name: "update_cart",
        arguments: {
          deviceId,
          cartItems: [{
            productVariantId: product.productVariantId,
            storeProductId: product.storeProductId,
            quantity: 1,
            name: product.name,
            label: product.name,
            price: product.price,
            mrp: product.mrp ?? null,
            imageUrl: product.imageUrl ?? null,
            packSize: product.packSize ?? null,
            availableQuantity: product.availableQuantity,
            isAd: product.isAd ?? false,
            variantId: product.variantId ?? product.productVariantId,
            cartProductId: product.cartProductId ?? null,
          }],
        },
      },
      undefined,
      { timeout: 25_000 },
    );

    if (result.isError) {
      const message = (Array.isArray(result.content) ? result.content : [])
        .filter(
          (item): item is { type: "text"; text: string } =>
            isRecord(item) && item.type === "text" && typeof item.text === "string",
        )
        .map((item) => item.text)
        .join("\n");
      return NextResponse.json(
        { error: message || "Could not add this product to your cart" },
        { status: 502 },
      );
    }

    return NextResponse.json({ added: true, productName: product.name });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Could not update the cart" },
      { status: 500 },
    );
  }
}
