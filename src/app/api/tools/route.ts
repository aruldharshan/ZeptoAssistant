import { NextResponse } from "next/server";
import { getMcpClient } from "@/lib/mcpClient";

export async function GET() {
  try {
    const client = await getMcpClient();
    const result = await client.listTools();

    return NextResponse.json({
      connected: true,
      tools: result.tools.map((tool) => ({
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      })),
    });
  } catch (error) {
    return NextResponse.json(
      {
        connected: false,
        tools: [],
        error: error instanceof Error ? error.message : "Could not connect to Zepto MCP",
      },
      { status: 503 },
    );
  }
}
