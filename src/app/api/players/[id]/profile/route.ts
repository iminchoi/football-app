import { NextRequest, NextResponse } from "next/server";
import { handlePlayerProfileRequest } from "../../../../../lib/playerProfileService.ts";

export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  const result = await handlePlayerProfileRequest(id);
  return NextResponse.json(result.body, { status: result.status });
}
