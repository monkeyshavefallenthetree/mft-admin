import {
  handleCanvaSearchGet,
  toNextCanvaResponse,
} from "@/lib/server/canvaConnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: Request) {
  return toNextCanvaResponse(await handleCanvaSearchGet(req));
}
