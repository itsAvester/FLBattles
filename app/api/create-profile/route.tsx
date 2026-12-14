import { NextResponse } from "next/server";

// Registration now creates the profile in the auth.users INSERT trigger.
// Never restore the old caller-controlled service-role upsert.
export async function POST() {
  return NextResponse.json(
    { error: "This endpoint is retired. Refresh the website before signing up." },
    { status: 410, headers: { "Cache-Control": "no-store" } }
  );
}
