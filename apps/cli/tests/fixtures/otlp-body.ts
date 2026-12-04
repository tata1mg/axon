import { gunzipSync } from "node:zlib";

/** An OTLP request body as the backend sees it: managed exporters gzip batches of 1 KiB or more. */
export function inflated(body: Buffer, encoding: string | null | undefined): Buffer {
  return encoding?.toLowerCase() === "gzip" ? gunzipSync(body) : body;
}

/** The decoded body of a fetch-style request. */
export async function requestBody(request: Request): Promise<Buffer> {
  return inflated(
    Buffer.from(await request.arrayBuffer()),
    request.headers.get("content-encoding"),
  );
}
