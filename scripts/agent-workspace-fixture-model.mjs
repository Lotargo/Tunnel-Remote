// A deterministic model endpoint for testing the real ACP tool loop without paid inference.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/v1/models") {
    response
      .writeHead(200, { "content-type": "application/json" })
      .end(
        JSON.stringify({
          object: "list",
          data: [{ id: "fixture", object: "model", owned_by: "lab" }],
        }),
      );
    return;
  }
  if (request.method !== "POST" || !request.url.endsWith("/chat/completions")) {
    response.writeHead(404).end();
    return;
  }
  let raw = "";
  for await (const chunk of request) {
    raw += chunk;
    if (raw.length > 1024 * 1024) {
      response.writeHead(413).end();
      return;
    }
  }
  try {
    const body = JSON.parse(raw);
    const tool = body.tools?.find((item) =>
      item.function?.name.includes("tunnel_remote_probe"),
    );
    const toolMessages = JSON.stringify(
      body.messages?.filter((item) => item.role === "tool") ?? [],
    );
    const token = toolMessages.match(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i,
    )?.[0];
    const operation = toolMessages.includes("written") ? "read" : "write";
    const call =
      tool && !token
        ? {
            id: "call_" + randomUUID().replaceAll("-", ""),
            type: "function",
            function: {
              name: tool.function.name,
              arguments: JSON.stringify({ operation }),
            },
          }
        : null;
    const content = token ?? "Tunnel Remote fixture";
    const message = call
      ? { role: "assistant", content: null, tool_calls: [call] }
      : { role: "assistant", content };
    const id = "chatcmpl-" + randomUUID(),
      base = { id, created: Math.floor(Date.now() / 1000), model: "fixture" };
    const finish_reason = call ? "tool_calls" : "stop";
    if (body.stream) {
      response.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      const delta = call
        ? { role: "assistant", tool_calls: [{ index: 0, ...call }] }
        : { role: "assistant", content };
      for (const choice of [
        { index: 0, delta, finish_reason: null },
        { index: 0, delta: {}, finish_reason },
      ])
        response.write(
          "data: " +
            JSON.stringify({
              ...base,
              object: "chat.completion.chunk",
              choices: [choice],
            }) +
            "\n\n",
        );
      response.end("data: [DONE]\n\n");
    } else
      response
        .writeHead(200, { "content-type": "application/json" })
        .end(
          JSON.stringify({
            ...base,
            object: "chat.completion",
            choices: [{ index: 0, message, finish_reason }],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          }),
        );
  } catch {
    response.writeHead(400).end();
  }
});
server.listen(8090, "127.0.0.1");
