import { ProviderHttpError, parseRetryAfterMs, readUpstreamError } from "./keys.mjs";

export async function consumeEventStream(url, init, { timeoutMs = 60000, signal, onEvent, secrets = [] } = {}) {
  const controller = new AbortController();
  const timeout = Math.min(180000, Math.max(1000, Number(timeoutMs) || 60000));
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; controller.abort(new Error("provider_timeout")); }, timeout);
  const abort = () => controller.abort(signal.reason || new Error("provider_aborted"));
  if (signal?.aborted) abort();
  else signal?.addEventListener?.("abort", abort, { once: true });
  let reader;
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    if (!response.ok) throw new ProviderHttpError(response.status, parseRetryAfterMs(response, 0), null, await readUpstreamError(response, secrets));
    if (!response.headers.get("content-type")?.includes("text/event-stream")) {
      const payload = await response.json();
      await onEvent?.(payload, "event: complete");
      return;
    }
    if (!response.body?.getReader) throw new Error("provider_stream_unavailable");
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let finished = false;
    const dispatch = async (frame) => {
      const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") return data === "[DONE]";
      let parsed;
      try { parsed = JSON.parse(data); } catch { throw new Error("provider_stream_invalid_event"); }
      await onEvent?.(parsed, frame);
      return false;
    };
    while (!finished) {
      const part = await reader.read();
      buffer += decoder.decode(part.value || new Uint8Array(), { stream: !part.done }).replace(/\r\n/g, "\n");
      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) >= 0) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        if (await dispatch(frame)) { finished = true; break; }
      }
      if (part.done) {
        if (buffer.trim()) await dispatch(buffer);
        break;
      }
    }
  } catch (error) {
    if (signal?.aborted) throw new Error("provider_aborted");
    if (timedOut || controller.signal.aborted) throw new Error("provider_timeout");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.("abort", abort);
    try { await reader?.cancel(); } catch {}
  }
}