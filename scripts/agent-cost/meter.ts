/** Counts what one agent sends to the tools and gets back. */
export interface Tools {
  call(name: string, args: Record<string, unknown>): Promise<unknown>;
}
export type Flow = (tools: Tools) => Promise<void>;

export interface Cost {
  calls: number;
  /** Characters of the arguments and of the answers, as JSON. A picture is not text, so its data URL is not in here. */
  sent: number;
  received: number;
  /** Descriptions and schemas of the tools a task uses, if the agent has to look each of them up once. */
  schemas: number;
  pictures: number;
  pixels: number;
  largest: { readonly name: string; readonly size: number };
}

interface Engine {
  readonly tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: unknown }[];
  call(name: string, args?: unknown): Promise<unknown>;
}

export function meter(engine: Engine): { tools: Tools; cost: Cost } {
  const cost: Cost = { calls: 0, sent: 0, received: 0, schemas: 0, pictures: 0, pixels: 0, largest: { name: "", size: 0 } };
  const seen = new Set<string>();
  return {
    cost,
    tools: {
      async call(name, args) {
        const answer = (await engine.call(name, args)) as Record<string, unknown>;
        const { dataUrl, ...rest } = answer;
        const received = JSON.stringify(rest).length;
        cost.calls += 1;
        cost.sent += JSON.stringify(args).length;
        cost.received += received;
        if (received > cost.largest.size) cost.largest = { name, size: received };
        if (typeof dataUrl === "string") {
          cost.pictures += 1;
          cost.pixels += Number(answer.width) * Number(answer.height);
        }
        if (!seen.has(name)) {
          const { description, inputSchema } = engine.tools.find((tool) => tool.name === name)!;
          cost.schemas += JSON.stringify({ name, description, inputSchema }).length;
          seen.add(name);
        }
        return answer;
      },
    },
  };
}
