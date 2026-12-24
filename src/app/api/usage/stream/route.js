import { statsEmitter, getActiveRequests, getActiveProviders } from "@/lib/db/index.js";

export const dynamic = "force-dynamic";

export async function GET(request) {
  const signal = request?.signal;
  const encoder = new TextEncoder();
  let closed = false, keepalive, send, sendActivity, onAbort;
  function cleanup() {
    if (closed) return;
    closed = true;
    signal?.removeEventListener("abort", onAbort);
    statsEmitter.off("update", send);
    statsEmitter.off("pending", send);
    statsEmitter.off("activity", sendActivity);
    clearInterval(keepalive);
  }
  const stream = new ReadableStream({
    start(controller) {
      const fail = (error) => {
        if (closed) return;
        cleanup();
        controller.error(error);
      };
      const push = (frame) => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(frame));
        } catch (error) {
          fail(error);
        }
      };
      send = async () => {
        try {
          const { activeRequests, recentRequests, errorProvider, pending } = await getActiveRequests();
          if (!closed) push(`data: ${JSON.stringify({ activeRequests, recentRequests, errorProvider, pending })}\n\n`);
        } catch (error) {
          fail(error);
        }
      };
      sendActivity = () => {
        try {
          push(`event: activity\ndata: ${JSON.stringify(getActiveProviders())}\n\n`);
        } catch (error) {
          fail(error);
        }
      };
      onAbort = () => {
        if (closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      statsEmitter.on("update", send);
      statsEmitter.on("pending", send);
      statsEmitter.on("activity", sendActivity);
      keepalive = setInterval(() => push(": ping\n\n"), 25000);
      sendActivity();
      if (!closed) void send();
    },
    cancel: cleanup,
  });
  return new Response(stream, {
    headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" },
  });
}
