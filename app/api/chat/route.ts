import { UIMessage, createUIMessageStreamResponse } from "ai";
import { Client } from "@langchain/langgraph-sdk";
import { HumanMessage, AIMessage } from "@langchain/core/messages";
import {
  toLangGraphUIMessageStream,
  LangGraphStreamChunk,
} from "@/app/lib/langgraph-adapter-v3";

export const maxDuration = 30;

const client = new Client({
  apiUrl: "http://localhost:2024",
});

export async function POST(req: Request) {
  const { messages }: { messages: UIMessage[] } = await req.json();

  const lcmessages = messages.map((message) =>
    message.role == "user"
      ? new HumanMessage(
          message.parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
        )
      : new AIMessage(
          message.parts
            .map((part) => (part.type === "text" ? part.text : ""))
            .join("")
        )
  );

  console.log("lc messages:", lcmessages);

  // console.log("assistant:", assistant);

  // const graph = await client.assistants.getGraph(assistant.assistant_id);
  // const schema = await client.assistants.getSchemas(assistant.assistant_id);

  // console.log("graph:", graph);

  // console.log("callModel Data:", graph.nodes[1]?.data);

  // console.log("schema:", JSON.stringify(schema, null, 2));

  // console.log("data type:", typeof graph.nodes[1]?.data);

  const asyncGenerator = client.runs.stream(null, "agent", {
    input: { messages: [...lcmessages] },
    streamMode: ["messages-tuple"],
  });

  const stream = new ReadableStream<LangGraphStreamChunk>({
    async start(controller) {
      for await (const chunk of asyncGenerator) {
        console.log("Stream event:", {
          event: chunk.event,
          data: JSON.stringify(chunk.data),
        });
        controller.enqueue(chunk);
      }
      controller.close();
    },
  });

  return createUIMessageStreamResponse({
    stream: toLangGraphUIMessageStream(stream),
  });
}
