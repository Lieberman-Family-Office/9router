import { statsEmitter, getActiveRequests } from "@/lib/usageDb";

export const dynamic = "force-dynamic";

export async function GET() {
  const encoder = new TextEncoder();
  let closed = false, keepalive, send;
  function cleanup() {
    closed = true;
    statsEmitter.off("update", send);
    statsEmitter.off("pending", send);
    clearInterval(keepalive);
  }
  const stream = new ReadableStream({
    async start(controller) {
      send = async () => {
        try {
          const { activeRequests, recentRequests, errorProvider, pending } = await getActiveRequests();
          if (!closed) controller.enqueue(encoder.encode(`data: ${JSON.stringify({ activeRequests, recentRequests, errorProvider, pending })}\n\n`));
        } catch (error) {
          if (!closed) controller.error(error);
          cleanup();
        }
      };
      statsEmitter.on("update", send);
      statsEmitter.on("pending", send);
      keepalive = setInterval(() => {
        if (!closed) controller.enqueue(encoder.encode(": ping\n\n"));
      }, 25000);
      await send();
    },
    cancel: cleanup,
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}
