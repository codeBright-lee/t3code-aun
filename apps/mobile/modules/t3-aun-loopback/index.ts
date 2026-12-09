import { requireNativeModule } from "expo";

export type AunSocketEvent = {
  readonly type: "open" | "data" | "end" | "close";
  readonly routeId: string;
  readonly streamId: string;
  readonly data?: string;
  readonly error?: string;
};

export interface AunLoopbackModule {
  start(routeId: string, preferredPort?: number): Promise<{ port: number }>;
  stop(routeId: string): Promise<void>;
  write(routeId: string, streamId: string, base64: string): Promise<void>;
  ackRead(routeId: string, streamId: string): void;
  endOutput(routeId: string, streamId: string): Promise<void>;
  close(routeId: string, streamId: string): Promise<void>;
  addListener(event: "onSocket", listener: (event: AunSocketEvent) => void): { remove(): void };
}

export function getAunLoopbackModule(): AunLoopbackModule {
  return requireNativeModule<AunLoopbackModule>("T3AunLoopback");
}
