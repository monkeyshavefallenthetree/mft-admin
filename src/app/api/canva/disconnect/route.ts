import {
  handleCanvaDisconnectPost,
  toNextCanvaResponse,
} from "@/lib/server/canvaConnect";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  return toNextCanvaResponse(await handleCanvaDisconnectPost(req));
}
