export type Product = {
  productVariantId: string;
  storeProductId: string;
  cartProductId?: string;
  name: string;
  price: number;
  mrp?: number;
  imageUrl?: string;
  packSize?: string;
  availableQuantity: number;
  isAd?: boolean;
  variantId?: string;
};

export function getProductKey(product: Pick<Product, "productVariantId" | "storeProductId">) {
  return JSON.stringify([product.productVariantId, product.storeProductId]);
}

export function isProduct(value: unknown): value is Product {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;

  const product = value as Record<string, unknown>;
  return (
    typeof product.productVariantId === "string" &&
    product.productVariantId.length > 0 &&
    typeof product.storeProductId === "string" &&
    product.storeProductId.length > 0 &&
    typeof product.name === "string" &&
    product.name.length > 0 &&
    typeof product.price === "number" &&
    Number.isFinite(product.price) &&
    product.price >= 0 &&
    typeof product.availableQuantity === "number" &&
    Number.isFinite(product.availableQuantity) &&
    product.availableQuantity >= 0
  );
}
