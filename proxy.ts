import { NextRequest, NextResponse } from "next/server";
import { DEMO_READ_ONLY_MESSAGE, isReadOnlyToken } from "@/lib/core/demo";

/** Demo visitors can read, but never start server work such as AI, uploads or messages. */
export function proxy(req: NextRequest) {
  if (req.method !== "GET" && req.method !== "HEAD" && isReadOnlyToken(req.headers.get("authorization")?.replace(/^Bearer\s+/i, ""))) {
    return NextResponse.json({ error: DEMO_READ_ONLY_MESSAGE }, { status: 403 });
  }
  return NextResponse.next();
}
export const config = { matcher: "/api/:path*" };
