import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/app/api/cart/route.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;

function loadRoute() {
  const calls = [];
  const client = {
    callTool: async (params) => {
      calls.push(params);
      return { isError: false, content: [] };
    },
  };
  const exports = {};
  const modules = {
    "next/server": {
      NextResponse: { json: (body, init) => ({ body, status: init?.status ?? 200 }) },
    },
    "@/lib/mcpClient": { getMcpClient: async () => client },
    "@/lib/product": {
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
    require: (id) => modules[id],
  });
  return { post: exports.POST, calls };
}

const product = {
  productVariantId: "variant-1",
  storeProductId: "store-product-1",
  name: "Big Muscles Nutrition Creatine",
  price: 18400,
  availableQuantity: 4,
};

test("product card action adds the selected variant to the cart", async () => {
  const route = loadRoute();
  const result = await route.post({
    json: async () => ({ deviceId: "device-1", product }),
  });

  assert.equal(result.status, 200);
  assert.equal(result.body.added, true);
  assert.equal(route.calls[0].name, "update_cart");
  assert.equal(route.calls[0].arguments.cartItems[0].productVariantId, "variant-1");
  assert.equal(route.calls[0].arguments.cartItems[0].quantity, 1);
});

test("invalid product input is rejected without calling Zepto", async () => {
  const route = loadRoute();
  const result = await route.post({
    json: async () => ({ deviceId: "device-1", product: { name: "Creatine" } }),
  });

  assert.equal(result.status, 400);
  assert.equal(route.calls.length, 0);
});

test("out-of-stock products cannot be added", async () => {
  const route = loadRoute();
  const result = await route.post({
    json: async () => ({
      deviceId: "device-1",
      product: { ...product, availableQuantity: 0 },
    }),
  });

  assert.equal(result.status, 409);
  assert.equal(route.calls.length, 0);
});
